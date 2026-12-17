// PayDuo order engine.
//
// Every order is made of one or more STAGES. Each stage's money is paid into Fiber
// HOLD INVOICES ("locks") on the seller's node. PayDuo keeps the secret that unlocks them:
//   - release = settle_invoice with the secret  -> money can only go to the seller
//   - refund  = cancel_invoice                  -> money can only go back to the buyer
// So PayDuo can never keep anyone's money.
//
// Payment types:
//   deposit_balance : an optional deposit (normal invoice, goes to the seller at once and is final)
//                     + one stage for the balance (locked until delivery)
//   escrow          : deposit_balance with no deposit: the whole price is locked until delivery
//   milestones      : several stages, each locked when it starts and released when approved
//
// A stage can be split into two locks (main + holdback) so a dispute can end in a split.

const crypto = require('crypto');

const STAGE_FINAL = new Set(['released', 'refunded', 'split', 'cancelled']);
const STAGE_ACTIVE = new Set(['awaiting_payment', 'locked', 'shipped', 'delivered', 'submitted', 'disputed']);
const STAGE_MONEY_LOCKED = new Set(['locked', 'shipped', 'delivered', 'submitted', 'disputed']);

const now = () => Date.now();
const round8 = (n) => Math.round(Number(n) * 1e8) / 1e8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function slug(text) {
  return (
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'anonymous'
  );
}

// ---------- Deal agreement and tamper-evident history ----------
// Stable JSON: keys sorted, so the same terms always give the same fingerprint.
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const sha256 = (text) => '0x' + crypto.createHash('sha256').update(text).digest('hex');
const GENESIS = '0x' + '0'.repeat(64);
function entryHash(prev, e) {
  return sha256(prev + stable({ at: e.at, event: e.event, note: e.note, stage: e.stage, data: e.data || null }));
}
// Walk the history: every entry must point at the one before and hash correctly.
function verifyChain(history) {
  let prev = GENESIS;
  let legacy = 0;
  for (let i = 0; i < history.length; i++) {
    const e = history[i];
    if (!e.hash) { legacy++; continue; }
    if (e.prev !== prev) return { ok: false, brokenAt: i, reason: 'An entry does not point at the one before it.' };
    if (entryHash(e.prev, e) !== e.hash) return { ok: false, brokenAt: i, reason: 'An entry was changed after it was written.' };
    prev = e.hash;
  }
  return { ok: true, entries: history.length, unchained: legacy, head: prev };
}

const SHAMIR = require('../public/shamir.js');
const HEX32 = /^0x[0-9a-f]{64}$/i;
const hashOf = (preimageHex) => '0x' + crypto.createHash('sha256').update(Buffer.from(preimageHex.slice(2), 'hex')).digest('hex');

function newSecret() {
  const preimage = '0x' + crypto.randomBytes(32).toString('hex');
  const hash = '0x' + crypto.createHash('sha256').update(Buffer.from(preimage.slice(2), 'hex')).digest('hex');
  return { preimage, hash };
}

function cleanEvidence(list) {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  return arr.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20);
}

class Engine {
  constructor({ store, wallets, config, notify }) {
    this.store = store;
    // Every PayDuo user has their own wallet: their own Fiber node. The seller's node holds the
    // order's payment requests and receives the money; the buyer pays from their own node.
    this.wallets = wallets;
    this.config = config;
    this.notify = notify || (() => {});
    this.locks = new Map();
  }

  t() {
    return this.config.timings;
  }

  // Run one change at a time per order, so two clicks can never move money twice.
  async withOrder(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    let done;
    const mine = new Promise((r) => (done = r));
    this.locks.set(id, prev.then(() => mine));
    await prev;
    try {
      const order = this.store.getOrder(id);
      if (!order) throw httpError(404, 'Order not found');
      const result = await fn(order);
      this.recompute(order);
      this.store.putOrder(order);
      return result === undefined ? order : result;
    } finally {
      done();
    }
  }

  log(order, event, note, stageIndex = null, data = null) {
    const entry = { at: now(), event, note: note || '', stage: stageIndex };
    if (data) entry.data = data;
    const last = [...order.history].reverse().find((h) => h.hash);
    entry.prev = last ? last.hash : GENESIS;
    entry.hash = entryHash(entry.prev, entry);
    order.history.push(entry);
    try {
      this.notify({ ...entry, orderId: order.id, title: order.title, status: order.status }, order);
    } catch (err) {
      console.error('notify failed:', err.message);
    }
  }

  // The seller's own wallet node: holds this order's payment requests.
  node(order) {
    return this.wallets.client(order.sellerWalletId);
  }

  // Which wallet pays: the one the buyer is using now, or the buyer wallet linked to the order.
  payer(order, walletId) {
    const id = walletId || order.buyerWalletId;
    if (!id) throw httpError(409, 'Log in to your PayDuo wallet to pay, or pay the payment request from any Fiber wallet.');
    if (id === order.sellerWalletId) throw httpError(400, 'You cannot pay your own order.');
    if (order.buyerWalletId && order.buyerWalletId !== id) throw httpError(403, 'This order belongs to another buyer wallet.');
    if (!order.buyerWalletId) {
      const w = this.wallets.get(id);
      order.buyerWalletId = id;
      order.buyerName = w.name;
      order.buyerHandle = w.handle;
    }
    return this.wallets.client(id);
  }

  // A wallet's channels at one moment: spendable, offered (paid out but held in flight) and received
  // (arrived but held). Used only as evidence; a failure here never blocks money.
  async channelSnap(walletId) {
    if (!walletId) return null;
    try {
      const r = await this.wallets.client(walletId).listChannels();
      const toCkb = (h) => Number(BigInt(h || '0x0')) / 1e8;
      const ready = (r.channels || []).filter((c) => /READY/i.test((c.state && c.state.state_name) || ''));
      const sum = (k) => Math.round(ready.reduce((n, c) => n + toCkb(c[k]), 0) * 1e8) / 1e8;
      return { at: now(), spendableCkb: sum('local_balance'), offeredHeldCkb: sum('offered_tlc_balance'), receivedHeldCkb: sum('received_tlc_balance'), channels: ready.length };
    } catch {
      return null;
    }
  }

  async snapBoth(order) {
    const [buyer, seller] = await Promise.all([this.channelSnap(order.buyerWalletId), this.channelSnap(order.sellerWalletId)]);
    return { buyer, seller };
  }


