// PayDuo wallets.
//
// Every user's wallet is their OWN Fiber node. PayDuo sets it up and gives the user an easy
// app on top, but the money sits in that user's own payment channels, not in a PayDuo account.
// PayDuo's hub node only routes payments between wallets; it cannot take them.
//
// What a wallet can do:
//   - see its balance (spendable, locked in deals, waiting to come in)
//   - receive: make a payment request anyone on Fiber can pay
//   - send: to another PayDuo user by handle, or pay any Fiber payment request
//   - withdraw to a CKB address: closes the wallet's channels and pays its share on-chain (real)
//   - withdraw to a bank / add money from a bank: the CKB really moves over Fiber to or from the
//     payout partner's node; the naira side is SIMULATED until a licensed partner is connected.

const crypto = require('crypto');
const { FiberClient, hexToCkb } = require('./fiber');
const { addressToScript } = require('./ckb-address');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const round8 = (n) => Math.round(Number(n) * 1e8) / 1e8;
const token = (bytes) => crypto.randomBytes(bytes).toString('hex');

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function normHandle(h) {
  return String(h || '').trim().toLowerCase().replace(/^@/, '');
}

const READY = new Set(['ChannelReady', 'CHANNEL_READY']);

// ---------- Who has a wallet, and which node is theirs ----------

class WalletRegistry {
  constructor(config) {
    let list = config.wallets;
    if (!list || !list.length) {
      // Older configs: one seller node and one buyer node.
      list = [
        { id: 'seller', name: 'Seller', handle: '@seller', rpcUrl: config.sellerRpcUrl, pin: '0000' },
        { id: 'buyer', name: 'Buyer', handle: '@buyer', rpcUrl: config.buyerRpcUrl, pin: '0000' },
      ];
    }
    this.wallets = new Map();
    for (const w of list) this.add({ ...w, pin: String(w.pin || '') });
  }

  // Add a wallet (from config, or a user who signed up).
  add(w) {
    const wallet = { ...w, id: String(w.id), name: w.name || w.id, handle: '@' + normHandle(w.handle || w.id) };
    wallet.client = new FiberClient(wallet.rpcUrl, `${wallet.name}'s wallet`);
    this.wallets.set(wallet.id, wallet);
    return wallet;
  }

  list() {
    return [...this.wallets.values()];
  }

  get(id) {
    return (id && this.wallets.get(String(id))) || null;
  }

  // Find a wallet by 10-digit account number, id, @handle or name.
  find(text) {
    if (!text) return null;
    const digits = String(text).replace(/[\s-]/g, '');
    if (/^\d{10}$/.test(digits)) return this.list().find((w) => w.accountNo === digits) || null;
    const t = normHandle(text);
    return this.list().find((w) => w.id.toLowerCase() === t || normHandle(w.handle) === t || w.name.toLowerCase() === String(text).trim().toLowerCase()) || null;
  }

  client(id) {
    const w = this.get(id);
    if (!w) throw httpError(404, 'Wallet not found.');
    return w.client;
  }
}

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32).toString('hex');
}

function publicWallet(w) {
  return w ? { id: w.id, name: w.name, handle: w.handle, accountNo: w.accountNo || null } : null;
}

// What the owner of a wallet sees about their own account.
function myWallet(w) {
  return w ? { ...publicWallet(w), pinSet: hasPin(w) } : null;
}

function hasPin(w) {
  return Boolean(w.pinHash || w.pin);
}

