// Walks real orders through a running PayDuo server so you can check everything
// works (with the pretend nodes or with real Fiber nodes) before the new screens exist.
//
//   npm run demo-flow                 -> deposit + balance order, happy path
//   npm run demo-flow -- escrow       -> full escrow with a 20% holdback, dispute ending in a split
//   npm run demo-flow -- milestones   -> 3-stage freelance job
//   npm run demo-flow -- wallet       -> send, receive, bank withdrawal and bank top-up
//
// PayDuo must already be running (npm start). The dispute demo needs a reviewer account (scripts/add-reviewer.js).

const { loadConfig } = require('../server');

const config = loadConfig();
const BASE = process.env.PAYDUO_URL || `http://localhost:${config.port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wallet logins (filled in by login()). Seller = first wallet in config, buyer = second.
const WK = {};
const PIN = {}; // each wallet's transaction PIN, sent with every call that moves money

async function call(method, url, key, body, wallet) {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-payduo-pin': wallet === WK.seller ? PIN.seller : PIN.buyer, ...(key ? { 'x-payduo-key': key } : {}), ...(wallet ? { 'x-payduo-wallet': wallet } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json();
  if (r.status >= 400) throw new Error(`${method} ${url}: ${json.error}`);
  return json;
}

// Real Fiber payments take a few seconds; wait until PayDuo sees the change.
async function waitFor(id, key, check, what) {
  for (let i = 0; i < 60; i++) {
    const o = await call('GET', `/api/orders/${id}`, key);
    if (check(o)) return o;
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

const say = (t) => console.log(`\n> ${t}`);

async function lockStage(c, i) {
  const id = c.order.id;
  await call('POST', `/api/orders/${id}/stages/${i}/request`, c.sellerKey);
  say(`Seller requested payment for stage ${i + 1}. Buyer pays (the money is locked, not sent)...`);
  await call('POST', `/api/orders/${id}/stages/${i}/pay`, c.buyerKey, null, WK.buyer);
  const o = await waitFor(id, c.buyerKey, (o) => o.stages[i].status === 'locked', `stage ${i + 1} locked`);
  console.log(`  Locked ${o.stages[i].amountCkb} CKB. Payment hash(es): ${o.stages[i].locks.map((l) => l.paymentHash).join(', ')}`);
}

async function main() {
  const mode = process.argv[2] || 'deposit';
  const health = await call('GET', '/api/health');
  if (!health.ok) throw new Error('A wallet node is not answering. Run: npm run check-nodes');
  const [sw, bw] = config.wallets;
  PIN.seller = sw.pin;
  PIN.buyer = bw.pin;
  WK.seller = (await call('POST', '/api/login', null, { username: sw.id, password: sw.password })).walletKey;
  WK.buyer = (await call('POST', '/api/login', null, { username: bw.id, password: bw.password })).walletKey;
  const create = (body) => call('POST', '/api/orders', null, { buyerHandle: bw.handle, ...body }, WK.seller);
  const show = async (who) => {
    const { wallet, balance } = await call('GET', '/api/wallet', null, null, WK[who]);
    console.log(`  ${wallet.handle}: ${balance.availableCkb} CKB available, ${balance.lockedInDealsCkb} locked in orders, ${balance.incomingHeldCkb} locked for them as seller`);
  };
  console.log('Starting balances:');
  await show('seller');
  await show('buyer');

  if (mode === 'deposit') {
    const c = await create({
      type: 'deposit_balance', title: 'Custom emerald dress', priceCkb: 20, depositPercent: 50,
    });
    const id = c.order.id;
    say(`Order ${id} created. Buyer pays the 50% deposit...`);
    await call('POST', `/api/orders/${id}/deposit/pay`, c.buyerKey, null, WK.buyer);
    await waitFor(id, c.buyerKey, (o) => o.status === 'active', 'deposit paid');
    console.log('  Deposit reached the seller. It is final.');
    await lockStage(c, 0);
    say('Seller ships with a tracking number, buyer taps "I got it"...');
    await call('POST', `/api/orders/${id}/stages/0/ship`, c.sellerKey, { proof: 'GIG Logistics #12345' });
    const o = await call('POST', `/api/orders/${id}/stages/0/approve`, c.buyerKey);
    console.log(`  Stage is now: ${o.stages[0].status}. Receipt secret: ${o.stages[0].locks[0].preimage}`);
  }

  if (mode === 'escrow') {
    const c = await create({
      type: 'escrow', title: 'Sneakers', priceCkb: 20, holdbackPercent: 20,
    });
    const id = c.order.id;
    await lockStage(c, 0);
    say('Seller ships. Buyer reports a problem with evidence...');
    await call('POST', `/api/orders/${id}/stages/0/ship`, c.sellerKey, { proof: 'DHL 998' });
    await call('POST', `/api/orders/${id}/stages/0/problem`, c.buyerKey, { reason: 'Left shoe scuffed', evidence: ['photo-of-scuff.jpg'] });
    await call('POST', `/api/orders/${id}/stages/0/respond`, c.sellerKey, { response: 'Happy to give 20% back', evidence: [] });
    say('Reviewer decides on a split...');
    // Reviewer login: set REVIEWER_USER, REVIEWER_PASSWORD and REVIEWER_PIN (made with scripts/add-reviewer.js).
    if (!process.env.REVIEWER_USER) { console.log('  Skipped: set REVIEWER_USER, REVIEWER_PASSWORD and REVIEWER_PIN to run the decision.'); return; }
    const rk = (await call('POST', '/api/reviewer/login', null, { username: process.env.REVIEWER_USER, password: process.env.REVIEWER_PASSWORD })).reviewerKey;
    PIN.buyer = process.env.REVIEWER_PIN;
    const o = await call('POST', `/api/orders/${id}/stages/0/resolve`, rk, { outcome: 'split', note: 'Minor damage' });
    console.log(`  Stage is now: ${o.stages[0].status}. ${o.stages[0].locks[0].amountCkb} CKB to the seller, ${o.stages[0].locks[1].amountCkb} CKB back to the buyer.`);
  }

  if (mode === 'milestones') {
    const c = await create({
      type: 'milestones', title: 'Website for a UK client',
      stages: [{ title: 'Design', amountCkb: 10 }, { title: 'Build', amountCkb: 15 }, { title: 'Launch', amountCkb: 5 }],
    });
    const id = c.order.id;
    for (let i = 0; i < 3; i++) {
      await lockStage(c, i);
      await call('POST', `/api/orders/${id}/stages/${i}/submit`, c.sellerKey, { proof: `Link to stage ${i + 1} work` });
      await call('POST', `/api/orders/${id}/stages/${i}/approve`, c.buyerKey);
      console.log(`  Stage ${i + 1} approved and paid.`);
    }
  }

  if (mode === 'wallet') {
    say(`${sw.handle} sends 5 CKB to ${bw.handle}...`);
    const s1 = await call('POST', '/api/wallet/send', null, { to: bw.handle, amountCkb: 5, note: 'Thanks!' }, WK.seller);
    console.log(`  ${s1.status}, fee ${s1.feeCkb} CKB`);
    say(`${bw.handle} makes a payment request for 3 CKB and ${sw.handle} pays it...`);
    const r = await call('POST', '/api/wallet/receive', null, { amountCkb: 3, note: 'Gele' }, WK.buyer);
    console.log(`  Payment request: ${r.invoiceAddress.slice(0, 40)}...`);
    await call('POST', '/api/wallet/send', null, { to: r.invoiceAddress }, WK.seller);
    const bank = await call('GET', '/api/bank');
    if (bank.enabled) {
      say(`${sw.handle} withdraws 4 CKB to a bank account (the naira part is simulated)...`);
      const w = await call('POST', '/api/wallet/withdraw/bank', null, { amountCkb: 4, bankCode: bank.banks[0].code, accountNumber: '0123456789', accountName: 'Tolu Adebayo' }, WK.seller);
      console.log(`  ${w.amountCkb} CKB sent to ${bank.partnerName} over Fiber; ₦${w.amountNgn} to ${w.bank} (simulated). Ref ${w.ref}`);
      say(`${bw.handle} adds ₦100 by bank transfer (simulated); the partner pays CKB into her wallet over Fiber...`);
      const t = await call('POST', '/api/wallet/topup', null, { amountNgn: 100 }, WK.buyer);
      console.log(`  Pay into ${t.payInto.bank} ${t.payInto.accountNumber}, reference ${t.ref}`);
      const d = await call('POST', `/api/wallet/topup/${t.ref}/confirm`, null, null, WK.buyer);
      console.log(`  Credited ${d.amountCkb} CKB`);
    }
  }

  say('Done. Balances now:');
  await show('seller');
  await show('buyer');
  if (mode !== 'wallet') {
    say('Seller reputation:');
    console.log(JSON.stringify((await call('GET', `/api/reputation/${encodeURIComponent(sw.handle)}`)).asSeller, null, 2));
  }
}

main().catch((err) => {
  console.error('\nFAILED:', err.message);
  process.exit(1);
});