  // ---------- Split custody: the buyer's device makes each lock's secret ----------
  // The buyer sends only the payment hash, PayDuo's share (s2) and the seller's share (s3) encrypted
  // to the seller's devices. PayDuo replaces its own invoice with one locked to the buyer's hash.
  // PayDuo alone (one share) cannot release; it can only refund (cancel needs no secret).
  async useBuyerSecrets(order, st, given) {
    const t = this.t();
    for (const lock of st.locks) {
      if (lock.status !== 'Open') continue;
      const g = given.find((x) => x && x.label === lock.label);
      if (!g) throw httpError(400, `Missing the lock secret for "${lock.label}".`);
      if (!HEX32.test(String(g.paymentHash || '')) || !HEX32.test(String(g.payduoShare || ''))) throw httpError(400, 'The lock secret parts are not valid.');
      if (!Array.isArray(g.sellerShares) || !g.sellerShares.length) throw httpError(400, 'The seller\u2019s share is missing.');
      await this.node(order).cancelInvoice(lock.paymentHash).catch(() => {});
      const inv = await this.node(order).newHoldInvoice({
        amountCkb: lock.amountCkb,
        description: `PayDuo ${order.title}: ${st.title}${lock.label === 'holdback' ? ' (holdback)' : ''}`,
        currency: this.config.currency,
        expirySeconds: t.invoiceExpirySeconds,
        lockSeconds: t.lockSeconds,
        paymentHash: g.paymentHash,
      });
      Object.assign(lock, {
        paymentHash: g.paymentHash,
        invoiceAddress: inv.invoice_address,
        preimage: null,
        custody: 'split',
        shares: { payduo: g.payduoShare, sellerEnc: g.sellerShares.slice(0, 5).map((x) => ({ device: String(x.device || ''), epk: String(x.epk || ''), iv: String(x.iv || ''), ct: String(x.ct || '') })) },
        createdAt: now(),
      });
    }
    this.log(order, 'custody', `The buyer\u2019s device made the lock secret for "${st.title}" and split it 2-of-3: buyer, PayDuo, seller. PayDuo holds one share and cannot release on its own.`, st.index, { custody: 'split-2-of-3', paymentHashes: st.locks.map((l) => l.paymentHash) });
  }

  // The seller's device opens its share when shipping or delivering; with PayDuo's share it rebuilds
  // the secret. Checked against the payment hash, so a bad lock is caught before the seller ships.
  addSellerShares(order, st, shares) {
    const split = st.locks.filter((l) => l.custody === 'split' && !l.preimage);
    if (!split.length) return null;
    const got = [];
    for (const l of split) {
      const s3 = shares && shares[l.label];
      if (!s3) continue;
      let p;
      try { p = SHAMIR.combine(2, l.shares.payduo, 3, s3); } catch { throw httpError(400, 'Your share could not be read.'); }
      if (hashOf(p) !== l.paymentHash) throw httpError(409, 'This lock\u2019s secret parts don\u2019t match its payment. Don\u2019t ship: report it to PayDuo, and the buyer will be refunded when the lock ends.');
      l.preimage = p;
      l.claimableAt = now();
      got.push(l.label);
    }
    return got.length ? got : null;
  }

