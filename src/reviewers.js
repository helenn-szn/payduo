// Reviewer accounts: each reviewer logs in with their own username, password and PIN,
// instead of one shared reviewer key. Accounts live in data/reviewers.json (hashes only)
// and are made on the server with:  node scripts/add-reviewer.js <username> "<Full name>"
const fs = require('fs');
const crypto = require('crypto');

const hash = (secret, salt) => crypto.scryptSync(String(secret), salt, 32).toString('hex');
const same = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const SESSION_MS = 12 * 60 * 60 * 1000; // a reviewer login lasts 12 hours
const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;

class Reviewers {
  // demo: an optional public reviewer for hackathon judges ({ username, password, pin, name }).
  // It can only see and decide disputes between demo accounts (the server enforces that).
  constructor(file, store, demo) {
    this.file = file;
    this.store = store;
    this.tries = {};
    this.demo = demo && demo.username ? { ...demo, username: String(demo.username).toLowerCase() } : null;
  }

  all() {
    let list = {};
    try { list = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* none yet */ } // read fresh: the script may add one
    if (this.demo) list[this.demo.username] = { name: this.demo.name || 'Demo reviewer', demo: true };
    return list;
  }

  isDemo(username) { return Boolean(this.demo && username === this.demo.username); }

  add(username, name) {
    const list = this.all();
    const u = String(username).toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(u)) throw new Error('Usernames use 3 to 20 letters, numbers or _.');
    const password = crypto.randomBytes(12).toString('base64url');
    let pin;
    do pin = String(crypto.randomInt(10000)).padStart(4, '0'); while (/^(\d)\1{3}$/.test(pin) || ['1234', '4321'].includes(pin));
    const salt = crypto.randomBytes(8).toString('hex');
    list[u] = { name: name || u, salt, passwordHash: hash(password, salt), pinHash: hash(pin, salt + 'pin'), createdAt: Date.now() };
    fs.writeFileSync(this.file, JSON.stringify(list, null, 2), { mode: 0o600 });
    return { username: u, password, pin };
  }

  lock(id) {
    const t = (this.tries[id] ||= { n: 0, until: 0 });
    if (t.until > Date.now()) throw Object.assign(new Error('Too many wrong tries. Try again in 15 minutes.'), { status: 429 });
    return t;
  }
  fail(t) {
    t.n += 1;
    if (t.n >= MAX_TRIES) { t.n = 0; t.until = Date.now() + LOCK_MS; }
  }

  login(username, password) {
    const u = String(username || '').toLowerCase().replace(/^@/, '');
    const t = this.lock('login:' + u);
    const r = this.all()[u];
    const ok = r && (r.demo ? same(password, this.demo.password) : same(hash(password, r.salt), r.passwordHash));
    if (!ok) {
      this.fail(t);
      throw Object.assign(new Error('Wrong reviewer username or password.'), { status: 401 });
    }
    t.n = 0;
    const token = 'rv_' + crypto.randomBytes(24).toString('hex');
    this.store.data.sessions[token] = { reviewer: u, exp: Date.now() + SESSION_MS };
    this.store.save();
    return { reviewerKey: token, reviewer: { username: u, name: r.name } };
  }

  // The reviewer behind a session token, or null.
  fromKey(key) {
    const s = key && String(key).startsWith('rv_') && this.store.data.sessions[key];
    if (!s || !s.reviewer || s.exp < Date.now()) return null;
    return this.all()[s.reviewer] ? s.reviewer : null;
  }

  logout(key) {
    if (key && String(key).startsWith('rv_')) { delete this.store.data.sessions[key]; this.store.save(); }
    return { ok: true };
  }

  checkPin(username, pin) {
    const t = this.lock('pin:' + username);
    const r = this.all()[username];
    const ok = r && (r.demo ? same(pin, this.demo.pin) : same(hash(pin, r.salt + 'pin'), r.pinHash));
    if (!ok) {
      this.fail(t);
      throw Object.assign(new Error('Wrong PIN.'), { status: 403 });
    }
    t.n = 0;
  }
}

module.exports = { Reviewers };
