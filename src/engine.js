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

  log(order, event, note, stageIndex = null) {
    const entry = { at: now(), event, note: note || '', stage: stageIndex };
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
    this.log(order, 'created', `${byBuyer ? 'Deal requested by the buyer' : 'Deal created'} (${typeName}): ${priceCkb} CKB` + (depositCkb ? `, deposit ${depositCkb} CKB` : ''));
    this.store.putOrder(order);
    return order;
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

  async accept(id) {
    return this.withOrder(id, async (order) => {
      if (order.status !== 'proposed') throw httpError(409, 'This deal is not waiting for you to accept.');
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

  async payDeposit(id, walletId) {
    return this.withOrder(id, async (order) => {
      if (order.status !== 'awaiting_deposit') throw httpError(409, 'The deposit is not waiting to be paid.');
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
        this.log(order, 'deposit_paid', 'Deposit received by the seller. It is final. Work can start.');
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

  async payStage(id, i, walletId) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'awaiting_payment') throw httpError(409, 'This stage is not waiting to be paid.');
      const wallet = this.payer(order, walletId);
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
        this.log(
          order,
          'stage_locked',
          `Payment for "${st.title}" is locked. The seller can see it is real and can ${order.kind === 'goods' ? 'ship' : 'start work'} safely.`,
          st.index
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

  async ship(id, i, { proof }) {
    return this.withOrder(id, async (order) => {
      if (order.kind !== 'goods') throw httpError(409, 'Use "submit" for services.');
      const st = this.stage(order, i);
      if (st.status !== 'locked') throw httpError(409, 'Ship only after the payment is locked.');
      if (!String(proof || '').trim()) throw httpError(400, 'Add a tracking number or shipping proof.');
      st.shipping = { proof: String(proof).trim(), at: now() };
      st.status = 'shipped';
      this.log(order, 'shipped', `Shipped. Proof: ${st.shipping.proof}`, st.index);
    });
  }

  async markDelivered(id, i, { proof }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'shipped') throw httpError(409, 'The item has not been shipped.');
      st.delivery = { proof: String(proof || 'Tracking shows delivered').trim(), at: now() };
      st.releaseAt = Math.min(now() + this.t().checkWindowSeconds * 1000, st.actBy);
      st.status = 'delivered';
      this.log(order, 'delivered', 'Delivered. The buyer has a checking window; silence releases the payment.', st.index);
    });
  }

  async submitWork(id, i, { proof, evidence }) {
    return this.withOrder(id, async (order) => {
      if (order.kind !== 'service') throw httpError(409, 'Use "ship" for goods.');
      const st = this.stage(order, i);
      if (st.status !== 'locked') throw httpError(409, 'Submit work only after the payment is locked.');
      if (!String(proof || '').trim()) throw httpError(400, 'Describe or link the work you delivered.');
      st.submission = { proof: String(proof).trim(), evidence: cleanEvidence(evidence), at: now() };
      st.releaseAt = Math.min(now() + this.t().checkWindowSeconds * 1000, st.actBy);
      st.status = 'submitted';
      this.log(order, 'submitted', `Work delivered for "${st.title}". The buyer has a review window; silence releases the payment.`, st.index);
    });
  }

  // ---------- Buyer decides ----------

  async approve(id, i) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (!['shipped', 'delivered', 'submitted'].includes(st.status)) throw httpError(409, 'Nothing to approve yet.');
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
      this.log(order, 'dispute_opened', `Buyer reported a problem with "${st.title}": ${st.dispute.reason}`, st.index);
    });
  }

  async respond(id, i, { response, evidence }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'disputed') throw httpError(409, 'There is no open dispute.');
      if (!String(response || '').trim()) throw httpError(400, 'Write your answer.');
      st.dispute.sellerResponse = String(response).trim();
      st.dispute.sellerEvidence = cleanEvidence(evidence);
      this.log(order, 'seller_responded', 'Seller answered the dispute', st.index);
    });
  }

  async resolve(id, i, { outcome, note }) {
    return this.withOrder(id, async (order) => {
      const st = this.stage(order, i);
      if (st.status !== 'disputed') throw httpError(409, 'There is no open dispute.');
      if (!['seller', 'buyer', 'split'].includes(outcome)) throw httpError(400, 'Outcome must be seller, buyer or split.');
      if (outcome === 'split' && st.locks.length < 2) throw httpError(409, 'This order has no holdback, so it cannot be split.');
      st.dispute.resolvedAt = now();
      st.dispute.outcome = outcome;
      st.dispute.note = String(note || '').trim();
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
  }

  async release(order, st, why) {
    st.pending = { action: 'release', why, since: st.pending ? st.pending.since : now() };
    for (const lock of st.locks) await this.settleLock(order, lock);
    delete st.pending;
    st.status = 'released';
    st.closedAt = now();
    this.log(order, 'released', `${why}. ${st.amountCkb} CKB released to the seller. Final: it cannot be reversed.`, st.index);
  }

  async refund(order, st, why) {
    st.pending = { action: 'refund', why, since: st.pending ? st.pending.since : now() };
    for (const lock of st.locks) await this.cancelLock(order, lock);
    delete st.pending;
    st.status = 'refunded';
    st.closedAt = now();
    this.log(order, 'refunded', `${why}. ${st.amountCkb} CKB returned to the buyer.`, st.index);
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
    this.log(order, 'split', `${why}. ${main.amountCkb} CKB to the seller, ${hold.amountCkb} CKB back to the buyer.`, st.index);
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
      else if ((st.status === 'delivered' || st.status === 'submitted') && n >= st.releaseAt) {
        await this.release(order, st, 'Checking window ended with no problem reported');
      }
      // Shipped with proof, no problem raised, and the lock is about to run out: pay the seller
      // (an expired lock would refund the buyer, so PayDuo must act first).
      else if (st.status === 'shipped' && n >= st.actBy) {
        await this.release(order, st, 'Lock deadline reached after proven shipping with no problem reported');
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
    const asSeller = { orders: 0, stagesReleased: 0, ckbReleased: 0, refundedForNoDelivery: 0, disputes: 0, disputesWon: 0, disputesLost: 0, splits: 0 };
    const asBuyer = { orders: 0, stagesPaid: 0, disputesOpened: 0, disputesLost: 0 };
    const proofs = [];

    for (const o of this.store.allOrders()) {
      if (slug(o.sellerHandle) === h || slug(o.sellerName) === h) {
        asSeller.orders++;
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

module.exports = { Engine, publicView, roleFor, httpError, slug, STAGE_FINAL, checkInvariants };
