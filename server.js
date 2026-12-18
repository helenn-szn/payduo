// PayDuo API server.
// Start with: npm start   (reads config.json, or config.example.json if there is none)
//
// Who can do what is decided by a secret KEY sent with each request
// (header "x-payduo-key", or ?key=... in the URL):
//   - the seller key and the buyer key are created with each order
//   - the reviewer key is set in config.json
// and a WALLET key (header "x-payduo-wallet") from logging in with a username and PIN.
// See API.md for every endpoint.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { Store } = require('./src/store');
const { keyFrom, loadFromVault } = require('./src/secrets');
const { Reviewers } = require('./src/reviewers');
const { makeAudit } = require('./src/audit');
const { Rates } = require('./src/rates');
const { WalletRegistry, WalletService, publicWallet, myWallet } = require('./src/wallets');
const { WalletHost } = require('./src/wallet-host');
const { Engine, publicView, checkInvariants, verifyChain, stable, sha256, roleFor, httpError } = require('./src/engine');

function loadConfig() {
  const file =
    process.env.PAYDUO_CONFIG || (fs.existsSync(path.join(__dirname, 'config.json')) ? 'config.json' : 'config.example.json');
  const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, file), 'utf8'));
  config.file = file;
  // Secrets can come from the environment (Fly.io secrets) instead of the file.
  if (process.env.PORT) config.port = Number(process.env.PORT);
  delete config.reviewerKey; // reviewers now have their own accounts (scripts/add-reviewer.js)
  config.masterKey = keyFrom(process.env.PAYDUO_MASTER_KEY); // from Azure Key Vault, or the environment
  if (process.env.WALLET_PASSWORD) config.walletHost = { ...(config.walletHost || {}), password: process.env.WALLET_PASSWORD };
  return config;
}

// Fire-and-forget webhook so another service (WhatsApp, SMS, email) can tell people what happened.
function makeNotifier(config) {
  if (!config.webhookUrl) return () => {};
  return (event) => {
    fetch(config.webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) }).catch(
      (err) => console.error('webhook failed:', err.message)
    );
  };
}

const ALLOWED_UPLOADS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'application/pdf': '.pdf',
};

