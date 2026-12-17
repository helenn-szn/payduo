// Runs every PayDuo rule through the real API, against the mock Fiber nodes,
// and checks where the money ends up.  Run: npm run selftest

const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');

process.env.MOCK_NODES = 'tolu:18227,ada:18237,desk:18247,femi:18257';
const mock = require('./mock-fiber');
const { scriptToAddress } = require('../src/ckb-address');
const { createApp } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let REVIEWER = null; // a reviewer session, made by startApp()

function makeConfig(overrides = {}, webhookUrl = '') {
  return {
    port: 0,
    network: 'testnet',
    channelSnapDelayMs: 0,
    currency: 'Fibt',
    wallets: [
      { id: 'tolu', name: "Tolu's Couture", handle: '@tolucouture', rpcUrl: 'http://127.0.0.1:18227', pin: '1357', password: 'tolu1111' },
      { id: 'ada', name: 'Ada', handle: '@ada', rpcUrl: 'http://127.0.0.1:18237', pin: '1357', password: 'ada22222' },
      { id: 'femi', name: 'Femi Builds', handle: '@femi', rpcUrl: 'http://127.0.0.1:18257', pin: '1357', password: 'femi3333' },
    ],
    signup: { enabled: true },
    signupPerHour: 50,
    walletHost: { mode: 'mock', firstPort: 18300 },
    bankDesk: { partnerName: 'Test payout partner', rpcUrl: 'http://127.0.0.1:18247', ngnPerCkb: 10, feePercent: 1, banks: [{ code: '058', name: 'GTBank' }] },
    webhookUrl,
    maxUploadMb: 1,
    timings: {
      invoiceExpirySeconds: 3600,
      shipDeadlineSeconds: 2,
      workDeadlineSeconds: 2,
      checkWindowSeconds: 2,
      lockSeconds: 600,
      safetyMarginSeconds: 60,
      tickSeconds: 1,
      ...overrides,
    },
  };
}

function startApp(config) {
  process.env.PAYDUO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'payduo-'));
  // A reviewer account with a known password and PIN, the way scripts/add-reviewer.js would make one.
  const crypto = require('crypto');
  const salt = 'testsalt';
  const h = (x, sl) => crypto.scryptSync(String(x), sl, 32).toString('hex');
  fs.writeFileSync(path.join(process.env.PAYDUO_DATA_DIR, 'reviewers.json'), JSON.stringify({ judge: { name: 'Judge', salt, passwordHash: h('judge-pass-1', salt), pinHash: h('1357', salt + 'pin') } }));
  const { app, engine } = createApp(config);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { key, body, sellerToken, wallet, pin = '1357' } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (pin) headers['x-payduo-pin'] = pin;
    if (key) headers['x-payduo-key'] = key;
    if (wallet) headers['x-payduo-wallet'] = wallet;
    if (sellerToken) headers['x-payduo-seller-token'] = sellerToken;
    const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await r.json();
    return { status: r.status, json };
  };
  const ok = async (method, url, opts) => {
    const r = await call(method, url, opts);
    if (r.status >= 400) throw new Error(`${method} ${url} -> ${r.status}: ${r.json.error}`);
    return r.json;
  };
  return { server, engine, base, call, ok };
}

async function balances() {
  const r = await fetch('http://127.0.0.1:18227', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'mock_balances', params: [] }),
  });
  return (await r.json()).result;
}