// Compare two secrets without leaking how much of them matched.
function same(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const PASSWORD_RULES = 'Use at least 8 characters, with a letter and a number.';
const goodPassword = (pw) => typeof pw === 'string' && pw.length >= 8 && pw.length <= 128 && /[a-z]/i.test(pw) && /\d/.test(pw);

// Too many wrong tries locks the door for a while (per wallet, for passwords and for PINs).
const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000; // a login lasts 7 days on that device

// A random 10-digit account number, like a bank account number (never starts with 0).
function newAccountNo(taken) {
  for (;;) {
    const n = String(1 + crypto.randomInt(9)) + String(crypto.randomInt(1e9)).padStart(9, '0');
    if (!taken.has(n)) return n;
  }
}

// ---------- Wallet actions ----------

class WalletService {
  constructor({ store, registry, config }) {
    this.store = store;
    this.registry = registry;
    this.config = config;
    this.tries = {};
    for (const u of Object.values(store.data.users)) registry.add(u); // people who signed up
    for (const w of registry.list()) this.giveAccountNo(w);
    const bank = config.bankDesk || {};
    this.bank = bank.rpcUrl ? { ...bank, client: new FiberClient(bank.rpcUrl, bank.partnerName || 'payout partner') } : null;
  }

  // Every wallet gets a 10-digit PayDuo account number, linked to its Fiber node. Kept in the store.
  giveAccountNo(w) {
    const nos = this.store.data.accountNos;
    if (!nos[w.id]) {
      nos[w.id] = newAccountNo(new Set(Object.values(nos)));
      this.store.save();
    }
    w.accountNo = nos[w.id];
    return w;
  }

  // --- logging in (demo: a short PIN per wallet, set in config.json) ---

  // --- locks after too many wrong tries ---
  tooMany(kind, id) {
    const t = (this.tries[kind + ':' + id] ||= { n: 0, until: 0 });
    if (t.until > Date.now()) {
      const mins = Math.ceil((t.until - Date.now()) / 60000);
      throw httpError(429, `Too many wrong tries. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
    }
    return t;
  }
  failed(t) {
    t.n += 1;
    if (t.n >= MAX_TRIES) { t.n = 0; t.until = Date.now() + LOCK_MS; }
  }

  // --- logging in: username or account number + password. Each login is a new session. ---
  login(who, password) {
    const w = this.registry.find(who);
    const t = this.tooMany('login', w ? w.id : String(who || '').toLowerCase());
    let ok = false;
    if (w && w.passwordHash) ok = same(hashPin(password, w.salt), w.passwordHash);
    else if (w && w.password) ok = same(password, w.password); // demo accounts from config
    else if (w && w.pinHash) ok = same(hashPin(password, w.salt), w.pinHash); // accounts made before passwords
    if (!ok) {
      this.failed(t);
      throw httpError(401, 'Wrong username or password.');
    }
    t.n = 0;
    const token = 'ws_' + crypto.randomBytes(24).toString('hex');
    const sessions = this.store.data.sessions;
    for (const [k, v] of Object.entries(sessions)) if (v.exp < Date.now()) delete sessions[k];
    sessions[token] = { walletId: w.id, exp: Date.now() + SESSION_MS, at: now() };
    this.store.save();
    return { walletKey: token, wallet: myWallet(w) };
  }

  logout(key) {
    if (key && this.store.data.sessions[key]) {
      delete this.store.data.sessions[key];
      this.store.save();
    }
    return { ok: true };
  }

  // --- transaction PIN: set after sign-up, asked before money leaves the wallet ---
  setPin(walletId, { pin, currentPin } = {}) {
    const w = this.registry.get(walletId);
    if (!/^\d{4}$/.test(String(pin || ''))) throw httpError(400, 'Your PIN must be exactly 4 digits.');
    if (/^(\d)\1{3}$/.test(pin) || ['1234', '4321', '0000', '1212'].includes(pin)) throw httpError(400, 'That PIN is too easy to guess. Pick another.');
    if (hasPin(w)) this.checkPin(walletId, currentPin);
    const u = this.store.data.users[walletId];
    if (!u) throw httpError(400, 'Demo accounts keep their PIN from the settings file.');
    u.pinSalt = u.pinSalt || token(8);
    u.pinHash = hashPin(pin, u.pinSalt);
    w.pinSalt = u.pinSalt;
    w.pinHash = u.pinHash;
    this.store.save();
    return { wallet: myWallet(w) };
  }

  checkPin(walletId, pin) {
    const w = this.registry.get(walletId);
    if (!w) throw httpError(404, 'Wallet not found.');
    if (!hasPin(w)) throw httpError(409, 'Set your transaction PIN first (Profile).');
    const t = this.tooMany('pin', w.id);
    const ok = w.pinHash ? same(hashPin(pin, w.pinSalt || w.salt), w.pinHash) : same(pin, w.pin);
    if (!ok) {
      this.failed(t);
      throw httpError(403, 'Wrong PIN.');
    }
    t.n = 0;
    return true;
  }

  fromKey(key) {
    if (!key) return null;
    const s = this.store.data.sessions[key];
    if (!s) return null;
    if (s.exp < Date.now()) {
      delete this.store.data.sessions[key];
      return null;
    }
    return this.registry.get(s.walletId);
  }

  // --- signing up ---
  // Every new user gets a brand-new Fiber wallet of their own (see wallet-host.js).

  signupInfo() {
    return { enabled: Boolean(this.host && this.host.enabled()) };
  }

  async signup({ name, username, phone, password, agree }) {
    if (!this.signupInfo().enabled) throw httpError(403, 'Sign-up is closed on this server.');
    const n = String(name || '').trim();
    const u = normHandle(username);
    const ph = String(phone || '').replace(/[\s-]/g, '');
    if (n.length < 2) throw httpError(400, 'Enter your name.');
    if (!/^[a-z0-9_]{3,20}$/.test(u)) throw httpError(400, 'Usernames use 3 to 20 letters, numbers or _.');
    if (this.registry.find(u)) throw httpError(409, 'That username is taken.');
    if (!/^(\+234|0)[789][01]\d{8}$/.test(ph)) throw httpError(400, 'Enter a Nigerian phone number, like 0803 123 4567.');
    if (!goodPassword(password)) throw httpError(400, PASSWORD_RULES);
    if (!agree) throw httpError(400, 'Please accept the terms to continue.');
    const salt = token(8);
    const user = { id: 'u_' + token(5), name: n, handle: '@' + u, phone: ph, salt, passwordHash: hashPin(password, salt), createdAt: now() };
    this.host.create(user); // fills in rpcUrl and starts setting up the wallet in the background
    this.store.data.users[user.id] = user;
    this.store.save();
    this.giveAccountNo(this.registry.add(user));
    return this.login(u, password);
  }

  // Free test CKB from PayDuo's vault (the hub), paid over Fiber. Once a day per wallet.
  async claimTestCkb(walletId) {
    this.requireReady(walletId);
    if (!this.bank) throw httpError(503, 'Test CKB is not set up on this server.');
    const amt = (this.config.testCkb && this.config.testCkb.amountCkb) || 1000;
    const last = (this.store.data.walletTx[walletId] || []).find((e) => e.type === 'test_ckb');
    if (last && Date.now() - last.at < 24 * 3600 * 1000) throw httpError(429, 'You already got test CKB today. Try again tomorrow.');
    const w = this.registry.get(walletId);
    const inv = await w.client.newInvoice({ amountCkb: amt, description: `PayDuo test CKB for ${w.handle}`, currency: this.config.currency, expirySeconds: 600 });
    const r = await this.payAndWait(this.bank.client, inv.invoice_address);
    this.record(walletId, { type: 'test_ckb', direction: 'in', amountCkb: amt, counterparty: 'PayDuo test vault', paymentHash: r.paymentHash, status: r.status });
    return { amountCkb: amt, ...r };
  }

  // Wallet actions need the wallet to be fully set up.
  requireReady(walletId) {
    const w = this.registry.get(walletId);
    const st = w && w.setup && w.setup.status;
    if (st && st !== 'ready') throw httpError(409, st === 'needs_funding' ? 'Add CKB to activate your wallet first.' : 'Your wallet is still being set up. This takes a few minutes.');
  }

  // --- activity ---

  record(walletId, entry) {
    if (!walletId || !this.registry.get(walletId)) return null;
    const list = (this.store.data.walletTx[walletId] = this.store.data.walletTx[walletId] || []);
    const e = { id: 'tx_' + token(6), at: now(), status: 'done', ...entry };
    if (e.amountCkb !== undefined) e.amountCkb = round8(e.amountCkb);
    list.unshift(e);
    if (list.length > 500) list.length = 500;
    this.store.save();
    return e;
  }

  // Order money events also show in both wallets' activity.
  recordOrderEvent(entry, order) {
    if (!order) return;
    const st = entry.stage !== null && entry.stage !== undefined ? order.stages[entry.stage] : null;
    const base = { orderId: order.id, orderTitle: order.title, stage: st ? st.title : null };
    const s = order.sellerWalletId;
    const b = order.buyerWalletId;
    switch (entry.event) {
      case 'deposit_paid':
        this.record(b, { ...base, type: 'order_deposit', direction: 'out', amountCkb: order.deposit.amountCkb, counterparty: order.sellerName, note: 'Deposit paid (final)' });
        this.record(s, { ...base, type: 'order_deposit', direction: 'in', amountCkb: order.deposit.amountCkb, counterparty: order.buyerName, note: 'Deposit received (final)' });
        break;
      case 'stage_locked':
        this.record(b, { ...base, type: 'order_locked', direction: 'out', amountCkb: st.amountCkb, counterparty: order.sellerName, status: 'locked', note: 'Locked until delivery' });
        this.record(s, { ...base, type: 'order_locked', direction: 'none', amountCkb: st.amountCkb, counterparty: order.buyerName, status: 'locked', note: "Buyer's money is locked for you" });
        break;
      case 'released':
        this.record(s, { ...base, type: 'order_released', direction: 'in', amountCkb: st.amountCkb, counterparty: order.buyerName, note: 'Released to you (final)' });
        this.record(b, { ...base, type: 'order_released', direction: 'none', amountCkb: st.amountCkb, counterparty: order.sellerName, note: 'Released to the seller' });
        break;
      case 'refunded':
        this.record(b, { ...base, type: 'order_refunded', direction: 'in', amountCkb: st.amountCkb, counterparty: order.sellerName, note: 'Returned to you' });
        this.record(s, { ...base, type: 'order_refunded', direction: 'none', amountCkb: st.amountCkb, counterparty: order.buyerName, note: 'Returned to the buyer' });
        break;
      case 'split': {
        const main = st.locks.find((l) => l.label === 'main');
        const hold = st.locks.find((l) => l.label === 'holdback');
        this.record(s, { ...base, type: 'order_split', direction: 'in', amountCkb: main.amountCkb, counterparty: order.buyerName, note: 'Split decided by reviewer: your part' });
        this.record(b, { ...base, type: 'order_split', direction: 'in', amountCkb: hold.amountCkb, counterparty: order.sellerName, note: 'Split decided by reviewer: returned to you' });
        break;
      }
      default:
    }
  }

  async activity(walletId) {
    const list = this.store.data.walletTx[walletId] || [];
    // Check payment requests that are still waiting to be paid.
    const client = this.registry.client(walletId);
    let changed = false;
    for (const e of list) {
      if (e.type === 'receive' && e.status === 'waiting') {
        try {
          const inv = await client.getInvoice(e.paymentHash);
          if (inv.status === 'Paid') Object.assign(e, { status: 'done', paidAt: now() }), (changed = true);
          else if (inv.status === 'Expired' || inv.status === 'Cancelled') (e.status = 'expired'), (changed = true);
        } catch {
          /* node offline: leave as is */
        }
      }
    }
    if (changed) this.store.save();
    return list;
  }

  // --- balance: read straight from the wallet's own Fiber channels ---

  async balance(walletId) {
    const w = this.registry.get(walletId);
    if (w && w.setup && w.setup.status !== 'ready') {
      return { currency: this.config.currency, availableCkb: 0, lockedInDealsCkb: 0, incomingHeldCkb: 0, canReceiveCkb: 0, openChannels: 0, channels: [] };
    }
    const client = this.registry.client(walletId);
    const res = await client.listChannels(true);
    const channels = (res.channels || []).filter((c) => !c.funding_udt_type_script); // CKB channels only
    let available = 0;
    let lockedInDeals = 0;
    let incomingHeld = 0;
    let canReceive = 0;
    let open = 0;
    for (const c of channels) {
      const state = (c.state && c.state.state_name) || '';
      if (!READY.has(state)) continue;
      open++;
      available += hexToCkb(c.local_balance) || 0;
      lockedInDeals += hexToCkb(c.offered_tlc_balance) || 0;
      incomingHeld += hexToCkb(c.received_tlc_balance) || 0;
      canReceive += hexToCkb(c.remote_balance) || 0;
    }
    return {
      currency: this.config.currency,
      availableCkb: round8(available), // can be spent or withdrawn now
      lockedInDealsCkb: round8(lockedInDeals), // paid by this wallet, locked in PayDuo orders
      incomingHeldCkb: round8(incomingHeld), // buyers' money locked for this wallet as seller
      canReceiveCkb: round8(canReceive), // how much more this wallet can take in right now
      openChannels: open,
      channels: channels.map((c) => ({
        channelId: c.channel_id,
        state: c.state && c.state.state_name,
        balanceCkb: hexToCkb(c.local_balance),
        peer: c.pubkey || c.peer_id || null,
      })),
    };
  }

  // --- receive ---

  async receive(walletId, { amountCkb, note }) {
    this.requireReady(walletId);
    const amt = round8(amountCkb);
    if (!(amt > 0)) throw httpError(400, 'Enter an amount to receive.');
    const client = this.registry.client(walletId);
    const inv = await client.newInvoice({
      amountCkb: amt,
      description: `PayDuo: ${String(note || 'payment').slice(0, 100)}`,
      currency: this.config.currency,
      expirySeconds: this.config.timings.invoiceExpirySeconds,
    });
    const e = this.record(walletId, {
      type: 'receive',
      direction: 'in',
      amountCkb: amt,
      note: note || '',
      status: 'waiting',
      paymentHash: inv.invoice.data.payment_hash,
      invoiceAddress: inv.invoice_address,
    });
    return { invoiceAddress: inv.invoice_address, paymentHash: e.paymentHash, amountCkb: amt, activityId: e.id };
  }

  // --- send ---

  async payAndWait(client, invoiceAddress, waitSeconds = 20) {
    const sent = await client.sendPayment(invoiceAddress);
    const hash = sent.payment_hash;
    const until = now() + waitSeconds * 1000;
    let p = sent;
    while (p.status !== 'Success' && p.status !== 'Failed' && now() < until) {
      await sleep(1000);
      p = await client.getPayment(hash);
    }
    if (p.status === 'Failed') throw httpError(502, `The payment did not go through: ${p.failed_error || 'no route'}. Nothing was taken.`);
    return { paymentHash: hash, status: p.status === 'Success' ? 'done' : 'sending', feeCkb: hexToCkb(p.fee) || 0 };
  }

  async send(walletId, { to, amountCkb, note }) {
    this.requireReady(walletId);
    const from = this.registry.get(walletId);
    const target = String(to || '').trim();
    if (!target) throw httpError(400, 'Who are you sending to? Enter a PayDuo username or paste a Fiber payment request.');
    const recipient = this.registry.find(target);

    if (recipient) {
      if (recipient.id === from.id) throw httpError(400, 'You cannot send money to yourself.');
      const amt = round8(amountCkb);
      if (!(amt > 0)) throw httpError(400, 'Enter an amount to send.');
      const inv = await recipient.client.newInvoice({
        amountCkb: amt,
        description: `PayDuo transfer from ${from.handle}${note ? ': ' + String(note).slice(0, 80) : ''}`,
        currency: this.config.currency,
        expirySeconds: 600,
      });
      const r = await this.payAndWait(from.client, inv.invoice_address);
      this.record(from.id, { type: 'send', direction: 'out', amountCkb: amt, counterparty: recipient.handle, note: note || '', paymentHash: r.paymentHash, status: r.status, feeCkb: r.feeCkb });
      this.record(recipient.id, { type: 'receive', direction: 'in', amountCkb: amt, counterparty: from.handle, note: note || '', paymentHash: r.paymentHash, status: r.status });
      return { to: publicWallet(recipient), amountCkb: amt, ...r };
    }

    if (/^fib[a-z]?1/i.test(target)) {
      // Any Fiber payment request (the amount is inside it).
      const r = await this.payAndWait(from.client, target);
      const amt = amountCkb ? round8(amountCkb) : undefined;
      this.record(from.id, { type: 'send', direction: 'out', amountCkb: amt, counterparty: 'Fiber payment request', note: note || '', paymentHash: r.paymentHash, status: r.status, feeCkb: r.feeCkb, invoiceAddress: target });
      return { to: null, ...r };
    }

    throw httpError(404, 'No PayDuo user with that username, and it is not a Fiber payment request.');
  }

  // --- withdraw to a CKB address (real, on-chain) ---

  async withdrawToChain(walletId, { address }) {
    this.requireReady(walletId);
    const network = this.config.network || 'testnet';
    let script;
    try {
      script = addressToScript(address, network);
    } catch (err) {
      throw httpError(400, err.message);
    }
    const client = this.registry.client(walletId);
    const res = await client.listChannels();
    const ready = (res.channels || []).filter((c) => !c.funding_udt_type_script && READY.has(c.state && c.state.state_name));
    if (!ready.length) throw httpError(409, 'This wallet has no open channel to withdraw from.');
    if (ready.some((c) => BigInt(c.offered_tlc_balance || '0x0') > 0n || BigInt(c.received_tlc_balance || '0x0') > 0n))
      throw httpError(409, 'Some of your money is locked in an order. Finish those orders first, then withdraw.');
    let total = 0;
    for (const c of ready) {
      total += hexToCkb(c.local_balance) || 0;
      await client.shutdownChannel(c.channel_id, script);
    }
    this.record(walletId, {
      type: 'withdraw_chain',
      direction: 'out',
      amountCkb: total,
      counterparty: address,
      status: 'closing',
      note: 'Withdrawn to a CKB address. It arrives after the closing transaction is confirmed (usually a few minutes). A small network fee is taken.',
    });
    return { amountCkb: round8(total), address, channelsClosed: ready.length, note: 'Arrives on the CKB chain after confirmation.' };
  }

  // --- bank (naira side simulated, CKB side real) ---

  bankInfo() {
    if (!this.bank) return { enabled: false };
    return {
      enabled: true,
      simulated: true,
      partnerName: this.bank.partnerName || 'Payout partner',
      ngnPerCkb: this.bank.ngnPerCkb,
      feePercent: this.bank.feePercent || 0,
      banks: this.bank.banks || [],
    };
  }

  requireBank() {
    if (!this.bank) throw httpError(503, 'Bank transfers are not set up on this PayDuo server.');
    return this.bank;
  }

  quote({ amountCkb, amountNgn }) {
    const b = this.requireBank();
    const fee = (b.feePercent || 0) / 100;
    if (amountCkb) {
      const ckb = round8(amountCkb);
      return { amountCkb: ckb, amountNgn: Math.floor(ckb * b.ngnPerCkb * (1 - fee) * 100) / 100, feePercent: b.feePercent || 0, ngnPerCkb: b.ngnPerCkb };
    }
    const ngn = Number(amountNgn);
    return { amountNgn: ngn, amountCkb: round8((ngn / b.ngnPerCkb) * (1 - fee)), feePercent: b.feePercent || 0, ngnPerCkb: b.ngnPerCkb };
  }

  // Simulated account-name check. A real partner looks the name up from the bank.
  resolveAccount({ bankCode, accountNumber }) {
    const b = this.requireBank();
    const bank = (b.banks || []).find((x) => x.code === String(bankCode));
    if (!bank) throw httpError(400, 'Choose a bank from the list.');
    if (!/^\d{10}$/.test(String(accountNumber || ''))) throw httpError(400, 'Nigerian account numbers have 10 digits.');
    return { bank: bank.name, accountNumber: String(accountNumber), accountName: null, simulated: true, note: 'Name check needs a payout partner. In the demo, the user types the account name.' };
  }

  async withdrawToBank(walletId, { amountCkb, bankCode, accountNumber, accountName }) {
    this.requireReady(walletId);
    const b = this.requireBank();
    const acct = this.resolveAccount({ bankCode, accountNumber });
    const name = String(accountName || '').trim();
    if (name.length < 3) throw httpError(400, 'Enter the account name.');
    const q = this.quote({ amountCkb });
    if (!(q.amountCkb > 0)) throw httpError(400, 'Enter an amount to withdraw.');
    const w = this.registry.get(walletId);
    // Real: the CKB goes over Fiber from the user's wallet to the payout partner's node.
    const inv = await b.client.newInvoice({
      amountCkb: q.amountCkb,
      description: `PayDuo bank withdrawal for ${w.handle}`,
      currency: this.config.currency,
      expirySeconds: 600,
    });
    const r = await this.payAndWait(w.client, inv.invoice_address);
    // Simulated: the partner sends naira to the bank account.
    const ref = 'PDW' + token(5).toUpperCase();
    const payout = { ref, kind: 'withdrawal', walletId, ...q, bank: acct.bank, accountNumber: acct.accountNumber, accountName: name, paymentHash: r.paymentHash, status: 'naira_sent_simulated', at: now() };
    this.store.data.payouts[ref] = payout;
    this.record(walletId, {
      type: 'withdraw_bank',
      direction: 'out',
      amountCkb: q.amountCkb,
      amountNgn: q.amountNgn,
      counterparty: `${acct.bank} ${acct.accountNumber.slice(0, 3)}****${acct.accountNumber.slice(-3)} (${name})`,
      paymentHash: r.paymentHash,
      reference: ref,
      status: 'done',
      note: `₦${q.amountNgn.toLocaleString('en-NG')} sent to the bank (simulated)`,
    });
    return payout;
  }

  // Add money by bank transfer: shows the partner's account to pay into (simulated).
  startTopUp(walletId, { amountNgn }) {
    this.requireReady(walletId);
    const b = this.requireBank();
    const ngn = Number(amountNgn);
    if (!(ngn >= 100)) throw httpError(400, 'Add at least ₦100.');
    const q = this.quote({ amountNgn: ngn });
    const ref = 'PDT' + token(5).toUpperCase();
    const payout = {
      ref,
      kind: 'topup',
      walletId,
      ...q,
      payInto: { bank: b.topUpBank || 'Demo Bank (simulated)', accountNumber: b.topUpAccount || '0123456789', accountName: b.partnerName || 'Payout partner', reference: ref },
      status: 'waiting_for_transfer',
      at: now(),
    };
    this.store.data.payouts[ref] = payout;
    this.store.save();
    return payout;
  }

  // Demo button "I've sent the money": the partner confirms (simulated) and pays real CKB over Fiber.
  async confirmTopUp(walletId, ref) {
    this.requireReady(walletId);
    const b = this.requireBank();
    const p = this.store.data.payouts[ref];
    if (!p || p.kind !== 'topup' || p.walletId !== walletId) throw httpError(404, 'Top-up not found.');
    if (p.status !== 'waiting_for_transfer') throw httpError(409, 'This top-up is already done.');
    const w = this.registry.get(walletId);
    const inv = await w.client.newInvoice({ amountCkb: p.amountCkb, description: `PayDuo top-up ${ref}`, currency: this.config.currency, expirySeconds: 600 });
    const r = await this.payAndWait(b.client, inv.invoice_address);
    p.status = 'credited';
    p.paymentHash = r.paymentHash;
    p.creditedAt = now();
    this.record(walletId, {
      type: 'topup_bank',
      direction: 'in',
      amountCkb: p.amountCkb,
      amountNgn: p.amountNgn,
      counterparty: b.partnerName || 'Payout partner',
      reference: ref,
      paymentHash: r.paymentHash,
      note: `Added ₦${p.amountNgn.toLocaleString('en-NG')} by bank transfer (simulated)`,
    });
    return p;
  }
}

module.exports = { WalletRegistry, WalletService, publicWallet, myWallet, normHandle };