  async sellerShare(id, i, { sellerShares }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (!STAGE_MONEY_LOCKED.has(st.status)) throw httpError(409, 'There is no locked payment here.');
      const got = this.addSellerShares(order, st, sellerShares);
      if (got) this.log(order, 'seller_share', 'The seller\u2019s device added its share; the lock can now be released to the seller when the rules allow.', st.index, { custody: 'split-2-of-3', checked: got });
    });
  }

  // Can PayDuo settle every lock of this stage now? (Split locks need the secret rebuilt first.)
  canSettle(st) {
    return st.locks.every((l) => l.status === 'Paid' || l.preimage);
  }

  stage(order, i) {
    const s = order.stages[Number(i)];
    if (!s) throw httpError(404, 'Stage not found');
    return s;
  }

  recompute(order) {
    if (['cancelled', 'awaiting_deposit', 'proposed'].includes(order.status)) return;
    const all = order.stages;
    if (all.every((s) => STAGE_FINAL.has(s.status))) {
      order.status = all.every((s) => s.status === 'released') ? 'completed' : 'closed';
    } else {
      order.status = 'active';
    }
  }

  // ---------- Accounts (light): a seller token groups a seller's orders ----------

  ensureSeller(sellerToken, sellerName) {
    if (sellerToken && this.store.getSeller(sellerToken)) return sellerToken;
    const tok = 'st_' + token(16);
    this.store.putSeller(tok, { handle: slug(sellerName), name: sellerName, createdAt: now() });
    return tok;
  }

  // ---------- Creating an order ----------

  async createOrder(input) {
    const type = input.type || 'deposit_balance';
    if (!['deposit_balance', 'escrow', 'milestones'].includes(type))
      throw httpError(400, 'type must be deposit_balance, escrow or milestones.');
    const title = String(input.title || '').trim();
    if (!title) throw httpError(400, 'Give the order a title.');
    const kind = input.kind === 'service' ? 'service' : type === 'milestones' ? 'service' : 'goods';
    const holdbackPercent = Number(input.holdbackPercent || 0);
    if (!(holdbackPercent >= 0 && holdbackPercent <= 50)) throw httpError(400, 'Holdback must be between 0% and 50%.');

    let stages = [];
    let depositCkb = 0;
    let priceCkb;

    if (type === 'milestones') {
      const list = Array.isArray(input.stages) ? input.stages : [];
      if (list.length < 1 || list.length > 20) throw httpError(400, 'Add between 1 and 20 milestones.');
      stages = list.map((m, i) => {
        const amt = round8(m.amountCkb);
        if (!(amt > 0)) throw httpError(400, `Milestone ${i + 1} needs an amount above 0.`);
        if (!String(m.title || '').trim()) throw httpError(400, `Milestone ${i + 1} needs a title.`);
        return { title: String(m.title).trim(), description: String(m.description || '').trim(), amountCkb: amt };
      });
      priceCkb = round8(stages.reduce((a, s) => a + s.amountCkb, 0));
    } else {
      priceCkb = round8(input.priceCkb);
      if (!(priceCkb > 0)) throw httpError(400, 'Price must be more than 0.');
      const pct = type === 'escrow' ? 0 : Number(input.depositPercent ?? 50);
      if (!(pct >= 0 && pct < 100)) throw httpError(400, 'Deposit must be between 0% and 99%.');
      depositCkb = round8((priceCkb * pct) / 100);
      stages = [{ title: kind === 'goods' ? 'Balance (locked until delivery)' : 'Payment (locked until approval)', description: '', amountCkb: round8(priceCkb - depositCkb) }];
    }

    const sellerWallet = this.wallets.get(input.sellerWalletId);
    if (!sellerWallet) throw httpError(401, 'Log in to your PayDuo wallet to create an order.');
    // If the buyer is also on PayDuo, link their wallet so the order shows up in their app.
    const buyerWallet = input.buyerWalletId ? this.wallets.get(input.buyerWalletId) : this.wallets.find(input.buyerHandle || input.buyerName);
    const byBuyer = input.proposedBy === 'buyer';
    if (byBuyer && !buyerWallet) throw httpError(401, 'Log in to your PayDuo wallet to request a deal.');
    if (buyerWallet && buyerWallet.id === sellerWallet.id) throw httpError(400, 'The buyer cannot be you.');
    const sellerName = String(input.sellerName || sellerWallet.name).trim();
    const buyerName = buyerWallet ? buyerWallet.name : String(input.buyerName || 'Buyer').trim();
    const sellerToken = this.ensureSeller(input.sellerToken, sellerName);

    const order = {
      id: token(5),
      type,
      kind,
      createdAt: now(),
      title,
      description: String(input.description || '').trim(),
      sellerName,
      sellerHandle: sellerWallet.handle,
      sellerWalletId: sellerWallet.id,
      buyerName,
      buyerHandle: buyerWallet ? buyerWallet.handle : slug(input.buyerHandle || buyerName),
      buyerWalletId: buyerWallet ? buyerWallet.id : null,
      currency: this.config.currency,
      priceCkb,
      // The price as the person who made the deal typed it (for showing); CKB is what actually moves.
      priceCurrency: /^[A-Z]{3}$/.test(String(input.priceCurrency || '')) ? input.priceCurrency : null,
      priceAmount: Number(input.priceAmount) > 0 ? Math.round(Number(input.priceAmount) * 100) / 100 : null,
      proposedBy: byBuyer ? 'buyer' : 'seller',
      plannedDepositCkb: depositCkb,
      holdbackPercent,
      keys: { seller: 'sk_' + token(12), buyer: 'bk_' + token(12) },
      sellerToken,
      status: byBuyer ? 'proposed' : depositCkb > 0 ? 'awaiting_deposit' : 'active',
      deposit: null,
      stages: stages.map((s, i) => ({
        index: i,
        title: s.title,
        description: s.description,
        amountCkb: s.amountCkb,
        status: 'pending',
        locks: [],
        failedAttempts: [],
        requestedAt: null,
        lockedAt: null,
        lockExpiresAt: null,
        actBy: null,
        deliverBy: null,
        releaseAt: null,
        shipping: null,
        delivery: null,
        submission: null,
        dispute: null,
        closedAt: null,
      })),
      history: [],
    };

    if (depositCkb > 0 && !byBuyer) await this.makeDeposit(order);
    const typeName = { deposit_balance: 'Deposit + locked balance', escrow: 'Full escrow', milestones: 'Milestones' }[type];
    this.sealAgreement(order, byBuyer ? 'buyer' : 'seller');
    this.log(order, 'created', `${byBuyer ? 'Deal requested by the buyer' : 'Deal created'} (${typeName}): ${priceCkb} CKB` + (depositCkb ? `, deposit ${depositCkb} CKB` : ''), null, { agreement: order.agreement.hash, agreedBy: byBuyer ? 'buyer' : 'seller' });
    this.store.putOrder(order);
    return order;
  }

  // The terms both sides agree to. Its SHA-256 is the deal's fingerprint: change any term and it changes.
  agreementTerms(order) {
    const t = this.t();
    const days = (sec) => Math.max(1, Math.round((sec || 0) / 86400));
    return {
      v: 1,
      deal: order.id,
      createdAt: order.createdAt,
      network: this.config.network || 'testnet',
      asset: 'CKB over Fiber',
      seller: { name: order.sellerName, handle: order.sellerHandle },
      buyer: order.buyerWalletId ? { name: order.buyerName, handle: order.buyerHandle } : 'whoever pays with this deal link',
      item: { kind: order.kind, title: order.title, description: order.description },
      price: { ckb: order.priceCkb, shownAs: order.priceCurrency ? { currency: order.priceCurrency, amount: order.priceAmount } : null },
      plan: {
        type: order.type,
        depositCkb: order.plannedDepositCkb || 0,
        depositRule: 'Paid straight to the seller and final.',
        stages: order.stages.map((st) => ({ title: st.title, description: st.description, amountCkb: st.amountCkb, rule: 'Locked with a Fiber hold invoice; released only when the buyer accepts, the check window passes, or a reviewer decides.' })),
        holdbackPercent: order.holdbackPercent || 0,
      },
      deadlines: {
        sellerShipsOrDeliversWithinDays: order.kind === 'goods' ? days(t.shipDeadlineSeconds) : days(t.workDeadlineSeconds),
        buyerChecksWithinDays: days(t.checkWindowSeconds),
      },
      acceptance: order.kind === 'goods' ? 'The buyer accepts by releasing after the item arrives as described. If delivery is proven and the buyer stays silent through the check window, it is released.' : 'The buyer accepts by approving the delivered work. If they stay silent through the review window, it is released.',
      refunds: 'If the seller does not ship or deliver by the deadline, the locked money returns to the buyer automatically.',
      disputes: 'The buyer may report a problem with evidence while money is locked. The money stays locked; a PayDuo reviewer decides: release to the seller, refund to the buyer' + (order.holdbackPercent ? ', or split (the kept-back part goes back to the buyer)' : '') + '. The decision, the reviewer and the Fiber call that moved the money are recorded in the deal history.',
    };
  }

  // Files are fingerprinted when uploaded (order.files: url -> sha256). Links typed in are recorded as text.
  evidenceHashes(order, list) {
    return (list || []).map((u) => ({ file: String(u), sha256: (order.files || {})[String(u)] || null }));
  }

  sealAgreement(order, firstParty) {
    const terms = this.agreementTerms(order);
    order.agreement = { terms, hash: sha256(stable(terms)), sellerAgreedAt: null, buyerAgreedAt: null };
    order.agreement[firstParty + 'AgreedAt'] = now();
  }

  // The buyer (or the seller, on a buyer-started deal) agrees to the exact fingerprint they were shown.
  agreeTo(order, role, hash) {
    if (!order.agreement) return;
    if (hash && hash !== order.agreement.hash) throw httpError(409, 'The deal terms changed since you opened this page. Reload and check them again.');
    const k = role + 'AgreedAt';
    if (order.agreement[k]) return;
    order.agreement[k] = now();
    this.log(order, 'agreed', `The ${role} agreed to the deal terms.`, null, { agreement: order.agreement.hash, explicit: Boolean(hash) });
  }

  async makeDeposit(order) {
    const depositCkb = order.plannedDepositCkb;
    {
      const title = order.title;
      const inv = await this.node(order).newInvoice({
        amountCkb: depositCkb,
        description: `PayDuo deposit: ${title}`,
        currency: this.config.currency,
        expirySeconds: this.t().invoiceExpirySeconds,
      });
      order.deposit = {
        amountCkb: depositCkb,
        invoiceAddress: inv.invoice_address,
        paymentHash: inv.invoice.data.payment_hash,
        status: 'Open',
        paidAt: null,
      };
    }
  }

  // ---------- A deal the buyer asked for: the seller accepts or declines ----------

  async accept(id, agreementHash) {
    return this.withOrder(id, async (order) => {
      if (order.status !== 'proposed') throw httpError(409, 'This deal is not waiting for you to accept.');
      this.agreeTo(order, 'seller', agreementHash);
      if (order.plannedDepositCkb > 0) {
        await this.makeDeposit(order);
        order.status = 'awaiting_deposit';
      } else {
        order.status = 'active';
      }
      this.log(order, 'accepted', 'The seller accepted the deal.');
    });
  }

  async decline(id) {
    return this.withOrder(id, async (order) => {
      if (order.status !== 'proposed') throw httpError(409, 'This deal is not waiting for you to accept.');
      order.status = 'cancelled';
      this.log(order, 'declined', 'The seller declined the deal. Nobody paid anything.');
    });
  }

  // ---------- Deposit (final, goes to the seller at once) ----------

  async payDeposit(id, walletId, agreementHash) {
    return this.withOrder(id, async (order) => {
      if (order.status !== 'awaiting_deposit') throw httpError(409, 'The deposit is not waiting to be paid.');
      this.agreeTo(order, 'buyer', agreementHash);
      await this.payer(order, walletId).sendPayment(order.deposit.invoiceAddress);
      this.log(order, 'deposit_sent', 'Buyer sent the deposit');
      await this.refreshDeposit(order, 15);
    });
  }

  async refreshDeposit(order, waitSeconds = 0) {
    if (order.status !== 'awaiting_deposit') return;
    const until = now() + waitSeconds * 1000;
    for (;;) {
      const inv = await this.node(order).getInvoice(order.deposit.paymentHash);
      order.deposit.status = inv.status;
      if (inv.status === 'Paid') {
        order.deposit.paidAt = now();
        order.status = 'active';
        this.agreeTo(order, 'buyer', null);
        this.log(order, 'deposit_paid', 'Deposit received by the seller. It is final. Work can start.', null, { fiber: [{ call: 'send_payment', invoice: 'plain', paymentHash: order.deposit.paymentHash, amountCkb: order.deposit.amountCkb, status: 'Paid' }] });
        return;
      }
      if (inv.status === 'Expired') {
        order.status = 'cancelled';
        this.log(order, 'cancelled', 'The deposit was not paid in time. Order cancelled; nobody paid anything.');
        return;
      }
      if (now() >= until) return;
      await sleep(1000);
    }
  }

  // ---------- A stage: seller asks for the money, buyer pays, it is locked ----------

  async requestStage(id, i) {
    return this.withOrder(id, async (order) => {
      if (order.status !== 'active') throw httpError(409, 'The order is not active.');
      const st = this.stage(order, i);
      if (st.status !== 'pending') throw httpError(409, 'This stage has already been requested.');
      const earlier = order.stages.slice(0, st.index);
      if (!earlier.every((s) => STAGE_FINAL.has(s.status)))
        throw httpError(409, 'Finish the previous stage first.');

      const t = this.t();
      const parts = [];
      const hold = order.holdbackPercent > 0 ? round8((st.amountCkb * order.holdbackPercent) / 100) : 0;
      if (hold > 0 && hold < st.amountCkb) {
        parts.push({ label: 'main', amountCkb: round8(st.amountCkb - hold) });
        parts.push({ label: 'holdback', amountCkb: hold });
      } else {
        parts.push({ label: 'main', amountCkb: st.amountCkb });
      }

      st.locks = [];
      for (const p of parts) {
        const secret = newSecret();
        const inv = await this.node(order).newHoldInvoice({
          amountCkb: p.amountCkb,
          description: `PayDuo ${order.title}: ${st.title}${p.label === 'holdback' ? ' (holdback)' : ''}`,
          currency: this.config.currency,
          expirySeconds: t.invoiceExpirySeconds,
          lockSeconds: t.lockSeconds,
          paymentHash: secret.hash,
        });
        st.locks.push({
          label: p.label,
          amountCkb: p.amountCkb,
          paymentHash: secret.hash,
          preimage: secret.preimage, // the secret: never shown until the money is released
          invoiceAddress: inv.invoice_address,
          status: 'Open',
          createdAt: now(), // new_invoice returned
        });
      }
      st.status = 'awaiting_payment';
      st.requestedAt = now();
      this.log(order, 'stage_requested', `"${st.title}" is ready to be paid. The money will be locked, not sent.`, st.index);
    });
  }

  async payStage(id, i, walletId, agreementHash, custody) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'awaiting_payment') throw httpError(409, 'This stage is not waiting to be paid.');
      this.agreeTo(order, 'buyer', agreementHash);
      const wallet = this.payer(order, walletId);
      if (custody && Array.isArray(custody.locks)) await this.useBuyerSecrets(order, st, custody.locks);
      const before = await this.snapBoth(order);
      for (const lock of st.locks) lock.channels = { beforePay: before };
      for (const lock of st.locks) {
        if (lock.status === 'Open') await wallet.sendPayment(lock.invoiceAddress);
      }
      this.log(order, 'stage_sent', `Buyer sent the payment for "${st.title}"`, st.index);
      await this.refreshStageLock(order, st, 15);
    });
  }

  async refreshStageLock(order, st, waitSeconds = 0) {
    if (st.status !== 'awaiting_payment') return;
    const until = now() + waitSeconds * 1000;
    for (;;) {
      for (const lock of st.locks) {
        const inv = await this.node(order).getInvoice(lock.paymentHash);
        if (inv.status === 'Received' && lock.status !== 'Received') lock.receivedAt = now(); // the buyer's send_payment arrived and is held
        lock.status = inv.status;
      }
      const statuses = st.locks.map((l) => l.status);
      if (statuses.every((s) => s === 'Received')) {
        const t = this.t();
        st.status = 'locked';
        st.lockedAt = now();
        st.lockExpiresAt = now() + t.lockSeconds * 1000;
        st.actBy = st.lockExpiresAt - t.safetyMarginSeconds * 1000;
        const window = order.kind === 'goods' ? t.shipDeadlineSeconds : t.workDeadlineSeconds;
        st.deliverBy = Math.min(now() + window * 1000, st.actBy);
        this.agreeTo(order, 'buyer', null);
        const held = await this.snapBoth(order);
        for (const lock of st.locks) lock.channels = { ...(lock.channels || {}), held };
        this.log(
          order,
          'stage_locked',
          `Payment for "${st.title}" is locked. The seller can see it is real and can ${order.kind === 'goods' ? 'ship' : 'start work'} safely.`,
          st.index,
          { fiber: st.locks.map((l) => ({ call: 'send_payment', invoice: 'hold', paymentHash: l.paymentHash, amountCkb: l.amountCkb, status: 'Received' })), deliverBy: st.deliverBy }
        );
        return;
      }
      if (statuses.some((s) => s === 'Expired' || s === 'Cancelled')) {
        // Not (fully) paid in time: undo anything that was paid and let the seller ask again.
        for (const lock of st.locks) {
          if (lock.status === 'Received' || lock.status === 'Open') {
            await this.node(order).cancelInvoice(lock.paymentHash).catch(() => {});
            lock.status = 'Cancelled';
          }
        }
        st.failedAttempts.push({ at: now(), locks: st.locks.map(({ preimage, ...rest }) => rest) });
        st.locks = [];
        st.status = 'pending';
        st.requestedAt = null;
        this.log(order, 'stage_payment_expired', `Payment for "${st.title}" was not completed in time. Any part paid was returned.`, st.index);
        return;
      }
      if (now() >= until) return;
      await sleep(1000);
    }
  }

  // ---------- Seller delivers ----------

  async ship(id, i, { proof, evidence, sellerShares }) {
    return this.withOrder(id, async (order) => {
      if (order.kind !== 'goods') throw httpError(409, 'Use "submit" for services.');
      const st = this.stage(order, i);
      if (st.status !== 'locked') throw httpError(409, 'Ship only after the payment is locked.');
      if (!String(proof || '').trim()) throw httpError(400, 'Add a tracking number or shipping proof.');
      const claim = this.addSellerShares(order, st, sellerShares);
      st.shipping = { proof: String(proof).trim(), evidence: cleanEvidence(evidence), at: now() };
      st.status = 'shipped';
      this.log(order, 'shipped', `Seller says it was sent. Proof: ${st.shipping.proof}`, st.index, { kind: 'submitted', proof: st.shipping.proof, evidence: this.evidenceHashes(order, st.shipping.evidence), sellerShareChecked: claim || undefined });
    });
  }

  async markDelivered(id, i, { proof, evidence, sellerShares }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      this.addSellerShares(order, st, sellerShares);
      if (st.status !== 'shipped') throw httpError(409, 'The item has not been shipped.');
      st.delivery = { proof: String(proof || 'Tracking shows delivered').trim(), evidence: cleanEvidence(evidence), at: now() };
      st.releaseAt = Math.min(now() + this.t().checkWindowSeconds * 1000, st.actBy);
      st.status = 'delivered';
      this.log(order, 'delivered', 'Delivery reported. The buyer has a checking window; silence releases the payment.', st.index, { kind: 'delivered', proof: st.delivery.proof, evidence: this.evidenceHashes(order, st.delivery.evidence), releaseAt: st.releaseAt });
    });
  }

  async submitWork(id, i, { proof, evidence, sellerShares }) {
    return this.withOrder(id, async (order) => {
      if (order.kind !== 'service') throw httpError(409, 'Use "ship" for goods.');
      const st = this.stage(order, i);
      if (st.status !== 'locked') throw httpError(409, 'Submit work only after the payment is locked.');
      if (!String(proof || '').trim()) throw httpError(400, 'Describe or link the work you delivered.');
      const claim = this.addSellerShares(order, st, sellerShares);
      st.submission = { proof: String(proof).trim(), evidence: cleanEvidence(evidence), at: now() };
      st.releaseAt = Math.min(now() + this.t().checkWindowSeconds * 1000, st.actBy);
      st.status = 'submitted';
      this.log(order, 'submitted', `Work delivered for "${st.title}". The buyer has a review window; silence releases the payment.`, st.index, { kind: 'submitted', proof: st.submission.proof, evidence: this.evidenceHashes(order, st.submission.evidence), releaseAt: st.releaseAt, sellerShareChecked: claim || undefined });
    });
  }

  // ---------- Buyer decides ----------

  async approve(id, i, preimages) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (!['shipped', 'delivered', 'submitted'].includes(st.status)) throw httpError(409, 'Nothing to approve yet.');
      for (const l of st.locks) {
        const p = preimages && preimages[l.label];
        if (l.custody === 'split' && !l.preimage && p) {
          if (!HEX32.test(p) || hashOf(p) !== l.paymentHash) throw httpError(400, 'That secret doesn\u2019t match the lock.');
          l.preimage = p;
        }
      }
      if (!this.canSettle(st)) throw httpError(409, 'This lock\u2019s secret was made on the device you paid from. Release it from that device, or wait for the seller to confirm delivery.');
      await this.release(order, st, order.kind === 'goods' ? 'Buyer confirmed: "I got it"' : 'Buyer approved the work');
    });
  }

  async openProblem(id, i, { reason, evidence }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (!['shipped', 'delivered', 'submitted'].includes(st.status))
        throw httpError(409, 'A problem can be raised after the item is shipped or the work is delivered.');
      if (!String(reason || '').trim()) throw httpError(400, 'Describe the problem.');
      const ev = cleanEvidence(evidence);
      if (!ev.length) throw httpError(400, 'Add evidence (photo, unboxing video or screenshot). A problem needs evidence.');
      st.dispute = {
        reason: String(reason).trim(),
        buyerEvidence: ev,
        sellerResponse: null,
        sellerEvidence: [],
        openedAt: now(),
        resolvedAt: null,
        outcome: null,
        note: null,
      };
      st.status = 'disputed';
      this.log(order, 'dispute_opened', `Buyer reported a problem with "${st.title}": ${st.dispute.reason}`, st.index, { reason: st.dispute.reason, evidence: this.evidenceHashes(order, ev) });
    });
  }

  async respond(id, i, { response, evidence }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'disputed') throw httpError(409, 'There is no open dispute.');
      if (!String(response || '').trim()) throw httpError(400, 'Write your answer.');
      st.dispute.sellerResponse = String(response).trim();
      st.dispute.sellerEvidence = cleanEvidence(evidence);
      this.log(order, 'seller_responded', 'Seller answered the dispute', st.index, { response: st.dispute.sellerResponse, evidence: this.evidenceHashes(order, st.dispute.sellerEvidence) });
    });
  }

  async resolve(id, i, { outcome, note }, reviewer = null) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'disputed') throw httpError(409, 'There is no open dispute.');
      if (!['seller', 'buyer', 'split'].includes(outcome)) throw httpError(400, 'Outcome must be seller, buyer or split.');
      if (outcome === 'split' && st.locks.length < 2) throw httpError(409, 'This order has no holdback, so it cannot be split.');
      const need = outcome === 'seller' ? st.locks : outcome === 'split' ? st.locks.filter((l) => l.label === 'main') : [];
      if (need.some((l) => l.status !== 'Paid' && !l.preimage)) throw httpError(409, 'The seller hasn\u2019t added their share of the lock secret yet, so the money can\u2019t be released to them. Ask the seller to open the deal on their device.');
      st.dispute.resolvedAt = now();
      st.dispute.outcome = outcome;
      st.dispute.note = String(note || '').trim();
      st.dispute.reviewer = reviewer;
      this.log(order, 'decision', `Reviewer ${reviewer || ''} decided: ${outcome === 'seller' ? 'release to the seller' : outcome === 'buyer' ? 'refund the buyer' : 'split'}.${st.dispute.note ? ' Reason: ' + st.dispute.note : ''}`.replace('  ', ' '), st.index, {
        reviewer, outcome, reason: st.dispute.note || null,
        evidenceConsidered: this.evidenceHashes(order, [...(st.dispute.buyerEvidence || []), ...(st.dispute.sellerEvidence || []), ...((st.shipping || {}).evidence || []), ...((st.delivery || {}).evidence || []), ...((st.submission || {}).evidence || [])]),
        agreement: order.agreement ? order.agreement.hash : null,
      });
      if (outcome === 'seller') await this.release(order, st, 'Reviewer decided for the seller');
      else if (outcome === 'buyer') await this.refund(order, st, 'Reviewer decided for the buyer');
      else await this.split(order, st, 'Reviewer decided on a split');
    });
  }

  // ---------- Cancelling (only while no money is locked) ----------

  async cancel(id, by) {
    return this.withOrder(id, async (order) => {
      if (['cancelled', 'completed', 'closed'].includes(order.status)) throw httpError(409, 'This order is already finished.');
      if (order.stages.some((s) => STAGE_MONEY_LOCKED.has(s.status)))
        throw httpError(409, 'Money is locked in a stage. Use "Problem" instead of cancelling.');
      if (order.status === 'awaiting_deposit') {
        await this.node(order).cancelInvoice(order.deposit.paymentHash).catch(() => {});
        order.deposit.status = 'Cancelled';
        order.status = 'cancelled';
        this.log(order, 'cancelled', `Cancelled by the ${by} before the deposit was paid. Nobody paid anything.`);
        return;
      }
      for (const st of order.stages) {
        if (st.status === 'awaiting_payment') {
          for (const lock of st.locks) {
            await this.node(order).cancelInvoice(lock.paymentHash).catch(() => {});
            lock.status = 'Cancelled';
          }
        }
        if (st.status === 'pending' || st.status === 'awaiting_payment') {
          st.status = 'cancelled';
          st.closedAt = now();
        }
      }
      const kept = order.deposit && order.deposit.status === 'Paid' ? ' The deposit stays with the seller.' : '';
      this.log(order, 'cancelled', `Remaining stages cancelled by the ${by}.${kept} Payments already released stay final.`);
    });
  }

  // ---------- The only ways locked money can move ----------

  // Both are safe to call again after a failure: a lock that the node already settled or cancelled
  // (for example, the call reached the node but the answer was lost) is recognised, not done twice.
  async settleLock(order, lock) {
    if (lock.status === 'Paid') return;
    if (!lock.preimage) throw httpError(409, 'This lock can only be released with the buyer\u2019s secret, or the seller\u2019s share together with PayDuo\u2019s.');
    const t0 = Date.now();
    try {
      await this.node(order).settleInvoice(lock.paymentHash, lock.preimage);
    } catch (err) {
      const inv = await this.node(order).getInvoice(lock.paymentHash).catch(() => null);
      if (!inv || inv.status !== 'Paid') throw err;
    }
    lock.status = 'Paid';
    lock.settledAt = now();
    lock.settleMs = Date.now() - t0;
    // Evidence only: read the channels a moment later, once the nodes have finished settling.
    if (lock.channels) {
      await new Promise((r) => setTimeout(r, this.config.channelSnapDelayMs ?? 1500));
      lock.channels = { ...lock.channels, after: await this.snapBoth(order) };
    }
  }

  async cancelLock(order, lock) {
    if (lock.status === 'Cancelled') return;
    const t0 = Date.now();
    try {
      await this.node(order).cancelInvoice(lock.paymentHash);
    } catch (err) {
      const inv = await this.node(order).getInvoice(lock.paymentHash).catch(() => null);
      if (!inv || inv.status !== 'Cancelled') throw err;
    }
    lock.status = 'Cancelled';
    lock.cancelledAt = now();
    lock.cancelMs = Date.now() - t0;
    if (lock.channels) {
      await new Promise((r) => setTimeout(r, this.config.channelSnapDelayMs ?? 1500));
      lock.channels = { ...lock.channels, after: await this.snapBoth(order) };
    }
  }

  async release(order, st, why) {
    st.pending = { action: 'release', why, since: st.pending ? st.pending.since : now() };
    for (const lock of st.locks) await this.settleLock(order, lock);
    delete st.pending;
    st.status = 'released';
    st.closedAt = now();
    this.log(order, 'released', `${why}. ${st.amountCkb} CKB released to the seller. Final: it cannot be reversed.`, st.index, { kind: 'accepted', fiber: st.locks.map((l) => ({ call: 'settle_invoice', paymentHash: l.paymentHash, preimage: l.preimage, amountCkb: l.amountCkb, ms: l.settleMs })) });
  }

  async refund(order, st, why) {
    st.pending = { action: 'refund', why, since: st.pending ? st.pending.since : now() };
    for (const lock of st.locks) await this.cancelLock(order, lock);
    delete st.pending;
    st.status = 'refunded';
    st.closedAt = now();
    this.log(order, 'refunded', `${why}. ${st.amountCkb} CKB returned to the buyer.`, st.index, { fiber: st.locks.map((l) => ({ call: 'cancel_invoice', paymentHash: l.paymentHash, amountCkb: l.amountCkb, ms: l.cancelMs })) });
  }

  async split(order, st, why) {
    const main = st.locks.find((l) => l.label === 'main');
    const hold = st.locks.find((l) => l.label === 'holdback');
    st.pending = { action: 'split', why, since: st.pending ? st.pending.since : now() };
    await this.settleLock(order, main);
    await this.cancelLock(order, hold);
    delete st.pending;
    st.status = 'split';
    st.closedAt = now();
    this.log(order, 'split', `${why}. ${main.amountCkb} CKB to the seller, ${hold.amountCkb} CKB back to the buyer.`, st.index, { fiber: [{ call: 'settle_invoice', paymentHash: main.paymentHash, preimage: main.preimage, amountCkb: main.amountCkb }, { call: 'cancel_invoice', paymentHash: hold.paymentHash, amountCkb: hold.amountCkb }] });
  }

  // ---------- Timers: checked every few seconds ----------

  async tick() {
    for (const order of this.store.allOrders()) {
      const busy =
        order.status === 'awaiting_deposit' || (order.status === 'active' && order.stages.some((s) => STAGE_ACTIVE.has(s.status)));
      if (!busy) continue;
      try {
        await this.withOrder(order.id, (o) => this.applyRules(o));
      } catch (err) {
        console.error(`[tick] order ${order.id}:`, err.message);
      }
    }
  }

  // Demo only (the server checks): move a stage's next deadline to now, then apply the normal rules.
  async skipWait(id, i) {
    return this.withOrder(id, async (order) => {
      const st = order.stages[Number(i)];
      if (!st) throw httpError(404, 'No such payment.');
      const n = now() - 1000;
      if (st.status === 'locked') st.deliverBy = n;
      else if (st.status === 'delivered' || st.status === 'submitted') st.releaseAt = n;
      else if (st.status === 'shipped' || st.status === 'disputed') st.actBy = n;
      else throw httpError(409, 'Nothing is waiting on a timer here.');
      this.log(order, 'skip_wait', 'Demo: the waiting time was skipped to show what happens when time runs out.', st.index);
      await this.applyRules(order);
      return order;
    });
  }

  async applyRules(order) {
    if (order.status === 'awaiting_deposit') return this.refreshDeposit(order);
    for (const st of order.stages) {
      // A release, refund or split was decided but the node didn't answer: finish it now.
      if (st.pending) {
        const { action, why } = st.pending;
        await this[action](order, st, `${why} (finished after a retry)`);
        continue;
      }
      if (st.status === 'awaiting_payment') {
        await this.refreshStageLock(order, st);
        continue;
      }
      if (!STAGE_MONEY_LOCKED.has(st.status)) continue;
      const n = now();
      // Seller never shipped / delivered the work in time: refund the buyer.
      if (st.status === 'locked' && n >= st.deliverBy) {
        await this.refund(order, st, order.kind === 'goods' ? 'No shipping proof before the deadline' : 'No work delivered before the deadline');
      }
      // Delivered or submitted, and the buyer stayed silent: pay the seller.
      else if ((st.status === 'delivered' || st.status === 'submitted') && n >= st.releaseAt && this.canSettle(st)) {
        await this.release(order, st, 'Checking window ended with no problem reported');
      }
      // Shipped with proof, no problem raised, and the lock is about to run out: pay the seller
      // (an expired lock would refund the buyer, so PayDuo must act first).
      else if (st.status === 'shipped' && n >= st.actBy && this.canSettle(st)) {
        await this.release(order, st, 'Lock deadline reached after proven shipping with no problem reported');
      }
      // A split-custody lock nobody can open in time (no buyer release, no seller share): it refunds.
      else if (STAGE_MONEY_LOCKED.has(st.status) && st.status !== 'disputed' && n >= st.actBy && !this.canSettle(st)) {
        await this.refund(order, st, 'The lock ran out before the buyer released it or the seller added their share');
      }
      // A dispute still open as the lock runs out: the lock would refund the buyer anyway.
      else if (st.status === 'disputed' && n >= st.actBy) {
        st.dispute.resolvedAt = n;
        st.dispute.outcome = 'buyer';
        st.dispute.note = 'Not decided before the lock deadline';
        await this.refund(order, st, 'Dispute not decided before the lock deadline');
      }
    }
  }

  // ---------- Reputation: built only from real, completed payments ----------

  reputation(handle) {
    const h = slug(handle);
    const asSeller = { orders: 0, completed: 0, stagesReleased: 0, ckbReleased: 0, buyerConfirmed: 0, autoReleased: 0, refundedForNoDelivery: 0, disputes: 0, disputesWon: 0, disputesLost: 0, splits: 0, repeatBuyers: 0 };
    const buyersSeen = {};
    const asBuyer = { orders: 0, stagesPaid: 0, disputesOpened: 0, disputesLost: 0 };
    const proofs = [];

    for (const o of this.store.allOrders()) {
      if (slug(o.sellerHandle) === h || slug(o.sellerName) === h) {
        asSeller.orders++;
        if (o.status === 'completed') asSeller.completed++;
        if (o.buyerWalletId) buyersSeen[o.buyerWalletId] = (buyersSeen[o.buyerWalletId] || 0) + 1;
        for (const h of o.history || []) {
          if (h.event !== 'released') continue;
          if (/^Buyer (confirmed|approved)/.test(h.note)) asSeller.buyerConfirmed++;
          else if (/^(Checking window|Lock deadline)/.test(h.note)) asSeller.autoReleased++;
        }
        for (const st of o.stages) {
          if (st.status === 'released' || st.status === 'split') {
            asSeller.stagesReleased++;
            for (const l of st.locks.filter((x) => x.status === 'Paid')) {
              asSeller.ckbReleased = round8(asSeller.ckbReleased + l.amountCkb);
              proofs.push({ orderId: o.id, stage: st.title, amountCkb: l.amountCkb, paymentHash: l.paymentHash, preimage: l.preimage, at: l.settledAt });
            }
          }
          if (st.status === 'refunded' && !st.dispute) asSeller.refundedForNoDelivery++;
          if (st.dispute && st.dispute.outcome) {
            asSeller.disputes++;
            if (st.dispute.outcome === 'seller') asSeller.disputesWon++;
            if (st.dispute.outcome === 'buyer') asSeller.disputesLost++;
            if (st.dispute.outcome === 'split') asSeller.splits++;
          }
        }
      }
      if (slug(o.buyerHandle) === h || slug(o.buyerName) === h) {
        asBuyer.orders++;
        for (const st of o.stages) {
          if (st.lockedAt) asBuyer.stagesPaid++;
          if (st.dispute) {
            asBuyer.disputesOpened++;
            if (st.dispute.outcome === 'seller') asBuyer.disputesLost++;
          }
        }
      }
    }

    asSeller.repeatBuyers = Object.values(buyersSeen).filter((n) => n > 1).length;
    const decided = asSeller.disputesWon + asSeller.disputesLost + asSeller.splits;
    const trusted = asSeller.stagesReleased >= 5 && asSeller.disputesLost <= Math.floor(asSeller.stagesReleased / 10);
    return {
      handle: h,
      asSeller: { ...asSeller, trustedSeller: trusted, disputeLossRate: decided ? round8(asSeller.disputesLost / decided) : 0 },
      asBuyer: { ...asBuyer, flagged: asBuyer.disputesLost >= 3 },
      proofs, // each proof: sha256(preimage) === paymentHash, and the payment hash is on the seller's settled invoice
      howToVerify: 'Each proof is a released Fiber payment. Anyone can check that sha256(preimage) equals paymentHash.',
    };
  }
}