async function main() {
  const servers = mock.start();

  // Capture webhook notifications.
  const events = [];
  const hook = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      events.push(JSON.parse(b));
      res.end('ok');
    });
  });
  await new Promise((r) => hook.listen(0, r));
  const hookUrl = `http://127.0.0.1:${hook.address().port}/hook`;

  const A = startApp(makeConfig({}, hookUrl));
  const { ok, call, engine } = A;
  REVIEWER = (await ok('POST', '/api/reviewer/login', { body: { username: 'judge', password: 'judge-pass-1' } })).reviewerKey;

  const results = [];
  const test = async (name, fn) => {
    try {
      await fn();
      results.push(`PASS  ${name}`);
    } catch (err) {
      results.push(`FAIL  ${name}\n      ${err.stack.split('\n').slice(0, 3).join('\n      ')}`);
    }
  };

  // Log in to the test wallets.
  const W = {};
  for (const [u, password] of [['tolucouture', 'tolu1111'], ['@ada', 'ada22222'], ['femi', 'femi3333']]) W[u.replace('@', '')] = (await ok('POST', '/api/login', { body: { username: u, password } })).walletKey;

  // Helpers that walk an order forward through the API. Tolu sells, Ada buys and pays from her wallet.
  const create = (body, sellerToken) => ok('POST', '/api/orders', { body, sellerToken, wallet: W.tolucouture });
  const dress = (extra = {}) => create({ type: 'deposit_balance', title: 'Custom dress', priceCkb: 400, depositPercent: 50, sellerName: "Tolu's Couture", buyerName: 'Ada', ...extra });
  const lockStage = async (c, i = 0) => {
    await ok('POST', `/api/orders/${c.order.id}/stages/${i}/request`, { key: c.sellerKey });
    return ok('POST', `/api/orders/${c.order.id}/stages/${i}/pay`, { key: c.buyerKey, wallet: W.ada });
  };
  const dressLocked = async (extra) => {
    const c = await dress(extra);
    if (c.order.deposit) await ok('POST', `/api/orders/${c.order.id}/deposit/pay`, { key: c.buyerKey, wallet: W.ada });
    await lockStage(c);
    return c;
  };
  const get = (c, key) => ok('GET', `/api/orders/${c.order.id}`, { key: key || c.buyerKey });

  // ---------------- deposit + balance ----------------

  await test('Deposit goes to the seller at once and is final', async () => {
    const before = await balances();
    const c = await dress();
    assert.strictEqual(c.order.status, 'awaiting_deposit');
    const o = await ok('POST', `/api/orders/${c.order.id}/deposit/pay`, { key: c.buyerKey, wallet: W.ada });
    assert.strictEqual(o.status, 'active');
    assert.strictEqual((await balances()).seller_ckb - before.seller_ckb, 200);
  });

  await test('Balance is locked: it leaves the buyer but does not reach the seller', async () => {
    const before = await balances();
    const c = await dressLocked();
    const o = await get(c);
    assert.strictEqual(o.stages[0].status, 'locked');
    const b = await balances();
    assert.strictEqual(b.locked_ckb - before.locked_ckb, 200);
    assert.strictEqual(b.seller_ckb - before.seller_ckb, 200); // only the deposit
  });

  await test('Happy path: "I got it" releases the balance to the seller', async () => {
    const c = await dressLocked();
    const before = await balances();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL 123' } });
    const o = await ok('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey });
    assert.strictEqual(o.stages[0].status, 'released');
    assert.strictEqual(o.status, 'completed');
    assert.strictEqual((await balances()).seller_ckb - before.seller_ckb, 200);
  });

  await test('Silence after proven delivery releases the balance automatically', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL 2' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/delivered`, { key: c.sellerKey, body: { proof: 'Courier photo' } });
    await sleep(2300);
    await engine.tick();
    assert.strictEqual((await get(c)).stages[0].status, 'released');
  });

  await test('Seller never ships: the balance returns to the buyer automatically', async () => {
    const before = await balances();
    const c = await dressLocked();
    await sleep(2300);
    await engine.tick();
    assert.strictEqual((await get(c)).stages[0].status, 'refunded');
    assert.strictEqual(before.buyer_ckb - (await balances()).buyer_ckb, 200); // only the deposit was spent
  });

  await test('Full escrow: nothing reaches the seller before delivery', async () => {
    const before = await balances();
    const c = await create({ type: 'escrow', title: 'Sneakers', priceCkb: 150, sellerName: 'Kicks', buyerName: 'Bisi' });
    assert.strictEqual(c.order.deposit, null);
    assert.strictEqual(c.order.stages[0].amountCkb, 150);
    await lockStage(c);
    assert.strictEqual((await balances()).seller_ckb, before.seller_ckb);
  });

  // ---------------- who can do what ----------------

  await test('Only the right person can act: wrong key, buyer shipping, seller approving are refused', async () => {
    const c = await dressLocked();
    assert.strictEqual((await call('GET', `/api/orders/${c.order.id}`, { key: 'nonsense' })).status, 403);
    assert.strictEqual((await call('GET', `/api/orders/${c.order.id}`)).status, 403);
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.buyerKey, body: { proof: 'x' } })).status, 403);
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL' } });
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.sellerKey })).status, 403);
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/resolve`, { key: c.sellerKey, body: { outcome: 'seller' } })).status, 403);
  });

  await test('The secret is hidden until release, then it becomes a checkable receipt', async () => {
    const c = await dressLocked();
    let o = await get(c, c.sellerKey);
    assert.strictEqual(o.stages[0].locks[0].preimage, undefined);
    assert.strictEqual(o.keys, undefined);
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL' } });
    o = await ok('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey });
    const lock = o.stages[0].locks[0];
    const hash = '0x' + crypto.createHash('sha256').update(Buffer.from(lock.preimage.slice(2), 'hex')).digest('hex');
    assert.strictEqual(hash, lock.paymentHash);
  });

  // ---------------- disputes ----------------

  await test('A problem needs evidence', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 1' } });
    const r = await call('POST', `/api/orders/${c.order.id}/stages/0/problem`, { key: c.buyerKey, body: { reason: 'Wrong colour', evidence: [] } });
    assert.strictEqual(r.status, 400);
  });

  await test('Dispute for the buyer: refunded. For the seller: released', async () => {
    for (const [outcome, expect] of [['buyer', 'refunded'], ['seller', 'released']]) {
      const c = await dressLocked();
      await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG' } });
      await ok('POST', `/api/orders/${c.order.id}/stages/0/problem`, { key: c.buyerKey, body: { reason: 'Wrong colour', evidence: ['/uploads/x.jpg'] } });
      await ok('POST', `/api/orders/${c.order.id}/stages/0/respond`, { key: c.sellerKey, body: { response: 'Emerald in daylight', evidence: ['/uploads/y.jpg'] } });
      const list = await ok('GET', '/api/disputes', { key: REVIEWER });
      assert.ok(list.some((o) => o.id === c.order.id));
      const o = await ok('POST', `/api/orders/${c.order.id}/stages/0/resolve`, { key: REVIEWER, body: { outcome, note: 'checked photos' } });
      assert.strictEqual(o.stages[0].status, expect);
    }
  });

  await test('Holdback lets a dispute end in a split (80% seller, 20% buyer)', async () => {
    const before = await balances();
    const c = await dressLocked({ holdbackPercent: 20, depositPercent: 0, type: 'escrow' });
    let o = await get(c);
    assert.deepStrictEqual(o.stages[0].locks.map((l) => l.amountCkb), [320, 80]);
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/problem`, { key: c.buyerKey, body: { reason: 'Small tear', evidence: ['photo'] } });
    o = await ok('POST', `/api/orders/${c.order.id}/stages/0/resolve`, { key: REVIEWER, body: { outcome: 'split' } });
    assert.strictEqual(o.stages[0].status, 'split');
    const b = await balances();
    assert.strictEqual(b.seller_ckb - before.seller_ckb, 320);
    assert.strictEqual(before.buyer_ckb - b.buyer_ckb, 320);
  });

  await test('Split is refused when there is no holdback', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/problem`, { key: c.buyerKey, body: { reason: 'x', evidence: ['p'] } });
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/resolve`, { key: REVIEWER, body: { outcome: 'split' } })).status, 409);
  });

  await test('Reviewer list needs the reviewer key', async () => {
    assert.strictEqual((await call('GET', '/api/disputes', { key: 'nope' })).status, 403);
  });

  // ---------------- milestones ----------------

  await test('Milestones: each stage is locked, delivered and released on its own', async () => {
    const before = await balances();
    const c = await create({
      type: 'milestones',
      title: 'Website for a UK client',
      sellerName: 'Femi Builds',
      buyerName: 'Jake',
      holdbackPercent: 20,
      stages: [
        { title: 'Design', amountCkb: 300 },
        { title: 'Build', amountCkb: 400 },
        { title: 'Launch', amountCkb: 200 },
      ],
    });
    const id = c.order.id;
    assert.strictEqual(c.order.kind, 'service');
    assert.strictEqual(c.order.priceCkb, 900);
    // Can't start stage 2 before stage 1 is finished.
    assert.strictEqual((await call('POST', `/api/orders/${id}/stages/1/request`, { key: c.sellerKey })).status, 409);

    // Stage 1: approved.
    await lockStage(c, 0);
    assert.strictEqual((await call('POST', `/api/orders/${id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'x' } })).status, 409);
    await ok('POST', `/api/orders/${id}/stages/0/submit`, { key: c.sellerKey, body: { proof: 'Figma link', evidence: ['https://figma.example'] } });
    await ok('POST', `/api/orders/${id}/stages/0/approve`, { key: c.buyerKey });

    // Stage 2: buyer silent, released by the review window.
    await lockStage(c, 1);
    await ok('POST', `/api/orders/${id}/stages/1/submit`, { key: c.sellerKey, body: { proof: 'Staging site link' } });
    await sleep(2300);
    await engine.tick();

    // Stage 3: dispute ends in a split.
    await lockStage(c, 2);
    await ok('POST', `/api/orders/${id}/stages/2/submit`, { key: c.sellerKey, body: { proof: 'Live site' } });
    await ok('POST', `/api/orders/${id}/stages/2/problem`, { key: c.buyerKey, body: { reason: 'Contact form broken', evidence: ['screenshot.png'] } });
    const o = await ok('POST', `/api/orders/${id}/stages/2/resolve`, { key: REVIEWER, body: { outcome: 'split' } });

    assert.deepStrictEqual(o.stages.map((s) => s.status), ['released', 'released', 'split']);
    assert.strictEqual(o.status, 'closed');
    assert.strictEqual((await balances()).seller_ckb - before.seller_ckb, 300 + 400 + 160);
  });

  await test('Milestones: freelancer delivers nothing in time, that stage is refunded', async () => {
    const c = await create({ type: 'milestones', title: 'Logo', sellerName: 'Femi Builds', buyerName: 'Jake', stages: [{ title: 'Concepts', amountCkb: 100 }] });
    await lockStage(c, 0);
    await sleep(2300);
    await engine.tick();
    assert.strictEqual((await get(c)).stages[0].status, 'refunded');
  });

  // ---------------- cancelling ----------------

  await test('No cancelling while money is locked', async () => {
    const c = await dressLocked();
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/cancel`, { key: c.buyerKey })).status, 409);
  });

  await test('Cancel after work started: deposit stays with the seller, nothing else is paid', async () => {
    const c = await dress();
    await ok('POST', `/api/orders/${c.order.id}/deposit/pay`, { key: c.buyerKey, wallet: W.ada });
    const o = await ok('POST', `/api/orders/${c.order.id}/cancel`, { key: c.buyerKey });
    assert.strictEqual(o.stages[0].status, 'cancelled');
    assert.strictEqual(o.status, 'closed');
  });

  await test('Milestones: cancelling after stage 1 keeps stage 1 paid and cancels the rest', async () => {
    const c = await create({ type: 'milestones', title: 'App', sellerName: 'Femi Builds', buyerName: 'Jake', stages: [{ title: 'A', amountCkb: 10 }, { title: 'B', amountCkb: 20 }] });
    await lockStage(c, 0);
    await ok('POST', `/api/orders/${c.order.id}/stages/0/submit`, { key: c.sellerKey, body: { proof: 'done' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey });
    const o = await ok('POST', `/api/orders/${c.order.id}/cancel`, { key: c.sellerKey });
    assert.deepStrictEqual(o.stages.map((s) => s.status), ['released', 'cancelled']);
  });

  // ---------------- lock deadline safety ----------------

  await test('Lock about to expire after proven shipping: the seller is paid first', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL slow' } });
    const raw = engine.store.getOrder(c.order.id);
    raw.stages[0].actBy = Date.now() - 1;
    engine.store.putOrder(raw);
    await engine.tick();
    assert.strictEqual((await get(c)).stages[0].status, 'released');
  });

  await test('Dispute not decided before the lock deadline: the buyer is refunded', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'DHL' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/problem`, { key: c.buyerKey, body: { reason: 'x', evidence: ['p'] } });
    const raw = engine.store.getOrder(c.order.id);
    raw.stages[0].actBy = Date.now() - 1;
    engine.store.putOrder(raw);
    await engine.tick();
    assert.strictEqual((await get(c)).stages[0].status, 'refunded');
  });

  // ---------------- payment requests that are never paid ----------------

  await test('Unpaid stage request expires: the stage goes back to "pending" so the seller can ask again', async () => {
    const B = startApp(makeConfig({ invoiceExpirySeconds: 1 }));
    const wk = (await B.ok('POST', '/api/login', { body: { username: 'tolu', password: 'tolu1111' } })).walletKey;
    const c = await B.ok('POST', '/api/orders', { wallet: wk, body: { type: 'escrow', title: 'Bag', priceCkb: 50, buyerHandle: '@ada' } });
    await B.ok('POST', `/api/orders/${c.order.id}/stages/0/request`, { key: c.sellerKey });
    await sleep(1500);
    await B.engine.tick();
    const o = await B.ok('GET', `/api/orders/${c.order.id}`, { key: c.sellerKey });
    assert.strictEqual(o.stages[0].status, 'pending');
    assert.strictEqual(o.stages[0].failedAttempts.length, 1);
    B.server.close();
  });

  await test('Unpaid deposit expires: the order is cancelled and nobody pays anything', async () => {
    const B = startApp(makeConfig({ invoiceExpirySeconds: 1 }));
    const wk = (await B.ok('POST', '/api/login', { body: { username: 'tolu', password: 'tolu1111' } })).walletKey;
    const c = await B.ok('POST', '/api/orders', { wallet: wk, body: { title: 'Dress', priceCkb: 50, depositPercent: 50, buyerHandle: '@ada' } });
    await sleep(1500);
    await B.engine.tick();
    assert.strictEqual((await B.ok('GET', `/api/orders/${c.order.id}`, { key: c.buyerKey })).status, 'cancelled');
    B.server.close();
  });

  // ---------------- uploads, seller dashboard, reputation, notifications ----------------

  await test('Evidence upload: photos are saved; other file types and huge files are refused', async () => {
    const c = await dress();
    const png = 'data:image/png;base64,' + Buffer.from('fake image bytes').toString('base64');
    const up = await ok('POST', `/api/orders/${c.order.id}/evidence`, { key: c.buyerKey, body: { filename: 'p.png', dataUrl: png } });
    const file = await fetch(A.base + up.url);
    assert.strictEqual(file.status, 200);
    const exe = 'data:application/x-msdownload;base64,' + Buffer.from('MZ').toString('base64');
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/evidence`, { key: c.buyerKey, body: { dataUrl: exe } })).status, 400);
    const big = 'data:image/png;base64,' + Buffer.alloc(1.2 * 1024 * 1024).toString('base64');
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/evidence`, { key: c.buyerKey, body: { dataUrl: big } })).status, 413);
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/evidence`, { body: { dataUrl: png } })).status, 403);
  });

  await test("Seller token groups a seller's orders for their dashboard", async () => {
    const first = await create({ type: 'escrow', title: 'One', priceCkb: 10, sellerName: 'Dash Shop', buyerName: 'X' });
    await create({ type: 'escrow', title: 'Two', priceCkb: 10, sellerName: 'Dash Shop', buyerName: 'Y' }, first.sellerToken);
    const mine = await ok('GET', '/api/my/orders', { sellerToken: first.sellerToken });
    assert.deepStrictEqual(mine.map((o) => o.title).sort(), ['One', 'Two']);
    assert.ok(mine[0].buyerKey && mine[0].sellerKey);
    assert.strictEqual((await call('GET', '/api/my/orders', { sellerToken: 'st_fake' })).status, 403);
  });

  await test('Reputation counts only real released payments, with checkable proofs', async () => {
    const r = await ok('GET', `/api/reputation/${encodeURIComponent("Tolu's Couture")}`);
    assert.ok(r.asSeller.stagesReleased >= 3);
    assert.ok(r.asSeller.disputesLost >= 1);
    assert.ok(r.proofs.length >= 3);
    for (const p of r.proofs) {
      const h = '0x' + crypto.createHash('sha256').update(Buffer.from(p.preimage.slice(2), 'hex')).digest('hex');
      assert.strictEqual(h, p.paymentHash);
    }
    const buyer = await ok('GET', '/api/reputation/ada');
    assert.ok(buyer.asBuyer.disputesOpened >= 1);
  });

  await test('Webhook notifications are sent for each event', async () => {
    await sleep(300);
    const kinds = new Set(events.map((e) => e.event));
    for (const k of ['created', 'deposit_paid', 'stage_locked', 'shipped', 'released', 'refunded', 'dispute_opened', 'split'])
      assert.ok(kinds.has(k), `missing ${k}`);
  });

  await test('Health check sees every wallet node and the payout partner', async () => {
    const h = await ok('GET', '/api/health');
    assert.ok(h.ok && h.wallets.tolu.ok && h.wallets.ada.ok && h.bankDesk.ok);
  });

  // ---------------- wallets ----------------

  await test('Login: wrong password refused, wallet routes need a login, money needs the PIN', async () => {
    assert.strictEqual((await call('POST', '/api/login', { body: { username: 'ada', password: 'nope1234' } })).status, 401);
    assert.strictEqual((await call('POST', '/api/wallet/send', { wallet: W.ada, pin: '9999', body: { to: '@femi', amountCkb: 1 } })).status, 403);
    assert.strictEqual((await call('POST', '/api/wallet/send', { wallet: W.ada, pin: null, body: { to: '@femi', amountCkb: 1 } })).status, 403);
    assert.strictEqual((await call('GET', '/api/wallet')).status, 401);
    assert.strictEqual((await call('POST', '/api/orders', { body: { title: 'x', priceCkb: 1 } })).status, 401);
  });

  await test('Balance comes from the wallet\'s own Fiber channels, including money locked in orders', async () => {
    const r = await ok('GET', '/api/wallet', { wallet: W.ada });
    assert.strictEqual(r.wallet.handle, '@ada');
    const b = await balances();
    assert.strictEqual(r.balance.availableCkb, b.buyer_ckb);
    assert.ok(r.balance.lockedInDealsCkb > 0); // earlier tests left orders locked
    const t = await ok('GET', '/api/wallet', { wallet: W.tolucouture });
    assert.ok(t.balance.incomingHeldCkb > 0);
  });

  await test('Send to a PayDuo user by username: instant, shows in both activities', async () => {
    const before = await balances();
    const r = await ok('POST', '/api/wallet/send', { wallet: W.tolucouture, body: { to: '@ada', amountCkb: 25, note: 'Change from yesterday' } });
    assert.strictEqual(r.status, 'done');
    const b = await balances();
    assert.strictEqual(before.seller_ckb - b.seller_ckb, 25);
    assert.strictEqual(b.buyer_ckb - before.buyer_ckb, 25);
    const act = await ok('GET', '/api/wallet/activity', { wallet: W.ada });
    assert.ok(act.some((e) => e.type === 'receive' && e.counterparty === '@tolucouture' && e.amountCkb === 25));
    assert.strictEqual((await call('POST', '/api/wallet/send', { wallet: W.ada, body: { to: '@ada', amountCkb: 1 } })).status, 400);
    assert.strictEqual((await call('POST', '/api/wallet/send', { wallet: W.ada, body: { to: '@nobody', amountCkb: 1 } })).status, 404);
  });

  await test('Receive: a payment request anyone on Fiber can pay; it shows as paid', async () => {
    const r = await ok('POST', '/api/wallet/receive', { wallet: W.femi, body: { amountCkb: 40, note: 'Logo deposit' } });
    assert.ok(r.invoiceAddress.startsWith('fibt1'));
    let act = await ok('GET', '/api/wallet/activity', { wallet: W.femi });
    assert.strictEqual(act.find((e) => e.id === r.activityId).status, 'waiting');
    await ok('POST', '/api/wallet/send', { wallet: W.ada, body: { to: r.invoiceAddress } });
    act = await ok('GET', '/api/wallet/activity', { wallet: W.femi });
    assert.strictEqual(act.find((e) => e.id === r.activityId).status, 'done');
  });

  await test('Orders show up in both wallets with the right key; you cannot pay your own order', async () => {
    const mine = await ok('GET', '/api/wallet/orders', { wallet: W.ada });
    assert.ok(mine.length > 5 && mine.every((o) => o.viewerRole === 'buyer' && o.myKey.startsWith('bk_')));
    const sold = await ok('GET', '/api/wallet/orders', { wallet: W.tolucouture });
    assert.ok(sold.every((o) => o.viewerRole === 'seller' && o.buyerKey));
    const c = await create({ type: 'escrow', title: 'Self', priceCkb: 5 });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/request`, { key: c.sellerKey });
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/pay`, { key: c.buyerKey, wallet: W.tolucouture })).status, 400);
    const act = await ok('GET', '/api/wallet/activity', { wallet: W.tolucouture });
    assert.ok(act.some((e) => e.type === 'order_released') && act.some((e) => e.type === 'order_deposit'));
  });

  await test('Bank withdrawal: CKB really moves to the payout partner over Fiber; naira side marked simulated', async () => {
    const info = await ok('GET', '/api/bank');
    assert.ok(info.enabled && info.simulated);
    assert.strictEqual((await call('POST', '/api/bank/resolve', { body: { bankCode: '058', accountNumber: '123' } })).status, 400);
    const before = await balances();
    const p = await ok('POST', '/api/wallet/withdraw/bank', { wallet: W.tolucouture, body: { amountCkb: 100, bankCode: '058', accountNumber: '0123456789', accountName: 'Tolu Adebayo' } });
    assert.strictEqual(p.status, 'naira_sent_simulated');
    assert.strictEqual(p.amountNgn, 990); // 100 CKB x 10 minus 1%
    const b = await balances();
    assert.strictEqual(before.seller_ckb - b.seller_ckb, 100);
    assert.strictEqual(b.nodes.desk - before.nodes.desk, 100);
  });

  await test('Add money by bank transfer: partner pays real CKB into the wallet after the (simulated) transfer', async () => {
    const t = await ok('POST', '/api/wallet/topup', { wallet: W.ada, body: { amountNgn: 5000 } });
    assert.strictEqual(t.status, 'waiting_for_transfer');
    assert.ok(t.payInto.accountNumber && t.payInto.reference === t.ref);
    const before = await balances();
    const done = await ok('POST', `/api/wallet/topup/${t.ref}/confirm`, { wallet: W.ada });
    assert.strictEqual(done.status, 'credited');
    assert.strictEqual((await balances()).buyer_ckb - before.buyer_ckb, 495);
    assert.strictEqual((await call('POST', `/api/wallet/topup/${t.ref}/confirm`, { wallet: W.ada })).status, 409);
  });

  await test('Buyer starts a deal: seller must accept before anyone pays; declining cancels it', async () => {
    const tolu = await ok('GET', '/api/users/@tolucouture');
    const r = await ok('POST', '/api/orders', { wallet: W.ada, body: { asBuyer: true, sellerAccount: tolu.accountNo, type: 'escrow', title: 'Aso-oke set', priceCkb: 40, priceCurrency: 'GBP', priceAmount: 25 } });
    assert.strictEqual(r.order.status, 'proposed');
    assert.strictEqual(r.order.priceCurrency, 'GBP');
    const id = r.order.id;
    assert.strictEqual((await call('POST', `/api/orders/${id}/stages/0/pay`, { key: r.buyerKey, wallet: W.ada })).status, 409); // not yet
    assert.strictEqual((await call('POST', `/api/orders/${id}/accept`, { key: r.buyerKey })).status, 403); // only the seller accepts
    const mine = (await ok('GET', '/api/wallet/orders', { wallet: W.tolucouture })).find((o) => o.id === id);
    assert.ok(mine && mine.viewerRole === 'seller');
    const accepted = await ok('POST', `/api/orders/${id}/accept`, { key: mine.myKey });
    assert.strictEqual(accepted.stages[0].status, 'awaiting_payment'); // payable at once
    const paid = await ok('POST', `/api/orders/${id}/stages/0/pay`, { key: r.buyerKey, wallet: W.ada });
    assert.strictEqual(paid.stages[0].status, 'locked');
    const r2 = await ok('POST', '/api/orders', { wallet: W.ada, body: { asBuyer: true, sellerAccount: tolu.accountNo, type: 'escrow', title: 'Gele', priceCkb: 5 } });
    const k2 = (await ok('GET', '/api/wallet/orders', { wallet: W.tolucouture })).find((o) => o.id === r2.order.id).myKey;
    assert.strictEqual((await ok('POST', `/api/orders/${r2.order.id}/decline`, { key: k2 })).status, 'cancelled');
    assert.strictEqual((await call('POST', '/api/orders', { wallet: W.ada, body: { asBuyer: true, sellerAccount: '0000000000', type: 'escrow', title: 'x', priceCkb: 1 } })).status, 404);
  });

  await test('Reviewers: own accounts, wrong password refused, deciding needs their PIN, data file is encrypted with a master key', async () => {
    assert.strictEqual((await call('POST', '/api/reviewer/login', { body: { username: 'judge', password: 'nope' } })).status, 401);
    assert.strictEqual((await call('GET', '/api/disputes', { key: 'test-reviewer-key' })).status, 403); // the old shared key is gone
    assert.strictEqual((await call('GET', '/api/disputes', { key: REVIEWER })).status, 200);
    const secrets = require('../src/secrets');
    const k = secrets.keyFrom(require('crypto').randomBytes(32).toString('hex'));
    const { Store } = require('../src/store');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pdenc-')), 'orders.json');
    const st = new Store(f, k);
    st.data.users.x = { name: 'Secret Name', phone: '08031234567' };
    st.save();
    const raw = fs.readFileSync(f, 'utf8');
    assert.ok(raw.startsWith('pdenc1:') && !raw.includes('Secret Name'));
    assert.strictEqual(new Store(f, k).data.users.x.name, 'Secret Name');
    assert.throws(() => new Store(f, null)); // never opens (or wipes) an encrypted file without the key
  });

  await test('Sign-up from scratch: checks every requirement, creates a brand-new wallet, then it can receive', async () => {
    assert.strictEqual((await ok('GET', '/api/signup')).enabled, true);
    const good = { name: 'Bisi Ade', username: 'bisi', phone: '0803 123 4567', password: 'bisi2026pw', agree: true };
    assert.strictEqual((await call('POST', '/api/signup', { body: { ...good, phone: '12345' } })).status, 400);
    assert.strictEqual((await call('POST', '/api/signup', { body: { ...good, password: 'short1' } })).status, 400);
    assert.strictEqual((await call('POST', '/api/signup', { body: { ...good, agree: false } })).status, 400);
    assert.strictEqual((await call('POST', '/api/signup', { body: { ...good, username: 'ada' } })).status, 409);
    const r = await ok('POST', '/api/signup', { body: good });
    assert.strictEqual(r.wallet.handle, '@bisi');
    let w = await ok('GET', '/api/wallet', { wallet: r.walletKey });
    assert.notStrictEqual(w.setup.status, 'ready'); // still being set up
    assert.strictEqual((await call('POST', '/api/wallet/receive', { wallet: r.walletKey, body: { amountCkb: 1 } })).status, 409);
    for (let i = 0; i < 20 && w.setup.status !== 'needs_funding'; i++) {
      await sleep(300);
      w = await ok('GET', '/api/wallet', { wallet: r.walletKey });
    }
    assert.strictEqual(w.setup.status, 'needs_funding'); // waits for the user to tap "Add CKB"
    await ok('POST', '/api/wallet/setup/activate', { wallet: r.walletKey });
    for (let i = 0; i < 20 && w.setup.status !== 'ready'; i++) {
      await sleep(500);
      w = await ok('GET', '/api/wallet', { wallet: r.walletKey });
    }
    assert.strictEqual(w.setup.status, 'ready');
    await sleep(500);
    assert.strictEqual((await ok('GET', '/api/wallet', { wallet: r.walletKey })).balance.availableCkb, 1000); // first CKB after activating
    assert.strictEqual((await call('POST', '/api/login', { body: { username: '@bisi', password: 'wrong123x' } })).status, 401);
    const again = await ok('POST', '/api/login', { body: { username: '@bisi', password: 'bisi2026pw' } });
    assert.strictEqual(again.wallet.pinSet, false); // the PIN comes after the account is made
    assert.strictEqual((await call('POST', '/api/wallet/send', { wallet: again.walletKey, body: { to: '@ada', amountCkb: 1 } })).status, 409);
    assert.strictEqual((await call('POST', '/api/wallet/pin', { wallet: again.walletKey, body: { pin: '1111' } })).status, 400); // too easy
    await ok('POST', '/api/wallet/pin', { wallet: again.walletKey, body: { pin: '1357' } });
    assert.strictEqual(again.wallet.accountNo.length, 10);
    assert.strictEqual((await ok('GET', '/api/users/' + again.wallet.accountNo)).handle, '@bisi'); // find people by account number
    await ok('POST', '/api/logout', { wallet: again.walletKey });
    assert.strictEqual((await call('GET', '/api/wallet', { wallet: again.walletKey })).status, 401); // logged out for real
    await ok('POST', '/api/wallet/send', { wallet: W.ada, body: { to: '@bisi', amountCkb: 7 } });
    assert.strictEqual((await ok('GET', '/api/wallet', { wallet: r.walletKey })).balance.availableCkb, 1007);
    // Free test CKB from the vault is once a day (the first one came with activation).
    assert.strictEqual((await call('POST', '/api/wallet/test-ckb', { wallet: r.walletKey })).status, 429);
    const second = await ok('POST', '/api/signup', { body: { ...good, username: 'bisi2' } });
    assert.ok(second.walletKey); // anyone can sign up: there is no fixed number of wallets
  });

  await test('Withdraw to a CKB address: refused while money is locked in orders', async () => {
    const addr = scriptToAddress('0x' + '11'.repeat(20));
    assert.strictEqual((await call('POST', '/api/wallet/withdraw/chain', { wallet: W.ada, body: { address: addr } })).status, 409);
    assert.strictEqual((await call('POST', '/api/wallet/withdraw/chain', { wallet: W.femi, body: { address: 'ckt1nonsense' } })).status, 400);
    const mainnet = scriptToAddress('0x' + '11'.repeat(20), 'ckb');
    assert.strictEqual((await call('POST', '/api/wallet/withdraw/chain', { wallet: W.femi, body: { address: mainnet } })).status, 400);
  });

  await test('Withdraw to a CKB address: closes the channel and pays the balance to that address', async () => {
    const args = '0x' + 'ab'.repeat(20);
    const before = await ok('GET', '/api/wallet', { wallet: W.femi });
    const r = await ok('POST', '/api/wallet/withdraw/chain', { wallet: W.femi, body: { address: scriptToAddress(args) } });
    assert.strictEqual(r.amountCkb, before.balance.availableCkb);
    const b = await balances();
    assert.ok(b.onchain.some((x) => x.node === 'femi' && x.args === args && x.ckb === r.amountCkb));
    const after = await ok('GET', '/api/wallet', { wallet: W.femi });
    assert.strictEqual(after.balance.availableCkb, 0);
  });

  await test('Money rules: every invariant holds across all deals made in these tests', async () => {
    const proof = await ok('GET', '/api/proof', {});
    assert.ok(proof.invariants.length >= 7);
    const bad = proof.invariants.filter((r) => !r.ok);
    assert.deepStrictEqual(bad, []);
  });

  await test('Settle and cancel are safe to retry when the node\u2019s answer is lost', async () => {
    const { Engine } = require('../src/engine');
    const fake = (settleOk, statusAfter) => ({
      node: () => ({
        settleInvoice: async () => { if (!settleOk) throw new Error('timeout'); },
        cancelInvoice: async () => { if (!settleOk) throw new Error('timeout'); },
        getInvoice: async () => ({ status: statusAfter }),
      }),
      snapBoth: async () => null,
      log() {},
    });
    // The call reached the node but the reply was lost: the node says Paid, so the lock is Paid.
    const lock = { status: 'Received', paymentHash: '0x1', preimage: '0x2', amountCkb: 1 };
    await Engine.prototype.settleLock.call(fake(false, 'Paid'), {}, lock);
    assert.strictEqual(lock.status, 'Paid');
    // Already settled: a second call does nothing.
    await Engine.prototype.settleLock.call(fake(false, 'Received'), {}, lock);
    // The node really didn't settle: the error surfaces and the lock stays held.
    const lock2 = { status: 'Received', paymentHash: '0x3', preimage: '0x4', amountCkb: 1 };
    await assert.rejects(Engine.prototype.settleLock.call(fake(false, 'Received'), {}, lock2));
    assert.strictEqual(lock2.status, 'Received');
    // A release that failed is remembered, and finishing it later clears the reminder.
    const st = { status: 'delivered', locks: [lock2], amountCkb: 1, index: 0 };
    const eng = fake(false, 'Received');
    await assert.rejects(Engine.prototype.release.call(Object.assign(eng, { settleLock: Engine.prototype.settleLock }), {}, st, 'Buyer released'));
    assert.strictEqual(st.pending.action, 'release');
    assert.strictEqual(st.status, 'delivered');
    const eng2 = fake(true, 'Paid');
    await Engine.prototype.release.call(Object.assign(eng2, { settleLock: Engine.prototype.settleLock }), {}, st, 'Buyer released');
    assert.strictEqual(st.status, 'released');
    assert.strictEqual(st.pending, undefined);
  });

  await test('Agreement: terms have a fingerprint; paying against changed terms is refused', async () => {
    const c = await dress({ description: 'Blue ankara, size 12' });
    const audit = await ok('GET', `/api/orders/${c.order.id}/audit`, { key: c.buyerKey });
    assert.ok(/^0x[0-9a-f]{64}$/.test(audit.agreement.hash));
    assert.strictEqual(audit.agreement.matches, true);
    assert.strictEqual(audit.agreement.terms.item.description, 'Blue ankara, size 12');
    assert.ok(audit.agreement.sellerAgreedAt && !audit.agreement.buyerAgreedAt);
    const wrong = await call('POST', `/api/orders/${c.order.id}/deposit/pay`, { key: c.buyerKey, wallet: W.ada, body: { agreementHash: '0x' + 'ab'.repeat(32) } });
    assert.strictEqual(wrong.status, 409);
    await ok('POST', `/api/orders/${c.order.id}/deposit/pay`, { key: c.buyerKey, wallet: W.ada, body: { agreementHash: audit.agreement.hash } });
    const after = await ok('GET', `/api/orders/${c.order.id}/audit`, { key: c.buyerKey });
    assert.ok(after.agreement.buyerAgreedAt);
    assert.ok(after.history.some((h) => h.event === 'agreed' && h.data.agreement === audit.agreement.hash && h.data.explicit === true));
  });

  await test('Audit trail: every step is hash-chained, names its Fiber call, and tampering is detected', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 555' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey });
    const a = await ok('GET', `/api/orders/${c.order.id}/audit`, { key: c.buyerKey });
    assert.strictEqual(a.chain.ok, true);
    const rel = a.history.find((h) => h.event === 'released');
    assert.strictEqual(rel.data.fiber[0].call, 'settle_invoice');
    const crypto = require('crypto');
    const f = rel.data.fiber[0];
    assert.strictEqual('0x' + crypto.createHash('sha256').update(Buffer.from(f.preimage.slice(2), 'hex')).digest('hex'), f.paymentHash);
    assert.ok(a.history.some((h) => h.event === 'shipped' && h.data.kind === 'submitted'));
    // Change one word in the stored history: the chain check catches it.
    const { verifyChain } = require('../src/engine');
    const h = JSON.parse(JSON.stringify(a.history));
    h[1].note += ' (edited)';
    const v = verifyChain(h);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.brokenAt, 1);
  });

  await test('Channel evidence: the buyer\u2019s money is in flight while locked, then lands with the seller', async () => {
    const c = await dressLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 9' } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey });
    const proof = await ok('GET', '/api/proof', {});
    const l = proof.recent.find((x) => x.deal === c.order.id.slice(0, 6) && x.kind === 'hold');
    const ch = l.channels;
    assert.ok(ch && ch.beforePay && ch.held && ch.after);
    // Other tests' locks are still in flight on the same mock nodes, so compare changes, not totals.
    assert.strictEqual(ch.held.buyer.offeredHeldCkb - ch.beforePay.buyer.offeredHeldCkb, 200);
    assert.strictEqual(ch.beforePay.buyer.spendableCkb - ch.held.buyer.spendableCkb, 200);
    assert.strictEqual(ch.held.seller.receivedHeldCkb - ch.beforePay.seller.receivedHeldCkb, 200);
    assert.strictEqual(ch.held.seller.spendableCkb, ch.beforePay.seller.spendableCkb);
    assert.strictEqual(ch.after.seller.spendableCkb - ch.held.seller.spendableCkb, 200);
    assert.strictEqual(ch.held.seller.receivedHeldCkb - ch.after.seller.receivedHeldCkb, 200);
  });

  // ---------------- split custody: the buyer's device makes the lock secret ----------------
  const SH = require('../public/shamir.js');
  const cr = require('crypto');
  const buyerSecret = () => {
    const P = cr.randomBytes(32);
    const preimage = SH.toHex(P);
    const paymentHash = '0x' + cr.createHash('sha256').update(P).digest('hex');
    const [s1, s2, s3] = SH.split(P, (n) => cr.randomBytes(n));
    return { preimage, paymentHash, s1, s2, s3 };
  };
  const splitLocked = async () => {
    const c = await dress();
    await ok('POST', `/api/orders/${c.order.id}/deposit/pay`, { key: c.buyerKey, wallet: W.ada });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/request`, { key: c.sellerKey });
    const sec = buyerSecret();
    const custody = { locks: [{ label: 'main', paymentHash: sec.paymentHash, payduoShare: sec.s2, sellerShares: [{ device: 'dev-test-1', epk: 'x', iv: 'y', ct: 'opaque-to-payduo' }] }] };
    const o = await ok('POST', `/api/orders/${c.order.id}/stages/0/pay`, { key: c.buyerKey, wallet: W.ada, body: { custody } });
    return { c, sec, o };
  };

  await test('Split custody: the lock uses the buyer\u2019s hash; PayDuo keeps one share and never shows it', async () => {
    const { c, sec, o } = await splitLocked();
    assert.strictEqual(o.stages[0].status, 'locked');
    const l = o.stages[0].locks[0];
    assert.strictEqual(l.paymentHash, sec.paymentHash);
    assert.strictEqual(l.custody, 'split');
    assert.ok(!l.preimage && !(l.shares && l.shares.payduo));
    const raw = engine.store.getOrder(c.order.id).stages[0].locks[0];
    assert.strictEqual(raw.preimage, null); // the server does not know the secret
  });

  await test('Split custody: PayDuo alone cannot release; a wrong seller share is caught before shipping', async () => {
    const { c, sec } = await splitLocked();
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 1', sellerShares: { main: sec.s1 } } })).status, 409);
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 1' } });
    assert.strictEqual((await call('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey })).status, 409);
  });

  await test('Split custody: the buyer releases with their own secret', async () => {
    const before = await balances();
    const { c, sec } = await splitLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 2' } });
    const o = await ok('POST', `/api/orders/${c.order.id}/stages/0/approve`, { key: c.buyerKey, body: { preimages: { main: sec.preimage } } });
    assert.strictEqual(o.stages[0].status, 'released');
    assert.strictEqual((await balances()).seller_ckb - before.seller_ckb, 400);
  });

  await test('Split custody: seller share + PayDuo share release after a quiet check window', async () => {
    const { c, sec } = await splitLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 3', sellerShares: { main: sec.s3 } } });
    await ok('POST', `/api/orders/${c.order.id}/stages/0/delivered`, { key: c.sellerKey, body: { proof: 'Signed' } });
    await sleep(2300);
    await engine.tick();
    const o = await get(c);
    assert.strictEqual(o.stages[0].status, 'released');
    assert.strictEqual(o.stages[0].locks[0].preimage, sec.preimage);
  });

  await test('Split custody: if nobody can open the lock in time, it refunds the buyer', async () => {
    const { c } = await splitLocked();
    await ok('POST', `/api/orders/${c.order.id}/stages/0/ship`, { key: c.sellerKey, body: { proof: 'GIG 4' } });
    const raw = engine.store.getOrder(c.order.id);
    raw.stages[0].actBy = Date.now() - 1;
    engine.store.putOrder(raw);
    await engine.tick();
    assert.strictEqual((await get(c)).stages[0].status, 'refunded');
  });

  A.server.close();
  hook.close();
  servers.forEach((s) => s.close());
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
