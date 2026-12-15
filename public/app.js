// PayDuo app: wallet, safe deals, disputes. Talks to the PayDuo API (see API.md).
(() => {
  'use strict';

  // ---------- Small helpers ----------

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const store = {
    get(k) { try { return localStorage.getItem('payduo.' + k); } catch { return null; } },
    set(k, v) { try { v == null ? localStorage.removeItem('payduo.' + k) : localStorage.setItem('payduo.' + k, v); } catch { /* private mode */ } },
  };

  const state = {
    walletKey: store.get('walletKey'),
    me: JSON.parse(store.get('me') || 'null'),
    bank: null, // bank info (rate, banks)
    timers: [],
  };

  const fmt = (n, dp = 2) =>
    Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: n % 1 ? Math.min(dp, 2) : 0, maximumFractionDigits: dp });
  // Dollar value of CKB at the rate set in config.json (usdPerCkb).
  const usd = (ckb) => {
    const r = state.bank && state.bank.usdPerCkb;
    if (!r) return '';
    const v = Number(ckb || 0) * r;
    if (v === 0) return '$0.00';
    if (v < 0.01) return '<$0.01';
    return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const naira = (ckb) => (state.bank && state.bank.ngnPerCkb ? '₦' + Math.round(ckb * state.bank.ngnPerCkb).toLocaleString('en-NG') : '');
  const initials = (name) => String(name || '?').replace(/^@/, '').split(/[\s']+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

  function ago(t) {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return new Date(t).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });
  }
  function left(t) {
    let s = Math.max(0, Math.round((t - Date.now()) / 1000));
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }

  function toast(msg, bad = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => (t.className = ''), bad ? 5000 : 2600);
  }

  // Where the PayDuo backend lives (see config.js). Empty = this same site.
  const API = (window.PAYDUO_API || '').replace(/\/$/, '');
  const abs = (u) => (u && /^\/(api|uploads)\//.test(u) ? API + u : u);

  async function api(method, path, body, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (state.walletKey && opts.wallet !== false) headers['x-payduo-wallet'] = state.walletKey;
    if (opts.key) headers['x-payduo-key'] = opts.key;
    const r = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null;
    try { data = await r.json(); } catch { /* empty */ }
    if (r.status === 401 && opts.wallet !== false && state.walletKey && !opts.quiet401) {
      logout(false);
      throw new Error('Please log in again.');
    }
    if (!r.ok) throw new Error((data && data.error) || `Something went wrong (${r.status}).`);
    return data;
  }

  // Wrap a button click: show a spinner, report errors.
  async function busy(btn, fn) {
    if (btn.disabled) return;
    const html = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin" aria-hidden="true"></span> Working';
    try {
      return await fn();
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.innerHTML = html; }
    }
  }

  async function copy(text, what = 'Copied') {
    try { await navigator.clipboard.writeText(text); toast(what); } catch { prompt('Copy this:', text); }
  }

  const fileToDataUrl = (file) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('Could not read that file.'));
    r.readAsDataURL(file);
  });

  async function uploadFiles(orderId, key, input) {
    const urls = [];
    for (const f of input.files || []) {
      const up = await api('POST', `/api/orders/${orderId}/evidence`, { filename: f.name, dataUrl: await fileToDataUrl(f) }, { key });
      urls.push(up.url);
    }
    return urls;
  }

  const icons = {
    send: '<svg viewBox="0 0 24 24"><path d="M7 17 17 7M9 7h8v8"/></svg>',
    receive: '<svg viewBox="0 0 24 24"><path d="M17 7 7 17M15 17H7V9"/></svg>',
    add: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    out: '<svg viewBox="0 0 24 24"><path d="M4 20h16M12 4v11M7 10l5 5 5-5"/></svg>',
  };

  // ---------- Words for each stage, as each person sees it ----------

  const TYPE_NAMES = { deposit_balance: 'Deposit + locked balance', escrow: 'Full escrow', milestones: 'Milestones' };

  function stageWords(order, st, role) {
    const goods = order.kind === 'goods';
    const W = {
      pending: { buyer: 'Waiting for the seller.', seller: 'Ask for payment when you are ready.' },
      awaiting_payment: { buyer: 'Pay to lock it. The seller only gets it after you receive.', seller: 'Waiting for the buyer to pay.' },
      locked: { buyer: goods ? 'Waiting for the seller to ship.' : 'Waiting for the work.', seller: goods ? 'Money locked. Ship it.' : 'Money locked. Deliver the work.' },
      shipped: { buyer: 'On its way. Release the payment when it arrives.', seller: 'Mark it delivered when it arrives.' },
      delivered: { buyer: 'Check it, then release the payment.', seller: 'Delivered. You are paid when the buyer releases or time runs out.' },
      submitted: { buyer: 'Review the work, then release the payment.', seller: 'Delivered. You are paid when the buyer releases or time runs out.' },
      disputed: { buyer: 'A reviewer is deciding.', seller: 'The buyer reported a problem. Give your side.' },
      released: { buyer: 'Paid to the seller.', seller: 'Paid to you.' },
      refunded: { buyer: 'Returned to you.', seller: 'Returned to the buyer.' },
      split: { buyer: 'Split by the reviewer.', seller: 'Split by the reviewer.' },
      cancelled: { buyer: 'Cancelled.', seller: 'Cancelled.' },
    };
    const R = {
      disputed: 'Compare both sides, then decide.',
      released: 'Paid to the seller. Final.', refunded: 'Returned to the buyer.', split: 'Split: the main part went to the seller, the held-back part back to the buyer.',
    };
    if (role === 'reviewer') return R[st.status] || (W[st.status] && W[st.status].buyer) || st.status;
    return (W[st.status] && W[st.status][role]) || st.status;
  }

  function stageChip(st) {
    const map = {
      pending: ['Not started', ''], awaiting_payment: ['Waiting for payment', 'wait'], locked: ['Locked', 'lock'],
      shipped: ['Shipped', 'lock'], delivered: ['Delivered', 'lock'], submitted: ['Work delivered', 'lock'],
      disputed: ['Problem reported', 'bad'], released: ['Paid', 'go'], refunded: ['Refunded', 'wait'], split: ['Split', 'wait'], cancelled: ['Cancelled', ''],
    };
    const [t, c] = map[st.status] || [st.status, ''];
    return `<span class="chip ${c}">${t}</span>`;
  }

  // What this person needs to do next on an order (null = nothing).
  function nextAction(o, role) {
    if (o.status === 'awaiting_deposit') return role === 'buyer' ? 'Pay the deposit' : null;
    if (o.status !== 'active') return null;
    const st = o.stages.find((s) => !['released', 'refunded', 'split', 'cancelled'].includes(s.status));
    if (!st) return null;
    const goods = o.kind === 'goods';
    const todo = {
      seller: { pending: 'Ask for payment', locked: goods ? 'Ship the item' : 'Deliver the work', shipped: 'Mark as delivered', disputed: st.dispute && !st.dispute.response ? 'Answer the problem' : null },
      buyer: { awaiting_payment: 'Pay and lock', shipped: 'Check and release', delivered: 'Check and release', submitted: 'Review the work' },
    };
    return (todo[role] && todo[role][st.status]) || null;
  }

  function orderSummary(o) {
    if (o.status === 'awaiting_deposit') return ['Waiting for deposit', 'wait'];
    if (o.status === 'completed') return ['Completed', 'go'];
    if (o.status === 'closed') return ['Closed', ''];
    if (o.status === 'cancelled') return ['Cancelled', ''];
    const st = o.stages.find((s) => !['released', 'refunded', 'split', 'cancelled'].includes(s.status));
    if (!st) return ['Active', ''];
    if (st.status === 'disputed') return ['Problem reported', 'bad'];
    if (['locked', 'shipped', 'delivered', 'submitted'].includes(st.status)) return ['Money locked', 'lock'];
    if (st.status === 'awaiting_payment') return ['Waiting for payment', 'wait'];
    return ['In progress', ''];
  }

  // ---------- Router ----------

  const routes = [
    [/^\/$/, () => (state.walletKey ? viewHome() : viewLogin())],
    [/^\/login$/, viewLogin],
    [/^\/signup$/, viewSignup],
    [/^\/send$/, need(viewSend)],
    [/^\/receive$/, need(viewReceive)],
    [/^\/withdraw$/, need(viewWithdraw)],
    [/^\/add$/, need(viewAdd)],
    [/^\/new$/, need(viewNewDeal)],
    [/^\/deals$/, need(viewDeals)],
    [/^\/activity$/, need(viewActivity)],
    [/^\/me$/, need(() => viewProfile(state.me.handle, true))],
    [/^\/u\/([^/]+)$/, (m) => viewProfile(decodeURIComponent(m[1]))],
    [/^\/o\/([^/]+)$/, (m) => viewOrder(m[1])],
    [/^\/review$/, viewReview],
  ];

  function need(fn) {
    return (m) => (state.walletKey ? fn(m) : viewLogin());
  }

  function go(path, replace = false) {
    history[replace ? 'replaceState' : 'pushState']({}, '', path);
    render();
  }

  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-link]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    go(a.getAttribute('href'));
  });
  window.addEventListener('popstate', render);
  // Show the dollar value under any amount box that asks for it.
  document.addEventListener('input', (e) => {
    const inp = e.target;
    if (!inp.name) return;
    const hint = inp.closest('.field') && inp.closest('.field').querySelector(`[data-usd-for="${inp.name}"]`);
    if (hint) hint.textContent = inp.value && usd(1) ? `About ${usd(Number(inp.value))}` : '';
  });

  function clearTimers() {
    state.timers.forEach((t) => clearInterval(t));
    state.timers = [];
  }
  function every(ms, fn) {
    state.timers.push(setInterval(fn, ms));
  }

  async function render() {
    clearTimers();
    const path = location.pathname;
    const loggedIn = Boolean(state.walletKey);
    const chrome = loggedIn && !/^\/(login|signup|review)$/.test(path);
    $('#rail').hidden = !chrome;
    $('#tabbar').hidden = !chrome;
    document.body.classList.toggle('no-chrome', !chrome);
    const nav = path === '/' ? 'home' : path.slice(1).split('/')[0];
    $$('[data-nav]').forEach((a) => (a.getAttribute('data-nav') === nav ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));

    const view = $('#view');
    for (const [re, fn] of routes) {
      const m = path.match(re);
      if (m) {
        try {
          await fn(m);
        } catch (err) {
          view.innerHTML = `<div class="narrow"><a href="/" data-link class="back">Back to wallet</a><div class="empty">${esc(err.message)}</div></div>`;
        }
        view.focus({ preventScroll: true });
        window.scrollTo(0, 0);
        return;
      }
    }
    view.innerHTML = `<div class="narrow"><div class="empty">This page doesn't exist. <a href="/" data-link>Go to your wallet</a></div></div>`;
  }

  function topbar() {
    return `<div class="topbar">
      <a href="/" data-link class="brand" aria-label="PayDuo home"><span class="brand-mark"><svg viewBox="0 0 70 80" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="20" y="20" width="10" height="10" fill="#3E8F45"/><rect x="30" y="20" width="10" height="10" fill="#3E8F45"/><rect x="40" y="20" width="10" height="10" fill="#3E8F45"/><rect x="50" y="20" width="10" height="10" fill="#3E8F45"/><rect x="20" y="30" width="10" height="10" fill="#3E8F45"/><rect x="60" y="30" width="10" height="10" fill="#3E8F45"/><rect x="20" y="40" width="10" height="10" fill="#3E8F45"/><rect x="60" y="40" width="10" height="10" fill="#3E8F45"/><rect x="20" y="50" width="10" height="10" fill="#3E8F45"/><rect x="30" y="50" width="10" height="10" fill="#3E8F45"/><rect x="40" y="50" width="10" height="10" fill="#3E8F45"/><rect x="50" y="50" width="10" height="10" fill="#3E8F45"/><rect x="20" y="60" width="10" height="10" fill="#3E8F45"/><rect x="20" y="70" width="10" height="10" fill="#3E8F45"/><rect x="0" y="0" width="10" height="10" fill="#A6F05A"/><rect x="10" y="0" width="10" height="10" fill="#A6F05A"/><rect x="20" y="0" width="10" height="10" fill="#A6F05A"/><rect x="30" y="0" width="10" height="10" fill="#A6F05A"/><rect x="0" y="10" width="10" height="10" fill="#A6F05A"/><rect x="40" y="10" width="10" height="10" fill="#A6F05A"/><rect x="0" y="20" width="10" height="10" fill="#A6F05A"/><rect x="40" y="20" width="10" height="10" fill="#A6F05A"/><rect x="0" y="30" width="10" height="10" fill="#A6F05A"/><rect x="10" y="30" width="10" height="10" fill="#A6F05A"/><rect x="20" y="30" width="10" height="10" fill="#A6F05A"/><rect x="30" y="30" width="10" height="10" fill="#A6F05A"/><rect x="0" y="40" width="10" height="10" fill="#A6F05A"/><rect x="0" y="50" width="10" height="10" fill="#A6F05A"/></svg></span><span class="brand-word">PAYDUO</span></a>
      <a href="/me" data-link class="who"><span>${esc(state.me.handle)}</span><span class="avatar">${esc(initials(state.me.name))}</span></a>
    </div>`;
  }

  const back = (href = '/', label = 'Back to wallet') => `<a href="${href}" data-link class="back">${label}</a>`;

  async function loadBank() {
    if (!state.bank) {
      try { state.bank = await api('GET', '/api/bank', undefined, { wallet: false }); } catch { state.bank = { enabled: false }; }
    }
    return state.bank;
  }

  function logout(nav = true) {
    state.walletKey = null;
    state.me = null;
    store.set('walletKey', null);
    store.set('me', null);
    if (nav) go('/login');
    else go('/login', true);
  }

  // ---------- Login ----------

  async function viewLogin() {
    const view = $('#view');
    let demos = [];
    try { demos = await api('GET', '/api/demo-accounts', undefined, { wallet: false }); } catch { /* none */ }
    view.innerHTML = `<div class="login">
      <a href="/" data-link class="brand"><span class="brand-mark"><svg viewBox="0 0 70 80" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="20" y="20" width="10" height="10" fill="#3E8F45"/><rect x="30" y="20" width="10" height="10" fill="#3E8F45"/><rect x="40" y="20" width="10" height="10" fill="#3E8F45"/><rect x="50" y="20" width="10" height="10" fill="#3E8F45"/><rect x="20" y="30" width="10" height="10" fill="#3E8F45"/><rect x="60" y="30" width="10" height="10" fill="#3E8F45"/><rect x="20" y="40" width="10" height="10" fill="#3E8F45"/><rect x="60" y="40" width="10" height="10" fill="#3E8F45"/><rect x="20" y="50" width="10" height="10" fill="#3E8F45"/><rect x="30" y="50" width="10" height="10" fill="#3E8F45"/><rect x="40" y="50" width="10" height="10" fill="#3E8F45"/><rect x="50" y="50" width="10" height="10" fill="#3E8F45"/><rect x="20" y="60" width="10" height="10" fill="#3E8F45"/><rect x="20" y="70" width="10" height="10" fill="#3E8F45"/><rect x="0" y="0" width="10" height="10" fill="#A6F05A"/><rect x="10" y="0" width="10" height="10" fill="#A6F05A"/><rect x="20" y="0" width="10" height="10" fill="#A6F05A"/><rect x="30" y="0" width="10" height="10" fill="#A6F05A"/><rect x="0" y="10" width="10" height="10" fill="#A6F05A"/><rect x="40" y="10" width="10" height="10" fill="#A6F05A"/><rect x="0" y="20" width="10" height="10" fill="#A6F05A"/><rect x="40" y="20" width="10" height="10" fill="#A6F05A"/><rect x="0" y="30" width="10" height="10" fill="#A6F05A"/><rect x="10" y="30" width="10" height="10" fill="#A6F05A"/><rect x="20" y="30" width="10" height="10" fill="#A6F05A"/><rect x="30" y="30" width="10" height="10" fill="#A6F05A"/><rect x="0" y="40" width="10" height="10" fill="#A6F05A"/><rect x="0" y="50" width="10" height="10" fill="#A6F05A"/></svg></span><span class="brand-word">PAYDUO</span></a>
      <h1>Protect the buyer.<span>Protect the seller.</span></h1>
      <form class="form" id="login">
        <label class="field"><span>Username</span><input class="input" name="username" autocomplete="username" placeholder="@yourname" required /></label>
        <label class="field"><span>PIN</span><input class="input" name="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="••••" required /></label>
        <button class="btn btn-volt btn-block" type="submit">Log in</button>
      </form>
      <p class="muted">New here? <a href="/signup" data-link class="link-btn">Create an account</a></p>
      ${demos.length ? `<div class="demo"><p class="muted small">Demo accounts for the hackathon</p>
        ${demos.map((d) => `<button type="button" data-u="${esc(d.username)}" data-p="${esc(d.pin)}"><span><b>${esc(d.name)}</b><br><span class="muted small">${esc(d.username)}</span></span><span class="muted small">PIN ${esc(d.pin)}</span></button>`).join('')}
      </div>` : ''}
    </div>`;
    const form = $('#login');
    const doLogin = async (username, pin) => {
      const r = await api('POST', '/api/login', { username, pin }, { wallet: false });
      signIn(r);
    };
    const signIn = (r) => {
      state.walletKey = r.walletKey;
      state.me = r.wallet;
      store.set('walletKey', r.walletKey);
      store.set('me', JSON.stringify(r.wallet));
      const back = store.get('afterLogin');
      store.set('afterLogin', null);
      go(back || '/', true);
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(form.querySelector('button'), () => doLogin(form.username.value, form.pin.value));
    });
    $$('.demo button').forEach((b) => b.addEventListener('click', () => busy(b, () => doLogin(b.dataset.u, b.dataset.p))));
  }

  // ---------- Sign up ----------

  async function viewSignup() {
    const view = $('#view');
    const info = await api('GET', '/api/signup', undefined, { wallet: false }).catch(() => ({ enabled: false }));
    if (!info.enabled) {
      view.innerHTML = `<div class="login">${brandLink()}<h1>Sign-up is closed</h1>
        <p class="muted">Sign-up is closed on this server. You can still log in with a demo account.</p>
        <a class="btn btn-volt btn-block" href="/login" data-link>Log in</a></div>`;
      return;
    }
    view.innerHTML = `<div class="login">${brandLink()}
      <h1>Create your account</h1>
      <div class="needs-list"><p>You'll need</p>
        <ul>
          <li>Your name</li>
          <li>A username people can pay you with</li>
          <li>A Nigerian phone number, for payment alerts</li>
          <li>A 4 to 6 digit PIN</li>
        </ul>
        <p class="muted small">Your NIN or BVN is only needed later, before your first bank withdrawal.</p>
      </div>
      <form class="form" id="f">
        <label class="field"><span>Full name</span><input class="input" name="name" autocomplete="name" required /></label>
        <label class="field"><span>Username</span><input class="input" name="username" autocomplete="username" placeholder="@yourname" required /><small>3 to 20 letters, numbers or _</small></label>
        <label class="field"><span>Phone number</span><input class="input" name="phone" type="tel" autocomplete="tel" placeholder="0803 123 4567" required /></label>
        <div class="two">
          <label class="field"><span>PIN</span><input class="input" name="pin" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" required /></label>
          <label class="field"><span>Confirm PIN</span><input class="input" name="pin2" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" required /></label>
        </div>
        <label class="check"><input type="checkbox" name="agree" required /> <span>I agree to the PayDuo terms</span></label>
        <button class="btn btn-volt btn-block" type="submit">Create account</button>
      </form>
      <p class="muted">Already have an account? <a href="/login" data-link class="link-btn">Log in</a></p></div>`;
    const f = $('#f');
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      if (f.pin.value !== f.pin2.value) { toast("The PINs don't match.", true); return; }
      busy(f.querySelector('[type=submit]'), async () => {
        const r = await api('POST', '/api/signup', { name: f.name.value, username: f.username.value, phone: f.phone.value, pin: f.pin.value, agree: f.agree.checked }, { wallet: false });
        state.walletKey = r.walletKey;
        state.me = r.wallet;
        store.set('walletKey', r.walletKey);
        store.set('me', JSON.stringify(r.wallet));
        toast('Welcome to PayDuo');
        go('/', true);
      });
    });
  }

  function brandLink() {
    return document.querySelector('.rail .brand').outerHTML;
  }

  // ---------- Wallet home ----------

  function balanceBlock(b) {
    return `<section class="balance" aria-label="Your balance">
      <p class="balance-label">Balance</p>
      ${usd(0) ? `<p class="balance-amount"><span class="num">${usd(b.availableCkb)}</span></p>
      <p class="balance-ckb"><span class="num">${fmt(b.availableCkb)}</span> CKB</p>` : `<p class="balance-amount"><span class="num">${fmt(b.availableCkb)}</span><span class="unit">CKB</span></p>`}
      ${b.lockedInDealsCkb > 0 ? `<p class="balance-locked"><i class="key key-locked"></i><span class="num">${fmt(b.lockedInDealsCkb)}</span> CKB locked in deals</p>` : ''}
    </section>`;
  }

  function dealRow(o) {
    const role = o.viewerRole;
    const other = role === 'seller' ? o.buyerName : o.sellerName;
    const todo = nextAction(o, role);
    const [label] = orderSummary(o);
    return `<li><a class="row" href="/o/${o.id}?key=${encodeURIComponent(o.myKey)}" data-link>
      <span class="row-icon">${esc(initials(other))}</span>
      <span><span class="row-title">${esc(o.title)}</span><span class="row-sub ${todo ? 'needs' : ''}">${esc(todo || label)}</span></span>
      <span class="row-amt"><span class="num">${fmt(o.priceCkb)}</span> CKB<span class="row-sub">${usd(o.priceCkb)}</span></span>
    </a></li>`;
  }

  function activityRow(e) {
    const names = {
      receive: 'Received', send: 'Sent', order_deposit: 'Deposit', order_locked: 'Locked in a deal', order_released: 'Deal payment',
      order_refunded: 'Deal refund', order_split: 'Deal split', test_ckb: 'Test CKB added', withdraw_chain: 'Withdrawn', withdraw_bank: 'Withdrawn to bank', topup_bank: 'Added from bank',
    };
    const dir = e.direction;
    const sign = dir === 'in' ? '+' : dir === 'out' ? '−' : '';
    const who = e.orderTitle || e.counterparty || '';
    const pending = e.status === 'waiting' ? 'Waiting' : e.status === 'closing' ? 'Confirming' : e.status === 'expired' ? 'Expired' : '';
    return `<li class="row">
      <span class="row-icon ${dir === 'in' ? 'in' : ''}">${dir === 'in' ? '+' : dir === 'out' ? '−' : '•'}</span>
      <span><span class="row-title">${esc(names[e.type] || e.type)}</span><span class="row-sub">${esc(pending || who)}</span></span>
      <span class="row-amt ${dir === 'in' ? 'in' : ''}">${e.amountCkb != null && dir !== 'none' ? `${sign}<span class="num">${fmt(e.amountCkb)}</span> CKB<span class="row-sub">${usd(e.amountCkb)}</span>` : ''}</span>
    </li>`;
  }

  function setupCard(setup) {
    const first = (state.bank && state.bank.testCkb) || 1000;
    if (setup.status === 'needs_funding') {
      return `<section class="setup">
        <h1>Activate your wallet</h1>
        <p class="muted">Your wallet is ready. Add ${fmt(first)} test CKB${usd(first) ? ` (about ${usd(first)})` : ''} to start using it.</p>
        <button class="btn btn-volt btn-block" id="activate">Add ${fmt(first)} CKB</button>
      </section>`;
    }
    const steps = [
      ['funding', 'Setting up your wallet on the CKB network'],
      ['connecting', `Connecting to the payment network and adding ${fmt(first)} CKB`],
    ];
    const order = ['funding', 'connecting', 'ready'];
    const failed = setup.status === 'failed';
    if (setup.status === 'starting') {
      return `<section class="setup"><h1>Creating your wallet</h1><p class="muted">One moment. <span class="spin" aria-hidden="true"></span></p></section>`;
    }
    const at = failed ? -1 : order.indexOf(setup.status);
    return `<section class="setup">
      <h1>${failed ? 'Setup stopped' : 'Activating your wallet'}</h1>
      <p class="muted">${failed ? esc(setup.error || 'Something went wrong.') : 'This takes a few minutes. You can leave this page open.'}</p>
      <ol class="setup-steps">${steps.map(([k, label], i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}">${label}${i === at ? ' <span class="spin" aria-hidden="true"></span>' : ''}</li>`).join('')}</ol>
      ${failed ? '<button class="btn btn-volt btn-block" id="retry">Try again</button>' : ''}
    </section>`;
  }

  async function viewHome() {
    const view = $('#view');
    await loadBank();
    const draw = async () => {
      const [w, orders, act] = await Promise.all([api('GET', '/api/wallet'), api('GET', '/api/wallet/orders'), api('GET', '/api/wallet/activity')]);
      const needs = orders.filter((o) => nextAction(o, o.viewerRole));
      if (w.setup && w.setup.status !== 'ready') {
        const html = `<div class="narrow">${topbar()}${setupCard(w.setup)}</div>`;
        if (html !== draw.last) { view.innerHTML = html; draw.last = html; }
        const retry = $('#retry');
        if (retry) retry.addEventListener('click', () => busy(retry, async () => { await api('POST', '/api/wallet/setup/retry'); draw.last = null; await draw(); }));
        const act = $('#activate');
        if (act) act.addEventListener('click', () => busy(act, async () => { await api('POST', '/api/wallet/setup/activate'); draw.last = null; await draw(); }));
        return;
      }
      const html = `<div class="narrow">${topbar()}
        ${balanceBlock(w.balance)}
        <div class="actions">
          <a class="action" href="/add" data-link><span class="action-dot">${icons.add}</span>Add</a>
          <a class="action" href="/send" data-link><span class="action-dot">${icons.send}</span>Send</a>
          <a class="action" href="/receive" data-link><span class="action-dot">${icons.receive}</span>Receive</a>
          <a class="action" href="/withdraw" data-link><span class="action-dot">${icons.out}</span>Withdraw</a>
        </div>
        ${needs.length ? `<section class="section"><h2 class="section-title">Needs you</h2><ul class="list">${needs.slice(0, 3).map(dealRow).join('')}</ul></section>` : ''}
        <section class="section"><div class="section-head"><h2 class="section-title">Recent</h2>${act.length > 4 ? '<a href="/activity" data-link>See all</a>' : ''}</div>
          ${act.length ? `<ul class="list">${act.slice(0, 4).map(activityRow).join('')}</ul>` : `<p class="muted">Nothing yet. <a href="/add" data-link class="link-btn">Add money</a> to get started.</p>`}
        </section>
      </div>`;
      if (html !== draw.last) { view.innerHTML = html; draw.last = html; }
    };
    await draw();
    every(4000, () => draw().catch(() => {}));
  }

  // ---------- Send ----------

  async function viewSend() {
    const view = $('#view');
    view.innerHTML = `<div class="narrow">${back()}
      <div class="page-head"><h1>Send</h1></div>
      <form class="form" id="f">
        <label class="field"><span>To</span><input class="input" name="to" placeholder="@username or payment request" autocomplete="off" required /><span class="hint" id="who"></span></label>
        <label class="field" id="amt"><span>Amount</span><span class="amount-wrap"><input class="input input-amount" name="amount" inputmode="decimal" placeholder="0" /><span class="unit">CKB</span></span><span class="hint" data-usd-for="amount"></span></label>
        <input type="hidden" name="note" value="" />
        <button class="btn btn-volt btn-block" type="submit">Send</button>
      </form></div>`;
    const f = $('#f');
    let recipient = null;
    const isInvoice = (v) => /^fib[a-z]?1/i.test(v.trim());
    f.to.addEventListener('input', () => {
      const v = f.to.value.trim();
      $('#amt').hidden = isInvoice(v);
      recipient = null;
      $('#who').textContent = isInvoice(v) ? 'Fiber payment request. The amount is inside it.' : '';
      $('#who').className = 'hint';
    });
    f.to.addEventListener('blur', async () => {
      const v = f.to.value.trim();
      if (!v || isInvoice(v)) return;
      try {
        recipient = await api('GET', '/api/users/' + encodeURIComponent(v));
        $('#who').textContent = `${recipient.name} (${recipient.handle})`;
        $('#who').className = 'hint ok';
      } catch (err) {
        $('#who').textContent = err.message;
        $('#who').className = 'hint bad';
      }
    });
    await loadBank();
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const to = f.to.value.trim();
      const body = { to, note: f.note.value.trim() };
      if (!isInvoice(to)) body.amountCkb = Number(f.amount.value);
      busy(f.querySelector('button'), async () => {
        const r = await api('POST', '/api/wallet/send', body);
        view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">✓</div>
          <p class="big num">${body.amountCkb ? fmt(body.amountCkb) + ' CKB' : 'Paid'}</p>
          <p>${r.to ? `Sent to ${esc(r.to.name)}` : 'Payment request paid'}${r.feeCkb ? `. Network fee ${fmt(r.feeCkb, 8)} CKB` : ''}</p>
          <a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
      });
    });
  }

  // ---------- Receive ----------

  async function viewReceive() {
    const view = $('#view');
    view.innerHTML = `<div class="narrow">${back()}
      <div class="page-head"><h1>Receive</h1><p class="muted">Your username is <b>${esc(state.me.handle)}</b>. Or make a payment request:</p></div>
      <form class="form" id="f">
        <label class="field"><span>Amount</span><span class="amount-wrap"><input class="input input-amount" name="amount" inputmode="decimal" placeholder="0" required /><span class="unit">CKB</span></span><span class="hint" data-usd-for="amount"></span></label>
        <input type="hidden" name="note" value="" />
        <button class="btn btn-volt btn-block" type="submit">Create request</button>
      </form>
      <a class="link-btn center" href="/add" data-link>Add money from a bank instead</a></div>`;
    const f = $('#f');
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(f.querySelector('button'), async () => {
        const r = await api('POST', '/api/wallet/receive', { amountCkb: Number(f.amount.value), note: f.note.value.trim() });
        view.innerHTML = `<div class="narrow">${back()}
          <div class="page-head"><h1 class="num">${fmt(r.amountCkb)} CKB</h1><p class="muted" id="st">Waiting for payment. Scan or share the request below.</p></div>
          <div class="qr"><img src="${API}/api/qr?text=${encodeURIComponent(r.invoiceAddress)}" alt="QR code of the payment request" width="200" height="200"></div>
          <p class="code" style="margin-top:18px">${esc(r.invoiceAddress)}</p>
          <div class="btn-row" style="margin-top:14px">
            <button class="btn btn-ghost" id="cp">Copy request</button>
            <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`Please pay ${r.amountCkb} CKB with this Fiber payment request: ${r.invoiceAddress}`)}">Share on WhatsApp</a>
          </div></div>`;
        $('#cp').addEventListener('click', () => copy(r.invoiceAddress, 'Payment request copied'));
        every(3000, async () => {
          const act = await api('GET', '/api/wallet/activity').catch(() => []);
          const e2 = act.find((x) => x.id === r.activityId);
          if (e2 && e2.status === 'done') {
            clearTimers();
            view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">✓</div><p class="big num">+${fmt(r.amountCkb)} CKB</p><p>Received.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
          }
        });
      });
    });
  }

  // ---------- Withdraw ----------

  async function viewWithdraw() {
    const view = $('#view');
    const [bank, w] = await Promise.all([loadBank(), api('GET', '/api/wallet')]);
    const avail = w.balance.availableCkb;
    view.innerHTML = `<div class="narrow">${back()}
      <div class="page-head"><h1>Withdraw</h1><p class="muted"><span class="num">${fmt(avail)}</span> CKB available</p></div>
      <div class="seg" role="group" aria-label="Where to"><button aria-pressed="true" data-t="bank">To a bank</button><button aria-pressed="false" data-t="chain">To a CKB address</button></div>
      <div id="pane" style="margin-top:22px"></div></div>`;
    const pane = $('#pane');

    const bankPane = () => {
      if (!bank.enabled) { pane.innerHTML = `<div class="empty">Bank withdrawals are not set up on this server.</div>`; return; }
      pane.innerHTML = `<form class="form" id="f">
        <label class="field"><span>Amount</span><span class="amount-wrap"><input class="input input-amount" name="amount" inputmode="decimal" placeholder="0" required /><span class="unit">CKB</span></span><span class="hint" id="q"></span></label>
        <label class="field"><span>Bank</span><select class="select" name="bank" required><option value="">Choose your bank</option>${bank.banks.map((b) => `<option value="${esc(b.code)}">${esc(b.name)}</option>`).join('')}</select></label>
        <label class="field"><span>Account number</span><input class="input" name="acct" inputmode="numeric" maxlength="10" placeholder="10 digits" required /></label>
        <label class="field"><span>Account name</span><input class="input" name="name" placeholder="As it appears at the bank" required /></label>
        <p class="note"><strong>Simulated for the hackathon.</strong> Your CKB really goes over Fiber to ${esc(bank.partnerName)}. The naira transfer to your bank is not real yet.</p>
        <button class="btn btn-volt btn-block" type="submit">Withdraw to bank</button></form>`;
      const f = $('#f');
      f.amount.addEventListener('input', () => {
        const a = Number(f.amount.value) || 0;
        const ngn = Math.floor(a * bank.ngnPerCkb * (1 - bank.feePercent / 100));
        $('#q').textContent = a ? `You get about ₦${ngn.toLocaleString('en-NG')} after a ${bank.feePercent}% fee` : '';
      });
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        busy(f.querySelector('button'), async () => {
          const p = await api('POST', '/api/wallet/withdraw/bank', { amountCkb: Number(f.amount.value), bankCode: f.bank.value, accountNumber: f.acct.value.trim(), accountName: f.name.value.trim() });
          view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">✓</div><p class="big">₦${Number(p.amountNgn).toLocaleString('en-NG')}</p>
            <p>On its way to ${esc(p.bank)} ${esc(p.accountNumber.slice(0, 3))}****${esc(p.accountNumber.slice(-3))} (simulated)</p>
            <p class="muted small">Reference ${esc(p.ref)}. ${fmt(p.amountCkb)} CKB sent over Fiber.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
        });
      });
    };

    const chainPane = () => {
      pane.innerHTML = `<form class="form" id="f">
        <label class="field"><span>CKB address</span><input class="input" name="addr" placeholder="ckt1q..." autocomplete="off" required /><small>A normal CKB wallet address, for example from Neuron or JoyID.</small></label>
        <p class="note warn">This withdraws everything (<span class="num">${fmt(avail)}</span> CKB) and closes your payment channel. It reaches the address after the CKB network confirms it, usually a few minutes, minus a small network fee. You can't withdraw while money is locked in a deal.</p>
        <button class="btn btn-volt btn-block" type="submit">Withdraw ${fmt(avail)} CKB</button></form>`;
      const f = $('#f');
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!confirm(`Withdraw all ${fmt(avail)} CKB to ${f.addr.value.trim().slice(0, 18)}…?`)) return;
        busy(f.querySelector('button'), async () => {
          const r = await api('POST', '/api/wallet/withdraw/chain', { address: f.addr.value.trim() });
          view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">✓</div><p class="big num">${fmt(r.amountCkb)} CKB</p>
            <p>Withdrawal started. It arrives after the CKB network confirms it.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
        });
      });
    };

    $$('.seg button').forEach((b) => b.addEventListener('click', () => {
      $$('.seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      b.dataset.t === 'bank' ? bankPane() : chainPane();
    }));
    bankPane();
  }

  // ---------- Add money (bank, simulated) ----------

  async function viewAdd() {
    const view = $('#view');
    const bank = await loadBank();
    if (!bank.enabled) { view.innerHTML = `<div class="narrow">${back()}<div class="empty">Adding money is not set up on this server. Use <a href="/receive" data-link>Receive</a> instead.</div></div>`; return; }
    view.innerHTML = `<div class="narrow">${back()}
      <div class="page-head"><h1>Add money</h1></div>
      <div class="card"><h3>Free test CKB</h3>
        <p class="muted" style="margin:6px 0 14px">Get ${fmt(bank.testCkb)} CKB${usd(bank.testCkb) ? ` (about ${usd(bank.testCkb)})` : ''} to try PayDuo. Once a day.</p>
        <button class="btn btn-volt btn-block" id="free">Add ${fmt(bank.testCkb)} CKB</button></div>
      <h2 class="section-title" style="margin:30px 0 12px">Or by bank transfer (simulated)</h2>
      <form class="form" id="f">
        <label class="field"><span>Amount</span><span class="amount-wrap"><input class="input input-amount" name="ngn" inputmode="numeric" placeholder="0" required /><span class="unit">₦</span></span><span class="hint" id="q"></span></label>
        <button class="btn btn-volt btn-block" type="submit">Continue</button></form></div>`;
    $('#free').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
      const r = await api('POST', '/api/wallet/test-ckb');
      view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">✓</div><p class="big num">+${fmt(r.amountCkb)} CKB</p>${usd(r.amountCkb) ? `<p class="muted">About ${usd(r.amountCkb)}</p>` : ''}<p>Added to your wallet.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
    }));
    const f = $('#f');
    f.ngn.addEventListener('input', () => {
      const n = Number(f.ngn.value) || 0;
      $('#q').textContent = n ? `You get about ${fmt((n / bank.ngnPerCkb) * (1 - bank.feePercent / 100))} CKB after a ${bank.feePercent}% fee` : '';
    });
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(f.querySelector('button'), async () => {
        const t = await api('POST', '/api/wallet/topup', { amountNgn: Number(f.ngn.value) });
        view.innerHTML = `<div class="narrow">${back('/add', 'Back')}
          <div class="page-head"><h1>Transfer ₦${Number(t.amountNgn).toLocaleString('en-NG')}</h1><p class="muted">Send it from your bank app to this account. Use the reference so we know it's you.</p></div>
          <div class="card"><dl class="kv">
            <dt>Bank</dt><dd>${esc(t.payInto.bank)}</dd>
            <dt>Account number</dt><dd class="num">${esc(t.payInto.accountNumber)}</dd>
            <dt>Account name</dt><dd>${esc(t.payInto.accountName)}</dd>
            <dt>Reference</dt><dd>${esc(t.ref)}</dd>
            <dt>You get</dt><dd class="num">${fmt(t.amountCkb)} CKB</dd>
          </dl></div>
          <p class="note" style="margin:14px 0">Simulated for the hackathon: no real bank transfer is needed. Pressing the button sends real test CKB to your wallet over Fiber.</p>
          <button class="btn btn-volt btn-block" id="sent">I've sent the money</button></div>`;
        $('#sent').addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
          const d = await api('POST', `/api/wallet/topup/${t.ref}/confirm`);
          view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">✓</div><p class="big num">+${fmt(d.amountCkb)} CKB</p><p>Added to your wallet.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
        }));
      });
    });
  }

  // ---------- New safe deal ----------

  async function viewNewDeal() {
    const view = $('#view');
    const types = [
      { t: 'deposit_balance', name: 'Deposit + locked balance', eg: 'Custom orders. Deposit now, rest locked.', bar: '<i class="s" style="flex:1"></i><i class="h" style="flex:1"></i>' },
      { t: 'escrow', name: 'Full escrow', eg: 'Ready-made items. All locked until delivery.', bar: '<i class="h" style="flex:1"></i>' },
      { t: 'milestones', name: 'Milestones', eg: 'Services. Paid stage by stage.', bar: '<i class="h" style="flex:1"></i><i class="h" style="flex:1"></i><i class="h" style="flex:1"></i>' },
    ];
    let type = 'deposit_balance';
    let stages = [{ title: 'Design', amountCkb: '' }, { title: 'Build', amountCkb: '' }];

    view.innerHTML = `<div class="narrow">${back()}
      <div class="page-head"><h1>New deal</h1></div>
      <div class="choice-grid" role="group" aria-label="How the buyer pays">
        ${types.map((x) => `<button type="button" class="choice" data-t="${x.t}" aria-pressed="${x.t === type}"><strong>${x.name}</strong><span class="eg">${x.eg}</span><span class="choice-bar">${x.bar}</span></button>`).join('')}
      </div>
      <form class="form" id="f" style="margin-top:24px"></form></div>`;

    const f = $('#f');
    const drawForm = () => {
      const isMs = type === 'milestones';
      f.innerHTML = `
        <label class="field"><span>What is it?</span><input class="input" name="title" placeholder="${isMs ? 'Website design' : 'Custom emerald dress'}" required maxlength="120" /></label>
        <label class="field"><span>Buyer</span><input class="input" name="buyer" placeholder="@username or name" required /><span class="hint" id="bw"></span></label>
        ${isMs ? `<div class="field"><span>Stages</span><div id="ms" class="form" style="gap:8px"></div><button type="button" class="link-btn" id="addms" style="justify-self:start">Add a stage</button></div>` : `
        <label class="field"><span>Price</span><span class="amount-wrap"><input class="input input-amount" name="price" inputmode="decimal" placeholder="0" required /><span class="unit">CKB</span></span><span class="hint" data-usd-for="price"></span></label>`}
        ${type === 'deposit_balance' ? `<label class="field"><span>Deposit: <b id="dp">50%</b> <span id="dsplit"></span></span><input type="range" name="dep" min="10" max="90" step="5" value="50" /></label>` : ''}
        <details class="more"><summary>More options</summary><div class="form" style="margin-top:14px">
          <label class="field"><span>Details</span><textarea class="textarea" name="desc" placeholder="Size, colour, what's included"></textarea></label>
          ${type !== 'milestones' ? `<label class="field"><span>Type</span><select class="select" name="kind"><option value="goods">An item</option><option value="service">A service</option></select></label>` : ''}
          <label class="field"><span>Hold back for disputes</span><select class="select" name="hold"><option value="0">None</option><option value="10">10%</option><option value="20">20%</option><option value="30">30%</option></select>
            <small>Lets a reviewer split the money if there's a problem.</small></label>
        </div></details>
        <button class="btn btn-volt btn-block" type="submit">Create deal</button>`;
      if (isMs) drawStages();
      if (type === 'deposit_balance') {
        const upd = () => {
          const p = Number(f.price.value) || 0;
          const d = Number(f.dep.value);
          $('#dp').textContent = d + '%';
          $('#dsplit').textContent = p ? `(${fmt((p * d) / 100)} CKB now)` : '';
        };
        f.dep.addEventListener('input', upd);
        f.price.addEventListener('input', upd);
      }
      f.buyer.addEventListener('blur', async () => {
        const v = f.buyer.value.trim();
        if (!v) return;
        try {
          const u = await api('GET', '/api/users/' + encodeURIComponent(v));
          $('#bw').textContent = `${u.name} is on PayDuo`;
          $('#bw').className = 'hint ok';
        } catch {
          $('#bw').textContent = "You'll get a link to send them";
          $('#bw').className = 'hint';
        }
      });
    };

    const drawStages = () => {
      const ms = $('#ms');
      ms.innerHTML = stages.map((s, i) => `<div class="stage-edit">
        <input class="input" data-i="${i}" data-k="title" value="${esc(s.title)}" placeholder="Stage ${i + 1}" required />
        <input class="input num" data-i="${i}" data-k="amountCkb" value="${esc(s.amountCkb)}" placeholder="CKB" inputmode="decimal" required />
        <button type="button" class="icon-btn" data-del="${i}" aria-label="Remove stage ${i + 1}" ${stages.length < 2 ? 'disabled' : ''}>×</button></div>`).join('');
      $$('input', ms).forEach((inp) => inp.addEventListener('input', () => (stages[inp.dataset.i][inp.dataset.k] = inp.value)));
      $$('[data-del]', ms).forEach((b) => b.addEventListener('click', () => { stages.splice(Number(b.dataset.del), 1); drawStages(); }));
      $('#addms').onclick = () => { stages.push({ title: '', amountCkb: '' }); drawStages(); };
    };

    $$('.choice').forEach((b) => b.addEventListener('click', () => {
      type = b.dataset.t;
      $$('.choice').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      drawForm();
    }));
    await loadBank();
    drawForm();

    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const buyer = f.buyer.value.trim();
      const body = {
        type,
        title: f.title.value.trim(),
        description: f.desc.value.trim(),
        holdbackPercent: Number(f.hold.value),
        buyerHandle: buyer,
        buyerName: buyer.replace(/^@/, ''),
      };
      if (type === 'milestones') body.stages = stages.map((s) => ({ title: s.title.trim(), amountCkb: Number(s.amountCkb) }));
      else {
        body.priceCkb = Number(f.price.value);
        body.kind = f.kind.value;
      }
      if (type === 'deposit_balance') body.depositPercent = Number(f.dep.value);
      busy(f.querySelector('button[type=submit]'), async () => {
        const r = await api('POST', '/api/orders', body);
        go(`/o/${r.order.id}?key=${encodeURIComponent(r.sellerKey)}&new=1`);
      });
    });
  }

  // ---------- Deal lists ----------

  async function viewDeals() {
    const view = $('#view');
    const orders = await api('GET', '/api/wallet/orders');
    const needs = orders.filter((o) => nextAction(o, o.viewerRole));
    const open = orders.filter((o) => !needs.includes(o) && ['awaiting_deposit', 'active'].includes(o.status));
    const done = orders.filter((o) => !['awaiting_deposit', 'active'].includes(o.status));
    const block = (title, list, emptyMsg) => `<section class="section"><div class="section-head"><h2>${title}</h2></div>
      ${list.length ? `<ul class="list">${list.map(dealRow).join('')}</ul>` : `<div class="empty">${emptyMsg}</div>`}</section>`;
    view.innerHTML = `<div class="narrow">${topbar()}
      <div class="page-head"><h1>Deals</h1></div>
      ${block('Waiting for you', needs, 'Nothing needs you right now.')}
      ${block('In progress', open, 'No other open deals.')}
      ${block('Finished', done, 'Finished deals show up here.')}
      </div>`;
  }

  async function viewActivity() {
    const view = $('#view');
    const act = await api('GET', '/api/wallet/activity');
    view.innerHTML = `<div class="narrow">${topbar()}<div class="page-head"><h1>Activity</h1></div>
      ${act.length ? `<ul class="list">${act.map(activityRow).join('')}</ul>` : `<div class="empty">Nothing yet.</div>`}</div>`;
  }

  // ---------- One deal ----------

  async function viewOrder(id) {
    const view = $('#view');
    const params = new URLSearchParams(location.search);
    let key = params.get('key') || store.get('key.' + id);
    if (!key) throw new Error('This deal link is missing its key. Ask the seller to send the full link again.');
    store.set('key.' + id, key);
    if (params.get('key')) history.replaceState({}, '', `/o/${id}?key=${encodeURIComponent(key)}`);
    const isNew = params.get('new') === '1';
    await loadBank();

    let order = null;
    let openForm = null; // which action form is open, so redraws keep it

    const load = async () => {
      order = await api('GET', `/api/orders/${id}`, undefined, { key, quiet401: true, wallet: Boolean(state.walletKey) });
    };
    await load();

    const role = order.viewerRole;
    const draw = () => {
      const o = order;
      const parts = [];
      if (o.deposit) parts.push({ cls: o.deposit.status === 'Paid' ? 'paid' : 'todo', amt: o.deposit.amountCkb });
      for (const s of o.stages) {
        if (s.status === 'split' && s.locks.length > 1) {
          parts.push({ cls: 'paid', amt: s.locks[0].amountCkb }, { cls: 'back', amt: s.locks[1].amountCkb });
          continue;
        }
        const cls = s.status === 'released' ? 'paid' : ['locked', 'shipped', 'delivered', 'submitted', 'disputed'].includes(s.status) ? 'locked' : ['refunded', 'split'].includes(s.status) ? 'back' : 'todo';
        parts.push({ cls, amt: s.amountCkb });
      }
      const [label, cls] = orderSummary(o);
      const buyerLink = o.buyerKey ? `${location.origin}/o/${o.id}?key=${encodeURIComponent(o.buyerKey)}` : null;

      const shareBlock = role === 'seller' && buyerLink && !['completed', 'closed', 'cancelled'].includes(o.status)
        ? (o.buyerWalletId && !isNew ? '' : `<div class="share">${isNew ? `<p><b>Deal created.</b> ${o.buyerWalletId ? `${esc(o.buyerName)} will see it in their wallet, or send them the link.` : 'Send the link to your buyer.'}</p>` : ''}
            <div class="btn-row"><button class="btn btn-ghost btn-sm" data-copy>Copy buyer link</button>
            <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`Here's our PayDuo deal for "${o.title}". Your money stays locked until you receive it: ${buyerLink}`)}">WhatsApp</a></div></div>`)
        : '';

      const cancelable = ['seller', 'buyer'].includes(role) && ['awaiting_deposit', 'active'].includes(o.status)
        && !o.stages.some((s) => ['awaiting_payment', 'locked', 'shipped', 'delivered', 'submitted', 'disputed'].includes(s.status));

      const html = `<div class="narrow">${role === 'reviewer' ? back('/review', 'All disputes') : state.walletKey ? back('/deals', 'Deals') : ''}
          <div class="deal-head">
            <h1>${esc(o.title)}</h1>
            <p class="muted">${role === 'seller' ? `To ${esc(o.buyerName)}` : role === 'buyer' ? `From ${esc(o.sellerName)}` : `${esc(o.sellerName)} to ${esc(o.buyerName)}`}</p>
            <p class="deal-price"><span class="num">${fmt(o.priceCkb)}</span> <span class="unit">CKB</span></p>
            ${usd(o.priceCkb) ? `<p class="muted">About ${usd(o.priceCkb)}</p>` : ''}
            <div class="split" role="img" aria-label="Payment progress: green is paid, striped is locked">${parts.map((p) => `<i class="${p.cls}" style="flex:${p.amt}"></i>`).join('')}</div>
          </div>
          ${shareBlock}
          <ol class="steps">
            ${o.deposit ? depositStep(o, role) : ''}
            ${o.stages.map((s) => stageStep(o, s, role)).join('')}
          </ol>
          <details class="more"><summary>Details and history</summary>
            ${o.description ? `<p style="margin-bottom:10px">${esc(o.description)}</p>` : ''}
            <p class="muted small">${esc(TYPE_NAMES[o.type])}. ${role === 'seller' || role === 'buyer' ? `<a href="/u/${encodeURIComponent((role === 'seller' ? o.buyerHandle : o.sellerHandle) || '')}" data-link class="link-btn">See ${esc(role === 'seller' ? o.buyerName : o.sellerName)}'s record</a>` : ''}</p>
            <ul class="history" style="margin-top:8px">
              ${o.history.slice().reverse().map((h) => `<li><span>${esc(h.note)}</span><time>${new Date(h.at).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time></li>`).join('')}
            </ul>
            ${cancelable ? `<button class="btn btn-danger btn-sm" data-act="cancel" style="margin-top:14px">Cancel deal</button>` : ''}
          </details>
        </div>`;

      view.innerHTML = html;
      wire();
      tickClocks();
    };

    const depositStep = (o, r) => {
      const paid = o.deposit.status === 'Paid';
      const cancelled = o.status === 'cancelled' && !paid;
      let body = '';
      if (!paid && !cancelled) body = r === 'buyer' ? payBlock('deposit', o.deposit.invoiceAddress, o.deposit.amountCkb, 'Pay deposit') : `<p class="step-msg muted">Waiting for the buyer.</p>`;
      return `<li class="step ${paid ? 'is-done' : cancelled ? 'is-bad' : 'is-now'}">
        <div class="step-top"><h3>Deposit</h3><span class="step-amt num">${fmt(o.deposit.amountCkb)}</span></div>
        <p class="step-state">${paid ? 'Paid' : cancelled ? 'Not paid' : 'Waiting for payment'}</p>
        ${body ? `<div class="step-body">${body}</div>` : ''}</li>`;
    };

    const payBlock = (what, invoice, amt, label, stageIndex) => {
      if (state.walletKey) {
        return `<div class="act">${what === 'deposit' ? '' : '<p class="step-msg">Locked until you receive it.</p>'}
          <button class="btn btn-volt" data-act="pay" ${stageIndex != null ? `data-i="${stageIndex}"` : ''}>${label} <span class="num">${fmt(amt)}</span> CKB</button></div>`;
      }
      return `<div class="act"><button class="btn btn-volt" data-act="login">Log in to pay</button>
        ${invoice ? `<button class="link-btn small" data-copytext="${esc(invoice)}">Or copy the payment request for another Fiber wallet</button>` : ''}</div>`;
    };

    const evidenceThumbs = (list) => {
      if (!list || !list.length) return '';
      return `<div class="thumbs">${list.map((u) => (u = abs(u)) && /\.(jpe?g|png|webp)$/i.test(u)
        ? `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="Evidence photo"></a>`
        : `<a href="${esc(u)}" target="_blank" rel="noopener">${/\.(mp4|mov|webm)$/i.test(u) ? 'Video' : /\.pdf$/i.test(u) ? 'PDF' : 'Link'}</a>`).join('')}</div>`;
    };

    const stageStep = (o, st, r) => {
      const goods = o.kind === 'goods';
      const finished = ['released', 'refunded', 'split', 'cancelled'].includes(st.status);
      const lockedish = ['locked', 'shipped', 'delivered', 'submitted', 'disputed'].includes(st.status);
      const current = !finished && (st.status !== 'pending' || (o.status === 'active' && prevDone(o, st)));
      const stepCls = st.status === 'released' ? 'is-done' : ['refunded', 'cancelled', 'disputed'].includes(st.status) ? 'is-bad' : lockedish ? 'is-locked' : current ? 'is-now' : '';
      const shortState = { pending: 'Not started', awaiting_payment: 'Waiting for payment', locked: 'Locked', shipped: 'Shipped', delivered: 'Delivered', submitted: 'Work delivered', disputed: 'Problem reported', released: 'Paid', refunded: 'Refunded', split: 'Split', cancelled: 'Cancelled' }[st.status];
      const clock = st.status === 'locked' && st.deliverBy ? st.deliverBy : ['delivered', 'submitted'].includes(st.status) ? st.releaseAt : st.status === 'disputed' ? st.actBy : null;
      const showTitle = o.stages.length > 1 ? st.title : goods ? 'Balance' : 'Payment';
      const bits = [];
      if (current) {
        bits.push(`<p class="step-msg">${esc(stageWords(o, st, r))}${clock ? ` <span class="muted">(<span class="clock" data-until="${clock}"></span> left)</span>` : ''}</p>`);
        const proof = st.submission || st.shipping;
        if (proof && r !== 'seller') bits.push(`<p class="proof">${st.submission ? 'Work' : 'Tracking'}: <b>${esc(proof.proof)}</b></p>${evidenceThumbs(proof.evidence)}`);
        if (st.dispute) {
          const d = st.dispute;
          bits.push(`<div class="act"><p class="proof">Problem: <b>${esc(d.reason)}</b></p>${evidenceThumbs(d.evidence)}
            ${d.response ? `<p class="proof">Seller: <b>${esc(d.response)}</b></p>${evidenceThumbs(d.responseEvidence)}` : ''}</div>`);
        }
        bits.push(actionsFor(o, st, r));
      }
      return `<li class="step ${stepCls}"><div class="step-top"><h3>${esc(showTitle)}</h3><span class="step-amt num">${fmt(st.amountCkb)}</span></div>
        <p class="step-state">${shortState}</p>
        ${bits.filter(Boolean).length ? `<div class="step-body">${bits.join('')}</div>` : ''}</li>`;
    };

    const prevDone = (o, st) => o.stages.slice(0, st.index).every((s) => ['released', 'refunded', 'split', 'cancelled'].includes(s.status));

    const form = (name, i, title, fields, submit) => {
      const open = openForm === `${name}:${i}`;
      if (!open) return `<button class="btn ${name === 'problem' ? 'btn-ghost' : 'btn-volt'}" data-open="${name}:${i}">${title}</button>`;
      return `<form class="act form" data-form="${name}" data-i="${i}">${fields}
        <div class="btn-row"><button class="btn btn-volt" type="submit">${submit}</button><button class="btn btn-ghost" type="button" data-close>Not now</button></div></form>`;
    };
    const filesField = (label, required) => `<label class="field"><span>${label}</span><input type="file" name="files" multiple accept="image/*,video/*,application/pdf" ${required ? 'required' : ''}/><small>Photos, videos or PDFs, up to 25 MB each.</small></label>`;

    const actionsFor = (o, st, r) => {
      const i = st.index;
      const goods = o.kind === 'goods';
      if (r === 'seller') {
        if (st.status === 'pending' && o.status === 'active' && prevDone(o, st)) return `<button class="btn btn-volt" data-act="request" data-i="${i}">Ask for this payment</button>`;
        if (st.status === 'locked' && goods) return form('ship', i, 'Mark as shipped', `<label class="field"><span>Tracking number or proof of sending</span><input class="input" name="proof" required placeholder="GIG Logistics 12345" /></label>${filesField('Photo of the package or receipt (optional)')}`, 'Mark as shipped');
        if (st.status === 'shipped') return form('delivered', i, 'Mark as delivered', `<label class="field"><span>Proof of delivery</span><input class="input" name="proof" required placeholder="Courier confirmation, signed slip…" /></label>${filesField('Photo (optional)')}`, 'Mark as delivered');
        if (st.status === 'locked' && !goods) return form('submit', i, 'Deliver the work', `<label class="field"><span>Where's the work?</span><input class="input" name="proof" required placeholder="Link to the files, site or document" /></label>${filesField('Files or screenshots (optional)')}`, 'Deliver');
        if (st.status === 'disputed' && st.dispute && !st.dispute.response) return form('respond', i, 'Answer the problem', `<label class="field"><span>Your side</span><textarea class="textarea" name="text" required></textarea></label>${filesField('Your evidence (optional)')}`, 'Send answer');
      }
      if (r === 'buyer') {
        if (st.status === 'awaiting_payment') {
          const inv = st.locks.length === 1 ? st.locks[0].invoiceAddress : null;
          return payBlock('stage', inv, st.amountCkb, 'Pay and lock', i);
        }
        if (['shipped', 'delivered', 'submitted'].includes(st.status)) {
          const pform = form('problem', i, 'Report a problem', `<label class="field"><span>What's wrong?</span><textarea class="textarea" name="text" required placeholder="Wrong size, damaged, not as described…"></textarea></label>${filesField('Photos or video of the problem', true)}`, 'Report problem');
          return `<div class="btn-row"><button class="btn btn-volt" data-act="approve" data-i="${i}">${goods ? 'I got it, release payment' : 'Approve and release payment'}</button></div>${pform}`;
        }
      }
      if (r === 'reviewer' && st.status === 'disputed') {
        return `<div class="act"><label class="field"><span>Note for both sides (optional)</span><input class="input" data-note="${i}" /></label>
          <div class="btn-row"><button class="btn btn-volt btn-sm" data-resolve="seller" data-i="${i}">Pay the seller</button>
          <button class="btn btn-ghost btn-sm" data-resolve="buyer" data-i="${i}">Refund the buyer</button>
          ${st.locks.length > 1 ? `<button class="btn btn-ghost btn-sm" data-resolve="split" data-i="${i}">Split: ${fmt(st.locks[0].amountCkb)} / ${fmt(st.locks[1].amountCkb)}</button>` : ''}</div></div>`;
      }
      return '';
    };

    const run = async (btn, fn, msg) => busy(btn, async () => {
      order = await fn();
      if (order && order.id && role === 'seller' && !order.buyerKey) await load();
      openForm = null;
      draw();
      if (msg) toast(msg);
    });

    const wire = () => {
      const base = `/api/orders/${id}`;
      const k = { key };
      $$('[data-copy]').forEach((b) => b.addEventListener('click', () => copy(`${location.origin}/o/${order.id}?key=${encodeURIComponent(order.buyerKey)}`, 'Link copied')));
      $$('[data-copytext]').forEach((b) => b.addEventListener('click', () => copy(b.dataset.copytext, 'Payment request copied')));
      $$('[data-open]').forEach((b) => b.addEventListener('click', () => { openForm = b.dataset.open; draw(); }));
      $$('[data-close]').forEach((b) => b.addEventListener('click', () => { openForm = null; draw(); }));
      $$('[data-act]').forEach((b) => b.addEventListener('click', () => {
        const i = b.dataset.i;
        const a = b.dataset.act;
        if (a === 'login') { store.set('afterLogin', location.pathname + location.search); go('/login'); return; }
        if (a === 'pay') return run(b, () => api('POST', i == null ? `${base}/deposit/pay` : `${base}/stages/${i}/pay`, undefined, k), i == null ? 'Deposit paid' : 'Paid and locked');
        if (a === 'request') return run(b, () => api('POST', `${base}/stages/${i}/request`, undefined, k), 'Payment requested from the buyer');
        if (a === 'approve') {
          if (!confirm('Release the payment to the seller? This is final.')) return;
          return run(b, () => api('POST', `${base}/stages/${i}/approve`, undefined, k), 'Payment released');
        }
        if (a === 'cancel') {
          if (!confirm('Cancel this deal? Any deposit already paid stays with the seller.')) return;
          return run(b, () => api('POST', `${base}/cancel`, undefined, k), 'Deal cancelled');
        }
      }));
      $$('[data-resolve]').forEach((b) => b.addEventListener('click', () => {
        const i = b.dataset.i;
        const note = ($(`[data-note="${i}"]`) || {}).value || '';
        run(b, () => api('POST', `${base}/stages/${i}/resolve`, { outcome: b.dataset.resolve, note }, k), 'Decision saved');
      }));
      $$('form[data-form]').forEach((fm) => fm.addEventListener('submit', (e) => {
        e.preventDefault();
        const i = fm.dataset.i;
        const name = fm.dataset.form;
        run(fm.querySelector('[type=submit]'), async () => {
          const evidence = await uploadFiles(id, key, fm.files);
          const text = fm.text ? fm.text.value.trim() : undefined;
          const proof = fm.proof ? fm.proof.value.trim() : undefined;
          const map = {
            ship: ['ship', { proof, evidence }], delivered: ['delivered', { proof, evidence }], submit: ['submit', { proof, evidence }],
            problem: ['problem', { reason: text, evidence }], respond: ['respond', { response: text, evidence }],
          };
          const [path, body] = map[name];
          return api('POST', `${base}/stages/${i}/${path}`, body, k);
        }, { ship: 'Marked as shipped', delivered: 'Marked as delivered', submit: 'Work delivered', problem: 'Problem reported', respond: 'Answer sent' }[name]);
      }));
    };

    const tickClocks = () => $$('[data-until]').forEach((c) => (c.textContent = left(Number(c.dataset.until))));

    draw();
    every(1000, tickClocks);
    every(4000, async () => {
      if (openForm || document.activeElement && document.activeElement.matches('input,textarea,select')) return;
      const before = JSON.stringify(order);
      await load().catch(() => {});
      if (JSON.stringify(order) !== before) draw();
    });
  }

  // ---------- Profile and reputation ----------

  async function sha256Hex(hex) {
    const bytes = new Uint8Array(hex.replace(/^0x/, '').match(/.{2}/g).map((b) => parseInt(b, 16)));
    const d = await crypto.subtle.digest('SHA-256', bytes);
    return '0x' + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function viewProfile(handle, mine = false) {
    const view = $('#view');
    const [rep, user] = await Promise.all([
      api('GET', '/api/reputation/' + encodeURIComponent(handle), undefined, { wallet: false }),
      api('GET', '/api/users/' + encodeURIComponent(handle), undefined, { wallet: false }).catch(() => null),
    ]);
    const s = rep.asSeller;
    const b = rep.asBuyer;
    const name = user ? user.name : handle;
    view.innerHTML = `<div class="narrow">${state.walletKey ? (mine ? topbar() : back()) : ''}
      <div class="page-head"><h1>${esc(name)}</h1><p class="muted">${esc(user ? user.handle : handle)}</p>
        ${s.trustedSeller ? `<span class="badge-trust">Trusted seller</span>` : ''}${b.flagged ? `<span class="chip bad">Many lost disputes as a buyer</span>` : ''}</div>
      <div class="stats">
        <div class="stat"><b>${s.stagesReleased}</b><span>Paid deals</span></div>
        <div class="stat"><b>${s.refundedForNoDelivery}</b><span>Not delivered</span></div>
        <div class="stat"><b>${s.disputesLost + b.disputesLost}</b><span>Disputes lost</span></div>
      </div>
      <section class="section"><div class="section-head"><h2>Receipts</h2></div>
        ${rep.proofs.length ? `<ul class="list">${rep.proofs.slice(0, 20).map((p, i) => `<li class="row"><span class="row-icon in">✓</span>
          <span><span class="row-title">${esc(p.stage)}</span><span class="row-sub">${p.at ? ago(p.at) : ''}</span></span>
          <span class="row-amt"><span class="num">${fmt(p.amountCkb)}</span> CKB<br><button class="link-btn small" data-verify="${i}">Check</button></span></li>`).join('')}</ul>` : `<div class="empty">No paid deals yet.</div>`}
      </section>
      ${mine ? `<div class="btn-row" style="margin-top:28px"><button class="btn btn-ghost" id="lo">Log out</button></div>` : ''}</div>`;
    $$('[data-verify]').forEach((btn) => btn.addEventListener('click', async () => {
      const p = rep.proofs[Number(btn.dataset.verify)];
      const h = await sha256Hex(p.preimage);
      const ok = h === p.paymentHash;
      btn.outerHTML = `<span class="chip ${ok ? 'go' : 'bad'}">${ok ? 'Genuine' : 'Does not match'}</span>`;
      toast(ok ? 'The secret matches the payment. This receipt is genuine.' : 'This receipt does not match.', !ok);
    }));
    const lo = $('#lo');
    if (lo) lo.addEventListener('click', () => logout());
  }

  // ---------- Reviewer ----------

  async function viewReview() {
    const view = $('#view');
    const key = new URLSearchParams(location.search).get('key') || store.get('reviewerKey');
    if (!key) {
      view.innerHTML = `<div class="narrow"><div class="page-head"><h1>Reviewer</h1><p class="muted">Decide disputes using both sides' evidence.</p></div>
        <form class="form" id="f"><label class="field"><span>Reviewer key</span><input class="input" name="k" required /></label><button class="btn btn-volt">Open disputes</button></form></div>`;
      $('#f').addEventListener('submit', (e) => { e.preventDefault(); store.set('reviewerKey', e.target.k.value.trim()); render(); });
      return;
    }
    store.set('reviewerKey', key);
    let list;
    try {
      list = await api('GET', '/api/disputes', undefined, { key, wallet: false });
    } catch (err) {
      store.set('reviewerKey', null);
      throw err;
    }
    view.innerHTML = `<div class="narrow"><div class="page-head"><h1>Disputes</h1><p class="muted">${list.length ? `${list.length} waiting for a decision` : 'Nothing to decide right now.'}</p></div>
      <ul class="list">${list.map((o) => {
        const st = o.stages.find((s) => s.status === 'disputed');
        return `<li><a class="row" href="/o/${o.id}?key=${encodeURIComponent(key)}" data-link><span class="row-icon locked">!</span>
          <span><span class="row-title">${esc(o.title)}</span><span class="row-sub">${esc(o.buyerName)}: ${esc(st.dispute.reason)}</span></span>
          <span class="row-amt"><span class="num">${fmt(st.amountCkb)}</span> CKB<br><span class="clock small" data-until="${st.actBy}"></span></span></a></li>`;
      }).join('')}</ul>
      <button class="link-btn" id="lo" style="margin-top:24px">Forget reviewer key</button></div>`;
    $$('[data-until]').forEach((c) => (c.textContent = 'decide in ' + left(Number(c.dataset.until))));
    $('#lo').addEventListener('click', () => { store.set('reviewerKey', null); render(); });
  }

  render();
})();
