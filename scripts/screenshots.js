// Takes the README screenshots from the live PayDuo site.
//   npm i playwright   (uses your installed Chrome or Edge)
//   node screenshots.js [site] [api] [outDir]
// It logs in with the public demo accounts and creates one unpaid sample deal (Tolu selling to anyone).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const SITE = (process.argv[2] || 'https://payduo.vercel.app').replace(/\/$/, '');
const API = (process.argv[3] || 'https://payduo-app.southafricanorth.cloudapp.azure.com').replace(/\/$/, '');
const OUT = path.resolve(process.argv[4] || 'screenshots');
fs.mkdirSync(OUT, { recursive: true });

async function call(method, p, body, headers = {}) {
  const r = await fetch(API + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${p}: ${(d && d.error) || r.status}`);
  return d;
}

(async () => {
  const demos = await call('GET', '/api/demo-accounts');
  const pick = (re) => demos.find((d) => re.test(d.username + d.name));
  const tolu = pick(/tolu/i);
  const ada = pick(/ada/i);
  if (!tolu || !ada) throw new Error('Demo accounts for Tolu and Ada were not found.');
  const login = async (a) => call('POST', '/api/login', { username: a.username, password: a.password });
  const T = await login(tolu);
  const A = await login(ada);

  // A fresh deal for the buyer's view: 40% deposit, the rest locked until delivery.
  const made = await call('POST', '/api/orders', {
    type: 'deposit_balance', kind: 'goods', depositPercent: 40, payNow: true, holdbackPercent: 0, priceCkb: 120,
    title: 'Owanbe dress (sample deal)',
    description: 'Made-to-measure aso-oke owanbe dress, gold and wine, size 12. Ready in 10 days, sent by GIG Logistics.',
  }, { 'x-payduo-wallet': T.walletKey });
  const full = await call('GET', `/api/orders/${made.order.id}`, undefined, { 'x-payduo-key': made.sellerKey });
  const buyerKey = full.buyerKey;
  const sellerKey = made.sellerKey;

  // Use the Chrome or Edge already on this computer, so nothing big has to download.
  let browser;
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch(channel ? { channel } : {}); console.log('Using', channel || 'Playwright Chromium'); break; } catch { /* try the next one */ }
  }
  if (!browser) throw new Error('No browser found. Install Google Chrome, or run: npx playwright install chromium');
  const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 };
  const mobile = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

  async function shot(name, url, { as = null, device = desktop, fullPage = false } = {}) {
    const ctx = await browser.newContext({ ...device, reducedMotion: 'no-preference' });
    if (as) {
      await ctx.addInitScript(([k, me]) => {
        localStorage.setItem('payduo.walletKey', k);
        localStorage.setItem('payduo.me', me);
      }, [as.walletKey, JSON.stringify(as.wallet)]);
    }
    const page = await ctx.newPage();
    await page.goto(SITE + url, { waitUntil: 'networkidle', timeout: 60000 });
    if (fullPage) { // load lazy photos and run reveal animations
      const h = await page.evaluate(() => document.body.scrollHeight);
      for (let y = 0; y < h; y += 500) { await page.evaluate((v) => window.scrollTo(0, v), y); await page.waitForTimeout(120); }
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    await page.waitForTimeout(2500);
    const file = path.join(OUT, name + '.png');
    await page.screenshot({ path: file, fullPage });
    console.log('saved', file);
    await ctx.close();
  }

  await shot('01-landing', '/');
  await shot('02-landing-full', '/', { fullPage: true });
  await shot('03-landing-mobile', '/', { device: mobile });
  await shot('04-wallet', '/', { as: T });
  await shot('05-new-deal', '/new?sample=1', { as: T });
  await shot('06-deal-buyer', `/o/${made.order.id}?key=${encodeURIComponent(buyerKey)}`, { as: A, fullPage: true });
  await shot('07-deal-seller', `/o/${made.order.id}?key=${encodeURIComponent(sellerKey)}`, { as: T, fullPage: true });
  await shot('08-deals', '/deals', { as: T });
  await shot('09-seller-profile', `/u/${encodeURIComponent(tolu.username.replace(/^@/, ''))}`, { fullPage: true });
  await shot('10-proof', '/proof', { fullPage: true });
  await shot('11-own-wallet', '/own', { as: A });
  await shot('12-wallet-mobile', '/', { as: A, device: mobile });
  await shot('13-deal-mobile', `/o/${made.order.id}?key=${encodeURIComponent(buyerKey)}`, { as: A, device: mobile });
  await browser.close();
  console.log(`Done. ${fs.readdirSync(OUT).length} screenshots in ${OUT}`);
})().catch((e) => { console.error(e.message); process.exit(1); });