function createApp(config) {
  const dataDir = process.env.PAYDUO_DATA_DIR || path.join(__dirname, 'data');
  const uploadsDir = path.join(dataDir, 'uploads');
  const store = new Store(path.join(dataDir, 'orders.json'), config.masterKey || null);
  const reviewers = new Reviewers(path.join(dataDir, 'reviewers.json'), store, config.demoReviewer);
  // Demo deals: both sides are public demo accounts. Only these can be fast-forwarded or decided by the demo reviewer.
  const demoWalletIds = () => new Set([
    ...registry.list().filter((w) => w.password).map((w) => w.id),
    ...(config.demoAccounts || []).map((d) => (registry.find(d.handle) || {}).id).filter(Boolean),
  ]);
  const isDemoDeal = (o) => { const ids = demoWalletIds(); return ids.has(o.sellerWalletId) && Boolean(o.buyerWalletId) && ids.has(o.buyerWalletId); };
  // A reviewer session may act on this order (the demo reviewer only on demo deals).
  const reviewerFor = (req, order) => {
    const who = reviewers.fromKey(keyOf(req));
    if (!who) return null;
    if (reviewers.isDemo(who) && order && !isDemoDeal(order)) return null;
    return who;
  };
  const audit = makeAudit(path.join(dataDir, 'audit.log'));
  const rates = new Rates(config);
  const registry = new WalletRegistry(config);
  const wallets = new WalletService({ store, registry, config });
  const host = new WalletHost({ config, store, registry, dataDir });
  wallets.host = host;
  host.onReady = (user) => wallets.claimTestCkb(user.id);
  const webhook = makeNotifier(config);
  const notify = (event, order) => {
    wallets.recordOrderEvent(event, order);
    webhook(event);
  };
  const engine = new Engine({ store, wallets: registry, config, notify });
  const maxUploadMb = config.maxUploadMb || 25;

  const app = express();
  app.use(express.json({ limit: `${Math.ceil(maxUploadMb * 1.4)}mb` })); // base64 uploads are ~1.37x bigger
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback'); // behind Caddy on the same machine: req.ip is the real visitor
  app.use((req, res, next) => {
    // Basic browser protections.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer'); // deal links carry keys: never leak them to other sites
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.secure || req.get('x-forwarded-proto') === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (!req.path.startsWith('/api/')) {
      if (req.path === '/own') { res.setHeader('Cross-Origin-Opener-Policy', 'same-origin'); res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp'); }
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; connect-src 'self' https: wss:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    }
    // Let a separately hosted frontend call this API. Logins travel in headers, never cookies.
    res.setHeader('Access-Control-Allow-Origin', config.corsOrigin || '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-payduo-key, x-payduo-seller-token, x-payduo-wallet, x-payduo-pin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  // Evidence files: never run as a page, always downloaded or shown as media.
  app.use('/uploads', express.static(uploadsDir, { setHeaders: (res) => res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox") }));

  // Simple per-address limits (in memory): stops password guessing and sign-up floods.
  const hits = new Map();
  const limit = (name, max, windowMs) => (req, res, next) => {
    const k = name + ':' + (req.ip || '');
    const now = Date.now();
    const h = hits.get(k) && hits.get(k).reset > now ? hits.get(k) : { n: 0, reset: now + windowMs };
    h.n += 1;
    hits.set(k, h);
    if (h.n > max) return res.status(429).json({ error: 'Too many tries from this network. Please wait a few minutes.' });
    next();
  };
  app.use(express.static(path.join(__dirname, 'public')));

  const keyOf = (req) => req.get('x-payduo-key') || req.query.key || null;
  const walletKeyOf = (req) => req.get('x-payduo-wallet') || null; // headers only: logins never go in links
  const optionalWallet = (req) => wallets.fromKey(walletKeyOf(req));
  const needWallet = (req) => {
    const w = optionalWallet(req);
    if (!w) throw httpError(401, 'Please log in to your PayDuo wallet.');
    return w;
  };
  // Money leaving a wallet needs its 4-digit PIN as well as the login.
  const pinOf = (req) => req.get('x-payduo-pin') || (req.body || {}).pin;
  const needPin = (req, walletId) => {
    try {
      wallets.checkPin(walletId, pinOf(req));
    } catch (err) {
      audit('pin_failed', { wallet: walletId, path: req.path, ip: req.ip });
      throw err;
    }
    audit('money_action', { wallet: walletId, path: req.path, ip: req.ip });
  };
  const payerOf = (req, order) => (optionalWallet(req) || {}).id || order.buyerWalletId;

  const load = (req, roles) => {
    const order = store.getOrder(req.params.id);
    if (!order) throw httpError(404, 'Order not found');
    const role = reviewerFor(req, order) ? 'reviewer' : roleFor(order, keyOf(req), {});
    if (!role) throw httpError(403, 'This link is not valid for this order.');
    if (roles && !roles.includes(role)) throw httpError(403, `Only the ${roles.join(' or ')} can do this.`);
    return { order, role };
  };

  const send = (res, data, status = 200) => res.status(status).json(data);
  const route = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) send(res, out);
    } catch (err) {
      if (!err.status) console.error(err);
      send(res, { error: err.message }, err.status || 500);
    }
  };

  // After any action, return the order as this viewer may see it.
  const act = (roles, fn) =>
    route(async (req) => {
      const { role } = load(req, roles);
      const order = await fn(req, role);
      return publicView(order, role);
    });

  // ----- Health -----
  app.get('/api/health', route(async () => {
    const check = async (client) => {
      try {
        const info = await client.nodeInfo();
        return { ok: true, name: info.node_name || null, version: info.version, pubkey: info.pubkey };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    };
    const nodes = {};
    for (const w of registry.list()) nodes[w.id] = { ...(await check(w.client)), name: w.name, handle: w.handle };
    const bank = wallets.bank ? await check(wallets.bank.client) : { ok: false, error: 'not set up' };
    const allOk = Object.values(nodes).every((n) => n.ok);
    return { ok: allOk, wallets: nodes, bankDesk: bank, currency: config.currency, network: config.network || 'testnet', timings: config.timings };
  }));

  // ----- Create an order (seller) -----
  app.post('/api/orders', route(async (req) => {
    const me = needWallet(req);
    if (req.body.asBuyer) {
      // The buyer starts the deal: the seller is asked to accept before anyone pays.
      const seller = registry.find(req.body.sellerAccount);
      if (!seller) throw httpError(404, 'No PayDuo account has that number.');
      if (seller.id === me.id) throw httpError(400, 'You cannot buy from yourself.');
      const o = await engine.createOrder({ ...req.body, sellerWalletId: seller.id, buyerWalletId: me.id, proposedBy: 'buyer', sellerToken: null });
      return { order: publicView(o, 'buyer'), buyerKey: o.keys.buyer };
    }
    let order = await engine.createOrder({ ...req.body, proposedBy: 'seller', buyerWalletId: null, sellerWalletId: me.id, sellerToken: req.get('x-payduo-seller-token') || req.body.sellerToken });
    // A payment link should be payable straight away: ask for the first payment now (not for a deposit deal,
    // whose deposit request is already made).
    if (req.body.payNow && order.status === 'active' && order.stages[0] && order.stages[0].status === 'pending') {
      order = await engine.requestStage(order.id, 0);
    }
    return {
      order: publicView(order, 'seller'),
      sellerKey: order.keys.seller,
      buyerKey: order.keys.buyer,
      sellerToken: order.sellerToken,
    };
  }));

  // ----- Read -----
  app.get('/api/orders/:id', route(async (req) => {
    const { order, role } = load(req);
    // The seller gets the buyer's key too, so they can share the buyer's link.
    const t = config.timings || {};
    const days = (sec) => Math.max(1, Math.round((sec || 0) / 86400));
    const sw = registry.get(order.sellerWalletId);
    const sold = Object.values(store.data.orders || {}).filter((x) => x.sellerWalletId === order.sellerWalletId);
    return {
      ...publicView(order, role),
      ...(role === 'seller' ? { buyerKey: order.keys.buyer } : {}),
      demoDeal: isDemoDeal(order),
      sellerDevices: ((store.data.deviceKeys || {})[order.sellerWalletId] || []).map((k) => ({ id: k.id, pub: k.pub })),
      terms: { shipDays: days(t.shipDeadlineSeconds), workDays: days(t.workDeadlineSeconds), checkDays: days(t.checkWindowSeconds) },
      seller: {
        accountNo: sw && sw.accountNo ? sw.accountNo : null,
        completed: sold.filter((x) => x.status === 'completed').length,
        disputes: sold.filter((x) => x.stages.some((st) => st.dispute)).length,
        settledCkb: Math.round(sold.reduce((n, x) => n + (x.deposit && x.deposit.status === 'Paid' ? x.deposit.amountCkb : 0) + x.stages.reduce((m, st) => m + (st.locks || []).filter((l) => l.status === 'Paid').reduce((k, l) => k + l.amountCkb, 0), 0), 0) * 100) / 100,
        buyerConfirmed: sold.reduce((n, x) => n + (x.history || []).filter((h) => h.event === 'released' && /^Buyer (confirmed|approved)/.test(h.note)).length, 0),
        refunds: sold.reduce((n, x) => n + x.stages.filter((st) => st.status === 'refunded').length, 0),
        repeatBuyers: (() => { const c = {}; sold.forEach((x) => { if (x.buyerWalletId) c[x.buyerWalletId] = (c[x.buyerWalletId] || 0) + 1; }); return Object.values(c).filter((n) => n > 1).length; })(),
      },
    };
  }));

  // The deal's agreement and its tamper-evident history, for anyone in the deal (or a reviewer) to check.
  app.get('/api/orders/:id/audit', route(async (req) => {
    const { order, role } = load(req);
    const chain = verifyChain(order.history || []);
    const a = order.agreement || null;
    return {
      role,
      agreement: a && { hash: a.hash, recomputed: sha256(stable(a.terms)), matches: sha256(stable(a.terms)) === a.hash, terms: a.terms, sellerAgreedAt: a.sellerAgreedAt, buyerAgreedAt: a.buyerAgreedAt },
      chain,
      history: (order.history || []).map((h) => ({ ...h, data: h.data && role !== 'seller' && role !== 'buyer' && role !== 'reviewer' ? undefined : h.data })),
      howToCheck: 'agreement.hash = sha256 of the terms written as JSON with keys sorted. Each history entry: hash = sha256(prev + JSON({at,event,note,stage,data}) with keys sorted); the first prev is 0x00…00. A settle_invoice entry carries the preimage: sha256(preimage) must equal its payment hash.',
    };
  }));

  // QR code for payment requests and links (SVG).
  app.get('/api/qr', route(async (req, res) => {
    const text = String(req.query.text || '').slice(0, 2000);
    if (!text) throw httpError(400, 'Nothing to encode.');
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#000000', light: '#ffffff' } });
    res.type('image/svg+xml').send(svg);
  }));

  // Demo logins shown on the login screen (only if showDemoLogins is on in config).
  app.get('/api/demo-accounts', route(async () =>
    config.showDemoLogins === false ? [] : [
      ...registry.list().filter((w) => w.password).map((w) => ({ username: w.handle, name: w.name, password: w.password, pin: w.pin })),
      // Signed-up wallets kept as public demo accounts (their real password is only stored hashed; this one is shared on purpose).
      ...(config.demoAccounts || []).map((d) => { const w = registry.find(d.handle); return w ? { username: w.handle, name: w.name, password: d.password, pin: d.pin } : null; }).filter(Boolean),
    ]
  ));

  app.get('/api/demo-reviewer', route(async () => {
    const d = config.demoReviewer;
    return config.showDemoLogins === false || !d ? null : { username: d.username, password: d.password, pin: d.pin };
  }));

  // A seller's own orders (the seller token is returned when they create their first order).
  app.get('/api/my/orders', route(async (req) => {
    const tok = req.get('x-payduo-seller-token') || req.query.sellerToken;
    if (!tok || !store.getSeller(tok)) throw httpError(403, 'Unknown seller token.');
    return store
      .allOrders()
      .filter((o) => o.sellerToken === tok)
      .map((o) => ({ ...publicView(o, 'seller'), sellerKey: o.keys.seller, buyerKey: o.keys.buyer }));
  }));

  // Reviewer: every order with an open dispute.
  app.get('/api/disputes', route(async (req) => {
    const who = reviewers.fromKey(keyOf(req));
    if (!who) throw httpError(403, 'Please log in as a reviewer.');
    return store
      .allOrders()
      .filter((o) => o.stages.some((s) => s.status === 'disputed'))
      .filter((o) => !reviewers.isDemo(who) || isDemoDeal(o))
      .map((o) => publicView(o, 'reviewer'));
  }));

  // Public reputation, built from completed Fiber payments.
  app.get('/api/reputation/:handle', route(async (req) => engine.reputation(req.params.handle)));

  // ----- Deposit -----
  // The buyer pays from their PayDuo wallet (the logged-in one, or the one linked to the order).
  const payDeposit = act(['buyer'], (req) => {
    needPin(req, payerOf(req, store.getOrder(req.params.id)));
    return engine.payDeposit(req.params.id, (optionalWallet(req) || {}).id, (req.body || {}).agreementHash);
  });
  app.post('/api/orders/:id/deposit/pay', payDeposit);
  app.post('/api/orders/:id/deposit/pay-demo', payDeposit); // old name

  // ----- Stages -----
  app.post('/api/orders/:id/stages/:i/request', act(['seller'], (req) => engine.requestStage(req.params.id, req.params.i)));
  const payStage = act(['buyer'], (req) => {
    needPin(req, payerOf(req, store.getOrder(req.params.id)));
    return engine.payStage(req.params.id, req.params.i, (optionalWallet(req) || {}).id, (req.body || {}).agreementHash, (req.body || {}).custody);
  });
  app.post('/api/orders/:id/stages/:i/pay', payStage);
  app.post('/api/orders/:id/stages/:i/pay-demo', payStage); // old name
  app.post('/api/orders/:id/stages/:i/ship', act(['seller'], (req) => engine.ship(req.params.id, req.params.i, req.body || {})));
  app.post('/api/orders/:id/stages/:i/delivered', act(['seller', 'reviewer'], (req) => engine.markDelivered(req.params.id, req.params.i, req.body || {})));
  app.post('/api/orders/:id/stages/:i/submit', act(['seller'], (req) => engine.submitWork(req.params.id, req.params.i, req.body || {})));
  app.post('/api/orders/:id/stages/:i/approve', act(['buyer'], (req) => {
    const o = store.getOrder(req.params.id);
    if (o.buyerWalletId) needPin(req, o.buyerWalletId); // releasing money is final: ask for the buyer's PIN
    return engine.approve(req.params.id, req.params.i, (req.body || {}).preimages);
  }));
  // Demo deals only: skip a stage's waiting time so judges can see auto-refund and auto-release now.
  app.post('/api/orders/:id/stages/:i/skip-wait', act(['buyer', 'seller', 'reviewer'], (req) => {
    if (!isDemoDeal(store.getOrder(req.params.id))) throw httpError(403, 'Only demo deals can skip the wait.');
    audit('demo_skip_wait', { order: req.params.id, stage: Number(req.params.i), ip: req.ip });
    return engine.skipWait(req.params.id, req.params.i);
  }));
  app.post('/api/orders/:id/stages/:i/seller-share', act(['seller'], (req) => engine.sellerShare(req.params.id, req.params.i, req.body || {})));
  app.post('/api/orders/:id/stages/:i/problem', act(['buyer'], (req) => engine.openProblem(req.params.id, req.params.i, req.body || {})));
  app.post('/api/orders/:id/stages/:i/respond', act(['seller'], (req) => engine.respond(req.params.id, req.params.i, req.body || {})));
  app.post('/api/orders/:id/stages/:i/resolve', act(['reviewer'], (req) => {
    const who = reviewers.fromKey(keyOf(req));
    reviewers.checkPin(who, pinOf(req)); // deciding a dispute moves money: the reviewer's own PIN
    audit('dispute_decided', { reviewer: who, order: req.params.id, stage: Number(req.params.i), outcome: (req.body || {}).outcome, ip: req.ip });
    const rname = (reviewers.all()[who] || {}).name || who;
    return engine.resolve(req.params.id, req.params.i, req.body || {}, rname);
  }));
  app.post('/api/reviewer/login', limit('rlogin', 20, 15 * 60 * 1000), route(async (req) => {
    try {
      const r = reviewers.login((req.body || {}).username, (req.body || {}).password);
      audit('reviewer_login', { reviewer: r.reviewer.username, ip: req.ip });
      return r;
    } catch (err) {
      audit('reviewer_login_failed', { username: String((req.body || {}).username || '').slice(0, 40), ip: req.ip });
      throw err;
    }
  }));
  app.post('/api/reviewer/logout', route(async (req) => reviewers.logout(keyOf(req))));

  // ----- A deal the buyer asked for -----
  app.post('/api/orders/:id/accept', act(['seller'], async (req) => {
    let o = await engine.accept(req.params.id, (req.body || {}).agreementHash);
    if (o.status === 'active' && o.stages[0] && o.stages[0].status === 'pending') o = await engine.requestStage(o.id, 0); // payable at once
    return o;
  }));
  app.post('/api/orders/:id/decline', act(['seller'], (req) => engine.decline(req.params.id)));

  // ----- Cancel (only while no money is locked) -----
  app.post('/api/orders/:id/cancel', act(['seller', 'buyer'], (req, role) => engine.cancel(req.params.id, role)));

  // ----- Wallet -----

  app.post('/api/login', limit('login', 30, 15 * 60 * 1000), route(async (req) => {
    const who = String((req.body || {}).username || '').slice(0, 40);
    try {
      const r = wallets.login(who, (req.body || {}).password);
      audit('login', { wallet: r.wallet.id, ip: req.ip });
      return r;
    } catch (err) {
      audit('login_failed', { username: who, ip: req.ip });
      throw err;
    }
  }));
  app.post('/api/logout', route(async (req) => wallets.logout(walletKeyOf(req))));
  app.post('/api/wallet/pin', route(async (req) => wallets.setPin(needWallet(req).id, req.body || {})));
  app.get('/api/signup/check', route(async (req) => {
    const u = String(req.query.username || '').replace(/^@/, '').toLowerCase();
    return { username: u, valid: /^[a-z0-9_]{3,20}$/.test(u), available: !registry.find(u) };
  }));
  app.get('/api/signup', route(async () => wallets.signupInfo()));
  app.post('/api/wallet/setup/activate', route(async (req) => {
    const me = needWallet(req);
    const u = store.data.users[me.id];
    if (!u) throw httpError(400, 'This wallet is already active.');
    host.activate(u);
    return { setup: u.setup };
  }));
  app.post('/api/wallet/test-ckb', route(async (req) => wallets.claimTestCkb(needWallet(req).id)));
  app.post('/api/wallet/setup/retry', route(async (req) => {
    const me = needWallet(req);
    const u = store.data.users[me.id];
    if (!u) throw httpError(400, 'This wallet does not need setting up.');
    host.retry(u);
    return { setup: u.setup };
  }));
  // For the team: how sign-up wallets are made, and PayDuo's starter-CKB account to fund from the faucet.
  // ---- Keep my own keys: the user's Fiber node runs in their browser ----
  const OWN = Object.assign({ starterCkb: 330, channelCkb: 200, ckbRpc: 'https://testnet.ckbapp.dev/' }, config.ownWallet || {});
  app.get('/api/own/gateway', route(async () => {
    const g = await host.gateway(process.env.PUBLIC_HOST || config.publicHost || null);
    return { ...g, network: (config.walletHost && config.walletHost.network) || 'testnet', ckbRpc: OWN.ckbRpc, starterCkb: OWN.starterCkb, channelCkb: OWN.channelCkb };
  }));
  app.post('/api/own/fund', limit('ownfund', 3, 60 * 60 * 1000), route(async (req) => {
    const w = needWallet(req);
    const args = String((req.body || {}).lockArgs || '');
    if (!/^0x[0-9a-f]{40}$/i.test(args)) throw httpError(400, 'That is not a CKB key.');
    store.data.own = store.data.own || {};
    const user = store.data.own[w.id] = store.data.own[w.id] || {};
    user.fundedKeys = user.fundedKeys || (user.ownLockArgs ? [user.ownLockArgs] : []);
    if (user.fundedKeys.includes(args)) throw httpError(409, 'This key already got its starter test CKB.');
    if (user.fundedKeys.length >= 3) throw httpError(429, 'Each PayDuo account can fund 3 own-key wallets on the testnet.');
    const { scriptToAddress } = require('./src/ckb-address');
    const address = scriptToAddress(args, 'ckt');
    const out = await host.sendStarterCkb(address, OWN.starterCkb);
    user.ownFundedAt = Date.now();
    user.ownLockArgs = args;
    user.fundedKeys.push(args);
    store.save();
    audit('own_wallet_funded', { wallet: w.id, ip: req.ip });
    return { address, ckb: OWN.starterCkb, tx: (String(out).match(/0x[0-9a-f]{64}/i) || [null])[0] };
  }));
  app.get('/api/own/balance', route(async (req) => {
    const args = String(req.query.lockArgs || '');
    if (!/^0x[0-9a-f]{40}$/i.test(args)) throw httpError(400, 'That is not a CKB key.');
    return { ckb: await host.chainCapacity(args) };
  }));
  app.get('/api/own/hints', route(async (req) => {
    const pk = String(req.query.pubkey || '');
    if (!/^(0x)?[0-9a-f]{66}$/i.test(pk)) throw httpError(400, 'That is not a Fiber node ID.');
    return { hints: await host.routeHints(pk) };
  }));
  app.post('/api/own/link', route(async (req) => {
    const w = needWallet(req);
    const pubkey = String((req.body || {}).pubkey || '');
    if (!/^(0x)?[0-9a-f]{66}$/i.test(pubkey)) throw httpError(400, 'That is not a Fiber node ID.');
    store.data.own = store.data.own || {};
    const user = store.data.own[w.id] = store.data.own[w.id] || {};
    user.ownNodePubkey = pubkey;
    store.save();
    return { ok: true };
  }));

  const ourPubkeys = new Map(); // wallet id -> node pubkey, to tell PayDuo's own channels from outside ones
  app.get('/api/proof', route(async () => {
    await Promise.all(registry.list().filter((w) => !ourPubkeys.has(w.id)).map(async (w) => {
      try { const i = await Promise.race([w.client.nodeInfo(), new Promise((_, r) => setTimeout(r, 1500))]); ourPubkeys.set(w.id, i.pubkey || i.node_id); } catch { /* not ready */ }
    }));
    if (wallets.bank && wallets.bank.client) { try { const i = await wallets.bank.client.nodeInfo(); ourPubkeys.set('hub', i.pubkey || i.node_id); } catch { /* */ } }
    const p = await host.proof(new Set([...ourPubkeys.values()].filter(Boolean)));
    const orders = Object.values(store.data.orders || {});
    const locks = [];
    for (const o of orders) {
      const deal = o.id.slice(0, 6);
      if (o.deposit && o.deposit.paymentHash && o.deposit.status === 'Paid') locks.push({ deal, kind: 'deposit', amountCkb: o.deposit.amountCkb, paymentHash: o.deposit.paymentHash, status: 'Paid', at: o.deposit.paidAt });
      for (const st of o.stages || []) for (const l of st.locks || []) {
        if (!['Paid', 'Cancelled', 'Received'].includes(l.status)) continue;
        locks.push({
          deal, kind: 'hold', amountCkb: l.amountCkb, paymentHash: l.paymentHash, status: l.status, preimage: l.status === 'Paid' ? l.preimage : undefined,
          createdAt: l.createdAt || null, receivedAt: l.receivedAt || st.lockedAt || null,
          settledAt: l.settledAt || null, cancelledAt: l.cancelledAt || null,
          settleMs: l.settleMs ?? null, cancelMs: l.cancelMs ?? null,
          channels: l.channels || null,
          custody: l.custody === 'split' ? 'split' : 'server', sellerShareCheckedAt: l.claimableAt || null,
          at: l.settledAt || l.cancelledAt || l.receivedAt || st.lockedAt || st.requestedAt,
        });
      }
    }
    locks.sort((a, b) => (b.at || 0) - (a.at || 0));
    p.deals = orders.length;
    p.wallets = registry.list ? registry.list().length : undefined;
    p.holds = { released: locks.filter((l) => l.status === 'Paid' && l.kind === 'hold').length, refunded: locks.filter((l) => l.status === 'Cancelled').length, lockedNow: locks.filter((l) => l.status === 'Received').length };
    p.recent = locks.slice(0, 15);
    // For each deal shown: its agreement fingerprint and whether its sealed record checks out.
    p.dealsShown = {};
    for (const l of p.recent) {
      if (p.dealsShown[l.deal]) continue;
      const o = orders.find((x) => x.id.startsWith(l.deal));
      if (!o) continue;
      const c = verifyChain(o.history || []);
      p.dealsShown[l.deal] = {
        agreement: o.agreement ? o.agreement.hash : null,
        agreementIntact: o.agreement ? sha256(stable(o.agreement.terms)) === o.agreement.hash : null,
        sellerAgreed: Boolean(o.agreement && o.agreement.sellerAgreedAt),
        buyerAgreed: Boolean(o.agreement && o.agreement.buyerAgreedAt),
        recordOk: c.ok, recordEntries: (o.history || []).length, recordSeal: c.head || null,
        decisions: (o.history || []).filter((h) => h.event === 'decision').map((h) => ({ reviewer: h.data && h.data.reviewer, outcome: h.data && h.data.outcome })),
      };
    }
    p.invariants = checkInvariants(orders);
    p.ownWallets = Object.values(store.data.own || {}).filter((x) => x.ownNodePubkey).length;
    return p;
  }));
  // Who has signed up, for the team only (not the public demo reviewer). No phone numbers or keys.
  app.get('/api/admin/signups', route(async (req) => {
    const who = reviewers.fromKey(keyOf(req));
    if (!who || reviewers.isDemo(who)) throw httpError(403, 'Only PayDuo team reviewers can see sign-ups.');
    const orders = store.allOrders();
    const lastSeen = {};
    for (const s of Object.values(store.data.sessions || {})) if (s.walletId) lastSeen[s.walletId] = Math.max(lastSeen[s.walletId] || 0, s.at || 0);
    const people = Object.values(store.data.users || {})
      .map((u) => ({
        name: u.name,
        handle: u.handle,
        joinedAt: u.createdAt,
        status: (u.setup && u.setup.status) || 'ready',
        deals: orders.filter((o) => o.sellerWalletId === u.id || o.buyerWalletId === u.id).length,
        lastSeen: lastSeen[u.id] || null,
      }))
      .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));
    const day = Date.now() - 24 * 3600 * 1000;
    return { total: people.length, today: people.filter((p) => p.joinedAt > day).length, active: people.filter((p) => p.status === 'ready').length, people };
  }));
  app.get('/api/admin/host', route(async (req) => {
    if (!reviewers.fromKey(keyOf(req))) throw httpError(403, 'Please log in as a reviewer.');
    return host.status();
  }));
  app.post('/api/signup', limit('signup', config.signupPerHour || 5, 60 * 60 * 1000), route(async (req) => {
    const r = await wallets.signup(req.body || {});
    audit('signup', { wallet: r.wallet.id, ip: req.ip });
    return r;
  }));

  // Look someone up before sending to them.
  app.get('/api/users/:handle', route(async (req) => {
    const w = registry.find(req.params.handle);
    if (!w) throw httpError(404, 'No PayDuo user with that username.');
    return publicWallet(w);
  }));

  // A seller's devices: public keys the buyer's device encrypts the seller's share to.
  app.post('/api/wallet/device-key', route(async (req) => {
    const me = needWallet(req);
    const { id: devId, pub } = req.body || {};
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(String(devId || '')) || !/^[A-Za-z0-9+/=_-]{60,200}$/.test(String(pub || ''))) throw httpError(400, 'Not a device key.');
    store.data.deviceKeys = store.data.deviceKeys || {};
    const list = (store.data.deviceKeys[me.id] || []).filter((k) => k.id !== devId);
    list.unshift({ id: devId, pub, at: Date.now() });
    store.data.deviceKeys[me.id] = list.slice(0, 5);
    store.save();
    return { ok: true, devices: store.data.deviceKeys[me.id].length };
  }));

  app.get('/api/wallet', route(async (req) => {
    const me = needWallet(req);
    return { wallet: myWallet(me), setup: me.setup || { status: 'ready' }, balance: await wallets.balance(me.id) };
  }));
  app.get('/api/wallet/activity', route(async (req) => wallets.activity(needWallet(req).id)));
  app.post('/api/wallet/receive', route(async (req) => wallets.receive(needWallet(req).id, req.body || {})));
  app.post('/api/wallet/send', route(async (req) => { const me = needWallet(req); needPin(req, me.id); return wallets.send(me.id, req.body || {}); }));
  app.post('/api/wallet/withdraw/chain', route(async (req) => { const me = needWallet(req); needPin(req, me.id); return wallets.withdrawToChain(me.id, req.body || {}); }));

  // Every order this wallet is in, as seller or buyer, with the right key for each.
  app.get('/api/wallet/orders', route(async (req) => {
    const me = needWallet(req);
    return store
      .allOrders()
      .filter((o) => o.sellerWalletId === me.id || o.buyerWalletId === me.id)
      .map((o) => {
        const role = o.sellerWalletId === me.id ? 'seller' : 'buyer';
        return { ...publicView(o, role), myKey: o.keys[role], ...(role === 'seller' ? { buyerKey: o.keys.buyer } : {}) };
      });
  }));

  // Bank: the naira side is simulated; the CKB side is a real Fiber payment to the partner's node.
  app.get('/api/rates', route(async () => rates.info()));
  app.get('/api/bank', route(async () => ({ ...wallets.bankInfo(), usdPerCkb: config.usdPerCkb || null, testCkb: (config.testCkb && config.testCkb.amountCkb) || 1000, starterCkb: (config.walletHost || {}).starterCkb || 200 })));
  app.post('/api/bank/quote', route(async (req) => wallets.quote(req.body || {})));
  app.post('/api/bank/resolve', route(async (req) => wallets.resolveAccount(req.body || {})));
  app.post('/api/wallet/withdraw/bank', route(async (req) => { const me = needWallet(req); needPin(req, me.id); return wallets.withdrawToBank(me.id, req.body || {}); }));
  app.post('/api/wallet/topup', route(async (req) => wallets.startTopUp(needWallet(req).id, req.body || {})));
  app.post('/api/wallet/topup/:ref/confirm', route(async (req) => wallets.confirmTopUp(needWallet(req).id, req.params.ref)));

  // ----- Evidence upload (photos, videos, PDFs) -----
  // Body: { "filename": "unboxing.mp4", "dataUrl": "data:video/mp4;base64,...." }
  app.post('/api/orders/:id/evidence', route(async (req) => {
    const { order, role } = load(req, ['seller', 'buyer']);
    const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String((req.body || {}).dataUrl || ''));
    if (!m) throw httpError(400, 'Send the file as a base64 data URL.');
    const ext = ALLOWED_UPLOADS[m[1]];
    if (!ext) throw httpError(400, 'Only photos (JPG, PNG, WEBP, HEIC), videos (MP4, MOV, WEBM) or PDFs.');
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > maxUploadMb * 1024 * 1024) throw httpError(413, `File is larger than ${maxUploadMb} MB.`);
    const dir = path.join(uploadsDir, order.id);
    fs.mkdirSync(dir, { recursive: true });
    const name = `${Date.now()}-${role}-${crypto.randomBytes(8).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(dir, name), bytes);
    const url = `/uploads/${order.id}/${name}`;
    const digest = '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
    await engine.withOrder(order.id, (o) => { o.files = o.files || {}; o.files[url] = digest; });
    return { url, type: m[1], bytes: bytes.length, uploadedBy: role, sha256: digest };
  }));

  // Every other page is the app itself (it reads the address and shows the right screen).
  app.get(/^\/(?!api\/|uploads\/).*/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

  return { app, engine, store, wallets, registry, host, rates };
}

async function main() {
  if (process.env.KEYVAULT_URL) {
    await loadFromVault(); // secrets come from Azure Key Vault, not from files on this server
    console.log('Secrets loaded from Azure Key Vault.');
  }
  const config = loadConfig();
  if (!config.masterKey) console.log('Note: no master key, so data and wallet keys are stored unencrypted (fine for local demos only).');
  const { app, engine, host, rates, wallets } = createApp(config);
  const fx = async () => {
    if ((await rates.refresh()) && wallets.bank) wallets.bank.ngnPerCkb = Math.round(rates.usdPerCkb * rates.fx.NGN * 10000) / 10000;
  };
  fx();
  setInterval(fx, 12 * 60 * 60 * 1000);
  host.startAll().catch((err) => console.error(err.message));
  process.on('SIGINT', () => { host.stopAll(); process.exit(0); });
  if ((config.walletHost || {}).mode === 'fnn') {
    host.status().then((s) => console.log(`Sign-up wallets: starter CKB comes from ${s.funderAddress} (${s.funderCkb ?? '?'} CKB). Fund it from https://faucet.nervos.org/`)).catch(() => {});
  }
  setInterval(() => engine.tick(), (config.timings.tickSeconds || 5) * 1000);
  app.listen(config.port, () => {
    console.log(`PayDuo API is running: http://localhost:${config.port}`);
    console.log(`Using ${config.file}. Wallets: ${(config.wallets || []).map((w) => `${w.handle} -> ${w.rpcUrl}`).join(', ')}`);
    console.log('Reviewers log in at /review. Make an account with: node scripts/add-reviewer.js <username> "<Full name>"');
  });
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { createApp, loadConfig };
