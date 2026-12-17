// Records the demo-video footage from the live PayDuo app: Tolu (seller) and Ada (buyer) on two phones.
//   npm i playwright      (uses your installed Chrome or Edge)
//   node record-demo.js [site] [api] [outDir]
// Records each phone with Chrome's own screencast (no extra downloads) into tolu.frames / ada.frames,
// plus events.json (when each step happened), for editing into the demo video.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const SITE = (process.argv[2] || 'https://payduo.vercel.app').replace(/\/$/, '');
const API = (process.argv[3] || 'https://payduo-app.southafricanorth.cloudapp.azure.com').replace(/\/$/, '');
const OUT = path.resolve(process.argv[4] || 'recording');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = [];
let t0 = 0;
const mark = (who, what) => { const t = (Date.now() - t0) / 1000; events.push({ t, who, what }); console.log(t.toFixed(1).padStart(6), who.padEnd(5), what); };

(async () => {
  const demos = await fetch(API + '/api/demo-accounts').then((r) => r.json());
  const tolu = demos.find((d) => /tolu/i.test(d.username + d.name));
  const ada = demos.find((d) => /ada/i.test(d.username + d.name));
  if (!tolu || !ada) throw new Error('Demo accounts not found.');

  let browser;
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch(channel ? { channel } : {}); break; } catch { /* next */ }
  }
  if (!browser) throw new Error('No browser found. Install Google Chrome.');

  const phone = (dir) => ({
    viewport: { width: 430, height: 932 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true,
  });
  // Frames go into one file per phone: [8-byte time in ms][4-byte length][jpeg] ...
  const casts = [];
  const record = async (page, name) => {
    const out = fs.openSync(path.join(OUT, name + '.frames'), 'w');
    const cdp = await page.context().newCDPSession(page);
    let n = 0; let open = true;
    cdp.on('Page.screencastFrame', (f) => {
      if (!open) return;
      const jpg = Buffer.from(f.data, 'base64');
      const head = Buffer.alloc(12);
      head.writeDoubleLE(Date.now() - t0, 0);
      head.writeUInt32LE(jpg.length, 8);
      fs.writeSync(out, head); fs.writeSync(out, jpg); n++;
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 430, maxHeight: 932, everyNthFrame: 1 });
    casts.push(async () => { open = false; await cdp.send('Page.stopScreencast').catch(() => {}); fs.closeSync(out); console.log(name, n, 'frames'); });
  };
  const T = await (await browser.newContext(phone('tolu'))).newPage();
  const A = await (await browser.newContext(phone('ada'))).newPage();
  t0 = Date.now();
  await record(T, 'tolu');
  await record(A, 'ada');
  for (const p of [T, A]) p.on('dialog', (d) => d.accept().catch(() => {}));

  const pin = async (page, code) => {
    await page.waitForSelector('.keypad [data-k="1"]', { timeout: 20000 });
    await sleep(500);
    for (const k of String(code)) { await page.click(`.keypad [data-k="${k}"]`); await sleep(260); }
  };
  const tap = async (page, sel, opts = {}) => {
    const el = page.locator(sel).first();
    await el.waitFor({ state: 'visible', timeout: opts.timeout || 30000 });
    await el.scrollIntoViewIfNeeded();
    await sleep(opts.before ?? 600);
    await el.click();
  };
  const waitText = async (page, text, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if ((await page.textContent('body').catch(() => '')).includes(text)) return true;
      await sleep(1000);
    }
    await page.reload({ waitUntil: 'networkidle' }).catch(() => {});
    return (await page.textContent('body').catch(() => '')).includes(text);
  };

  // 1. Both open PayDuo and tap the one-tap demo login.
  await Promise.all([T.goto(SITE + '/', { waitUntil: 'networkidle' }), A.goto(SITE + '/', { waitUntil: 'networkidle' })]);
  mark('both', 'landing');
  await sleep(2500);
  for (const [p, a, who] of [[T, tolu, 'tolu'], [A, ada, 'ada']]) {
    await p.locator('#try').scrollIntoViewIfNeeded();
    await tap(p, `[data-demo="${a.username}"]`, { before: 900 });
    mark(who, 'logged in');
  }
  await Promise.all([T.waitForSelector('.wallet, .balance, .bal', { timeout: 30000 }).catch(() => {}), A.waitForSelector('.wallet, .balance, .bal', { timeout: 30000 }).catch(() => {})]);
  await sleep(2500);
  mark('both', 'wallets');

  // 2. Tolu creates the sample deal.
  await T.goto(SITE + '/new?sample=1', { waitUntil: 'networkidle' });
  mark('tolu', 'new deal');
  await sleep(2500);
  await T.mouse.wheel(0, 600); await sleep(1200); await T.mouse.wheel(0, -600); await sleep(800);
  await tap(T, 'form [type=submit]');
  await T.waitForSelector('.qr img', { timeout: 60000 });
  mark('tolu', 'link ready');
  await sleep(3500);
  const qrSrc = await T.getAttribute('.qr img', 'src');
  const buyerLink = new URL(new URL(qrSrc, SITE).searchParams.get('text'), SITE).href;
  const id = new URL(buyerLink).pathname.split('/').pop();
  await T.locator('a', { hasText: 'View deal' }).first().click().catch(() => {});
  await sleep(2500);
  mark('tolu', 'deal page');

  // 3. Ada opens the link, reads the terms, agrees and pays the deposit.
  await A.goto(buyerLink, { waitUntil: 'networkidle' });
  mark('ada', 'opened deal');
  await sleep(2000);
  for (let k = 0; k < 3; k++) { await A.mouse.wheel(0, 350); await sleep(1100); }
  await tap(A, '#agreeTick');
  mark('ada', 'agreed');
  await tap(A, '[data-act="pay"]');
  await pin(A, ada.pin);
  mark('ada', 'paid deposit');
  await sleep(6000);

  // 4. Tolu got the deposit, makes the dress, then asks for the balance.
  await T.reload({ waitUntil: 'networkidle' });
  await T.locator('.steps').scrollIntoViewIfNeeded().catch(() => {});
  mark('tolu', 'deposit received');
  await sleep(2500);
  await tap(T, '[data-act="request"]', { timeout: 60000 });
  mark('tolu', 'asked for balance');
  await sleep(3000);

  // Ada pays the balance into the Fiber lock.
  await A.reload({ waitUntil: 'networkidle' });
  await A.locator('.steps').scrollIntoViewIfNeeded().catch(() => {});
  await tap(A, '[data-act="pay"]', { timeout: 60000 });
  await pin(A, ada.pin);
  mark('ada', 'paid balance');
  await waitText(A, 'Waiting for the seller to ship', 90000);
  mark('ada', 'locked');
  await sleep(2500);

  // 5. Tolu sees the money locked and ships.
  await T.reload({ waitUntil: 'networkidle' });
  await waitText(T, 'Money locked', 60000);
  mark('tolu', 'sees locked');
  await T.locator('.steps').scrollIntoViewIfNeeded();
  await sleep(2500);
  await tap(T, '[data-open^="ship"]');
  await T.fill('form[data-form="ship"] input[name="proof"]', 'GIG 48213');
  await sleep(700);
  await tap(T, 'form[data-form="ship"] [type=submit]');
  if (await T.locator('.keypad').count()) await pin(T, tolu.pin);
  mark('tolu', 'shipped');
  await sleep(4000);

  // 6. Ada gets it and releases the payment.
  await A.reload({ waitUntil: 'networkidle' });
  await waitText(A, 'On its way', 60000);
  await A.locator('.steps').scrollIntoViewIfNeeded();
  mark('ada', 'sees shipped');
  await sleep(2500);
  await tap(A, '[data-act="approve"]');
  await pin(A, ada.pin);
  mark('ada', 'released');
  await waitText(A, 'Released', 90000);
  mark('ada', 'release done');
  await sleep(3000);

  // 7. Tolu's wallet: paid.
  await T.goto(SITE + '/', { waitUntil: 'networkidle' });
  mark('tolu', 'wallet paid');
  await sleep(4000);

  // 8. Ada opens the deal record and the live proof.
  await A.goto(buyerLink, { waitUntil: 'networkidle' });
  const rec = A.locator('summary', { hasText: 'Deal record' }).first();
  if (await rec.count()) { await rec.scrollIntoViewIfNeeded(); await sleep(800); await rec.click(); mark('ada', 'deal record'); await sleep(4500); }
  await A.goto(`${SITE}/proof?deal=${id}`, { waitUntil: 'networkidle' });
  mark('ada', 'proof');
  await sleep(2500);
  for (let k = 0; k < 6; k++) { await A.mouse.wheel(0, 420); await sleep(1300); }
  mark('ada', 'end');
  await sleep(1500);

  for (const stop of casts) await stop();
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'events.json'), JSON.stringify({ id, events }, null, 2));
  console.log(`Done. Recording saved in ${OUT}`);
})().catch((e) => { console.error('Stopped:', e.message); process.exit(1); });