// ---------- What each viewer is allowed to see ----------

function roleFor(order, key, config) {
  if (!key) return null;
  if (key === order.keys.seller) return 'seller';
  if (key === order.keys.buyer) return 'buyer';
  if (config.reviewerKey && key === config.reviewerKey) return 'reviewer';
  return null;
}

function publicView(order, role) {
  const o = JSON.parse(JSON.stringify(order));
  delete o.keys;
  delete o.sellerToken;
  for (const st of o.stages) {
    for (const l of st.locks) {
      // The secret is only revealed once the money has gone to the seller: then it is the receipt.
      if (l.status !== 'Paid') delete l.preimage;
      if (l.shares) delete l.shares.payduo; // PayDuo's share never leaves the server
    }
  }
  o.viewerRole = role || null;
  return o;
}

// ---------- Money rules that must always hold (checked by /api/proof and the self-test) ----------
function checkInvariants(orders) {
  const fails = [];
  const rules = [
    ['locked-means-held', 'A stage shown as locked has every one of its hold invoices in Received (paid by the buyer, not yet claimable).'],
    ['released-means-settled', 'A released stage has every hold invoice settled (Paid). Nothing is marked released without settle_invoice.'],
    ['refunded-means-cancelled', 'A refunded stage has every hold invoice cancelled, so the buyer got it back.'],
    ['split-adds-up', 'A split stage settled exactly the main part and cancelled exactly the kept-back part.'],
    ['amounts-add-up', 'Each stage\u2019s locks add up to the stage amount, and deposit + stages add up to the price.'],
    ['no-secret-before-release', 'No lock is settled without its secret, and no secret belongs to two locks.'],
    ['no-stuck-decisions', 'No release or refund has been waiting on the node for more than 10 minutes.'],
  ];
  const seen = new Set();
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  for (const o of orders) {
    const sum = (o.deposit ? o.deposit.amountCkb : o.plannedDepositCkb || 0) + o.stages.reduce((a, st) => a + st.amountCkb, 0);
    if (!near(sum, o.priceCkb)) fails.push(['amounts-add-up', o.id]);
    for (const st of o.stages) {
      const ls = st.locks || [];
      if (ls.length && !near(ls.reduce((a, l) => a + l.amountCkb, 0), st.amountCkb)) fails.push(['amounts-add-up', o.id]);
      for (const l of ls) {
        if (l.paymentHash && seen.has(l.paymentHash)) fails.push(['no-secret-before-release', o.id]);
        seen.add(l.paymentHash);
        if (l.status === 'Paid' && !l.preimage) fails.push(['no-secret-before-release', o.id]);
      }
      if (st.pending && now() - st.pending.since > 10 * 60 * 1000) fails.push(['no-stuck-decisions', o.id]);
      if (st.pending) continue;
      if (STAGE_MONEY_LOCKED.has(st.status) && !ls.every((l) => l.status === 'Received')) fails.push(['locked-means-held', o.id]);
      if (st.status === 'released' && !ls.every((l) => l.status === 'Paid')) fails.push(['released-means-settled', o.id]);
      if (st.status === 'refunded' && !ls.every((l) => l.status === 'Cancelled')) fails.push(['refunded-means-cancelled', o.id]);
      if (st.status === 'split') {
        const m = ls.find((l) => l.label === 'main');
        const h = ls.find((l) => l.label === 'holdback');
        if (!m || !h || m.status !== 'Paid' || h.status !== 'Cancelled') fails.push(['split-adds-up', o.id]);
      }
    }
  }
  return rules.map(([id, text]) => {
    const bad = fails.filter((f) => f[0] === id);
    return { id, rule: text, ok: bad.length === 0, failing: bad.length };
  });
}

module.exports = { Engine, publicView, roleFor, httpError, slug, STAGE_FINAL, checkInvariants, verifyChain, stable, sha256 };
