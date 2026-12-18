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
  // ---------- Money in each person's own currency ----------
  // CKB is what moves over Fiber. People see prices in their own currency: picked in Profile,
  // or guessed from where their device says they are.
  const CURRENCIES = { USD: 'US dollar', NGN: 'Nigerian naira', GBP: 'British pound', EUR: 'Euro', CAD: 'Canadian dollar', GHS: 'Ghanaian cedi', KES: 'Kenyan shilling', ZAR: 'South African rand', AED: 'UAE dirham', INR: 'Indian rupee' };
  const TZ_CUR = { 'Africa/Lagos': 'NGN', 'Africa/Accra': 'GHS', 'Africa/Nairobi': 'KES', 'Africa/Johannesburg': 'ZAR', 'Europe/London': 'GBP', 'Asia/Dubai': 'AED', 'Asia/Kolkata': 'INR', 'Asia/Calcutta': 'INR', 'America/Toronto': 'CAD', 'America/Vancouver': 'CAD' };
  const REGION_CUR = { NG: 'NGN', GH: 'GHS', KE: 'KES', ZA: 'ZAR', GB: 'GBP', US: 'USD', CA: 'CAD', AE: 'AED', IN: 'INR', DE: 'EUR', FR: 'EUR', IE: 'EUR', NL: 'EUR', ES: 'EUR', IT: 'EUR' };
  function guessCurrency() {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      if (TZ_CUR[tz]) return TZ_CUR[tz];
      if (tz.startsWith('Europe/')) return 'EUR';
      const region = (navigator.language || '').split('-')[1];
      if (region && REGION_CUR[region.toUpperCase()]) return REGION_CUR[region.toUpperCase()];
    } catch { /* fall through */ }
    return 'USD';
  }
  const myCurrency = () => store.get('currency') || guessCurrency();
  const toCur = (ckb, code = myCurrency()) => (state.rates ? Number(ckb || 0) * state.rates.usdPerCkb * (state.rates.rates[code] || 1) : null);
  const fromCur = (amount, code = myCurrency()) => (state.rates ? Number(amount || 0) / (state.rates.rates[code] || 1) / state.rates.usdPerCkb : Number(amount));
  function fmtMoney(amount, code = myCurrency()) {
    const v = Number(amount || 0);
    const big = Math.abs(v) >= 1000;
    try {
      return new Intl.NumberFormat('en', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol', minimumFractionDigits: big ? 0 : 2, maximumFractionDigits: big ? 0 : 2 }).format(v);
    } catch { return `${code} ${v.toFixed(2)}`; }
  }
  const curSymbol = (code) => {
    try { return new Intl.NumberFormat('en', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find((p) => p.type === 'currency').value; } catch { return code; }
  };
  // The value of some CKB in this person's currency (empty when rates aren't loaded).
  const usd = (ckb) => {
    const v = toCur(ckb);
    if (v == null) return '';
    if (v !== 0 && Math.abs(v) < 0.01) return '<' + fmtMoney(0.01);
    return fmtMoney(v);
  };
  const naira = (ckb) => (state.bank && state.bank.ngnPerCkb ? '₦' + Math.round(ckb * state.bank.ngnPerCkb).toLocaleString('en-NG') : '');
  const initials = (name) => String(name || '?').replace(/^@/, '').split(/[\s']+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

  // ---------- Transaction PIN pad ----------
  // Asks for the 4-digit PIN, then runs fn(pin). A wrong PIN stays on the pad so the person can try again.
  function withPin(title, fn) {
    if (state.me && state.me.pinSet === false) {
      toast('Set your transaction PIN first.', true);
      go('/pin');
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const sheet = document.createElement('div');
      sheet.className = 'sheet';
      sheet.innerHTML = `<div class="sheet-card pinpad" role="dialog" aria-modal="true" aria-label="Enter your PIN">
        <button class="icon-btn sheet-x" aria-label="Cancel">\u00d7</button>
        <div class="pin-lock">${UI.icons.lock}</div>
        <h2>Enter your PIN</h2><p class="muted">${esc(title)}</p>
        <div class="pin-dots" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
        <p class="pin-err" role="alert"></p>
        <input class="pin-hidden" type="password" inputmode="numeric" autocomplete="one-time-code" maxlength="4" aria-label="4-digit PIN" />
        <div class="keypad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '', 0, '\u232b'].map((k) => k === '' ? '<span></span>' : `<button type="button" data-k="${k}">${k}</button>`).join('')}</div>
      </div>`;
      document.body.appendChild(sheet);
      const inp = sheet.querySelector('.pin-hidden');
      const dots = [...sheet.querySelectorAll('.pin-dots i')];
      const err = sheet.querySelector('.pin-err');
      let pin = '';
      let working = false;
      const close = (v) => { sheet.remove(); resolve(v); };
      const paint = () => dots.forEach((d, i) => d.classList.toggle('on', i < pin.length));
      const tryPin = async () => {
        working = true;
        sheet.querySelector('.pinpad').classList.add('busy');
        try {
          const out = await fn(pin);
          close(out);
        } catch (e) {
          sheet.querySelector('.pinpad').classList.remove('busy');
          working = false;
          if (/PIN|tries/i.test(e.message)) {
            err.textContent = e.message;
            UI.sound.error();
            sheet.querySelector('.pin-dots').classList.add('shake');
            setTimeout(() => sheet.querySelector('.pin-dots') && sheet.querySelector('.pin-dots').classList.remove('shake'), 400);
            pin = ''; inp.value = ''; paint();
          } else { sheet.remove(); reject(e); }
        }
      };
      const press = (k) => {
        if (working) return;
        if (k === '\u232b') pin = pin.slice(0, -1);
        else if (/\d/.test(k) && pin.length < 4) pin += k;
        err.textContent = '';
        inp.value = pin;
        paint();
        if (pin.length === 4) tryPin();
      };
      sheet.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => { UI.sound.tap(); press(b.dataset.k); }));
      inp.addEventListener('input', () => { pin = inp.value.replace(/\D/g, '').slice(0, 4); paint(); if (pin.length === 4) tryPin(); });
      sheet.addEventListener('keydown', (e) => { if (/^\d$/.test(e.key) && e.target !== inp) press(e.key); if (e.key === 'Backspace' && e.target !== inp) press('\u232b'); if (e.key === 'Escape') close(); });
      sheet.querySelector('.sheet-x').addEventListener('click', () => close());
      sheet.addEventListener('click', (e) => { if (e.target === sheet) close(); });
      (matchMedia('(pointer: coarse)').matches ? inp : sheet.querySelector('.pinpad')).focus();
      sheet.querySelector('.pinpad').tabIndex = -1;
      sheet.querySelector('.pinpad').focus();
    });
  }

  // 10-digit PayDuo account number, shown like 209 348 1765.
  const acct = (n) => (n ? String(n).replace(/^(\d{3})(\d{3})(\d{4})$/, '$1 $2 $3') : '');

  // Simulated bank transfer in naira: shows the account to pay into, then the vault
  // sends the CKB over Fiber when the person taps "I've sent it". Then runs next().
  async function bankSheet(amountCkb, title, next) {
    const bank = await loadBank();
    if (!bank.enabled) { toast('Bank transfer is not set up on this server.', true); return; }
    const ngn = Math.ceil((amountCkb * bank.ngnPerCkb) / (1 - bank.feePercent / 100)) + 1;
    const t = await api('POST', '/api/wallet/topup', { amountNgn: Math.max(100, ngn) });
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.innerHTML = `<div class="sheet-card" role="dialog" aria-modal="true" aria-label="Pay by bank transfer">
      <button class="icon-btn sheet-x" aria-label="Close">\u00d7</button>
      <p class="muted small">${esc(title)}</p>
      <h2>Transfer ₦${Number(t.amountNgn).toLocaleString('en-NG')}</h2>
      <p class="muted">From any bank app, to this account. It expires in 30 minutes.</p>
      <dl class="bank-box">
        <div><dt>Bank</dt><dd>${esc(t.payInto.bank)}</dd></div>
        <div><dt>Account number</dt><dd class="num big-acct">${esc(t.payInto.accountNumber)} <button class="link-btn small" data-cp="${esc(t.payInto.accountNumber)}">Copy</button></dd></div>
        <div><dt>Account name</dt><dd>${esc(t.payInto.accountName)}</dd></div>
        <div><dt>Reference</dt><dd>${esc(t.ref)}</dd></div>
      </dl>
      <p class="note">Simulated for the hackathon: no real naira moves. When you tap the button, PayDuo's vault sends real test CKB over Fiber.</p>
      <button class="btn btn-volt btn-block" id="sheetSent">I've sent the money</button></div>`;
    document.body.appendChild(sheet);
    const close = () => sheet.remove();
    sheet.querySelector('.sheet-x').addEventListener('click', close);
    sheet.addEventListener('click', (e) => { if (e.target === sheet) close(); });
    sheet.querySelector('[data-cp]').addEventListener('click', (e) => copy(e.target.dataset.cp, 'Account number copied'));
    sheet.querySelector('#sheetSent').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await api('POST', `/api/wallet/topup/${t.ref}/confirm`);
      close();
      await next();
    }));
  }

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
    if (bad && window.PD_UI) window.PD_UI.sound.error();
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
    if (opts.pin) headers['x-payduo-pin'] = opts.pin;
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

  const UI = window.PD_UI;
  $$('[data-ico]').forEach((el) => (el.outerHTML = UI.icons[el.dataset.ico] || ''));

  // ---------- Words for each stage, as each person sees it ----------

  const TYPE_NAMES = { deposit_balance: 'Part now, rest on delivery', escrow: 'Pay in full, held safely', milestones: 'Pay in stages' };

  function stageWords(order, st, role) {
    const goods = order.kind === 'goods';
    const W = {
      pending: { buyer: 'Not started yet.', seller: 'Ask for payment when ready.' },
      awaiting_payment: { buyer: 'Pay to lock it.', seller: 'Waiting for the buyer.' },
      locked: { buyer: goods ? 'Waiting for the seller to ship.' : 'Waiting for the work.', seller: goods ? 'Money locked. Ship it.' : 'Money locked. Start work.' },
      shipped: { buyer: 'On its way.', seller: 'Mark delivered when it arrives.' },
      delivered: { buyer: 'Delivered. Check it.', seller: 'Delivered. Waiting for the buyer.' },
      submitted: { buyer: 'Work delivered. Check it.', seller: 'Delivered. Waiting for the buyer.' },
      disputed: { buyer: 'A reviewer is deciding.', seller: 'The buyer reported a problem.' },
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
    if (o.status === 'proposed') return role === 'seller' ? 'Accept or decline' : null;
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
    if (o.status === 'proposed') return ['Waiting for the seller to accept', 'wait'];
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
    [/^\/$/, () => (state.walletKey ? viewHome() : viewLanding())],
    [/^\/login$/, viewLogin],
    [/^\/signup$/, viewSignup],
    [/^\/pin$/, need(viewPin)],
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
    [/^\/proof$/, viewProof],
    [/^\/own$/, need(viewOwn)],
    [/^\/pay\/(\d{10})$/, viewPay],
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
  document.addEventListener('pointerdown', (e) => { if (e.target.closest('.btn, .action, .tab-plus, .choice')) UI.sound.tap(); });
  new MutationObserver(() => {
    const d = $('#view .done');
    if (d && !d.dataset.sounded) { d.dataset.sounded = '1'; UI.sound.success(); }
  }).observe($('#view'), { childList: true, subtree: true });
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
    if (state.walletKey && state.me && !sessionStorage.getItem('pd.dkTried')) { sessionStorage.setItem('pd.dkTried', '1'); setTimeout(() => deviceKey().catch(() => sessionStorage.removeItem('pd.dkTried')), 300); }
    clearTimers();
    const path = location.pathname;
    const loggedIn = Boolean(state.walletKey);
    const chrome = loggedIn && !/^\/(login|signup|review|pin|proof)$/.test(path);
    $('#rail').hidden = !chrome;
    $('#tabbar').hidden = !chrome;
    document.body.classList.toggle('no-chrome', !chrome);
    if (chrome && state.me) {
      $('#railMe').innerHTML = `<span class="avatar">${esc(initials(state.me.name))}</span><span><b>${esc(state.me.name)}</b><span class="muted small num">${state.me.accountNo ? acct(state.me.accountNo) : esc(state.me.handle)}</span></span>`;
      api('GET', '/api/wallet/orders').then((orders) => {
        const n = orders.filter((o) => nextAction(o, o.viewerRole)).length;
        const bd = $('#dealBadge');
        bd.hidden = !n;
        bd.textContent = n;
      }).catch(() => {});
    }
    const nav = path === '/' ? 'home' : path.slice(1).split('/')[0];
    $$('[data-nav]').forEach((a) => (a.getAttribute('data-nav') === nav ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));

    document.body.classList.remove('landing-on');
    const view = $('#view');
    if (!state.rates) await loadBank().catch(() => {}); // exchange rates, so money shows in each person's currency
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
      <a href="/" data-link class="brand" aria-label="PayDuo home"><span class="brand-mark">${UI.art.shield({ size: 2 })}</span><span class="brand-word">PAYDUO</span></a>
      <a href="/me" data-link class="who"><span>${esc(state.me.handle)}</span><span class="avatar">${esc(initials(state.me.name))}</span></a>
    </div>`;
  }

  const back = (href = '/', label = 'Back to wallet') => `<a href="${href}" data-link class="back">${label}</a>`;

  async function loadBank() {
    if (!state.rates) {
      try { state.rates = await api('GET', '/api/rates', undefined, { wallet: false }); } catch { state.rates = null; }
    }
    if (!state.bank) {
      try { state.bank = await api('GET', '/api/bank', undefined, { wallet: false }); } catch { state.bank = { enabled: false }; }
    }
    // Older servers have no /api/rates: use the dollar price of CKB with built-in exchange rates.
    if (!state.rates && state.bank && state.bank.usdPerCkb) {
      state.rates = { usdPerCkb: state.bank.usdPerCkb, rates: { USD: 1, NGN: 1550, GBP: 0.79, EUR: 0.92, CAD: 1.37, GHS: 15.2, KES: 129, ZAR: 18.3, AED: 3.67, INR: 84 } };
    }
    return state.bank;
  }

  function logout(nav = true) {
    if (state.walletKey && nav) api('POST', '/api/logout').catch(() => {});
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
      <a href="/" data-link class="brand"><span class="brand-mark">${UI.art.shield({ size: 2 })}</span><span class="brand-word">PAYDUO</span></a>
      <div class="login-art">${UI.art.shield({ size: 8, label: 'PayDuo shield' })}</div>
      <h1>Protect the buyer.<span>Protect the seller.</span></h1>
      <form class="form" id="login">
        <label class="field"><span>Username or account number</span><input class="input" name="username" autocomplete="username" placeholder="@yourname or 10 digits" required /></label>
        <label class="field"><span>Password</span><span class="prefix-wrap pw-wrap"><input class="input" name="password" type="password" autocomplete="current-password" placeholder="Your password" required /><button type="button" class="pw-eye" aria-label="Show password">Show</button></span></label>
        <button class="btn btn-volt btn-block" type="submit">Log in</button>
      </form>
      <p class="muted">New here? <a href="/signup" data-link class="link-btn">Create an account</a></p>
      ${demos.length ? `<div class="demo"><p class="muted small">Demo accounts for the hackathon</p>
        ${demos.map((d) => `<button type="button" data-u="${esc(d.username)}" data-p="${esc(d.password)}"><span><b>${esc(d.name)}</b><br><span class="muted small">${esc(d.username)}</span></span><span class="muted small right">Password ${esc(d.password)}<br>PIN ${esc(d.pin)}</span></button>`).join('')}
      </div>` : ''}
    </div>`;
    const form = $('#login');
    const pre = new URLSearchParams(location.search).get('u');
    if (pre) { form.username.value = '@' + pre.replace(/^@/, ''); form.password.focus(); }
    const doLogin = async (username, password) => {
      const r = await api('POST', '/api/login', { username, password }, { wallet: false });
      signIn(r);
    };
    const signIn = (r) => {
      state.walletKey = r.walletKey;
      state.me = r.wallet;
      store.set('walletKey', r.walletKey);
      store.set('me', JSON.stringify(r.wallet));
      const back = store.get('afterLogin');
      store.set('afterLogin', null);
      go(r.wallet.pinSet === false ? '/pin?new=1' : back || '/', true);
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(form.querySelector('button[type=submit]'), () => doLogin(form.username.value, form.password.value));
    });
    $$('.demo button').forEach((b) => b.addEventListener('click', () => busy(b, () => doLogin(b.dataset.u, b.dataset.p))));
    $('.pw-eye').addEventListener('click', (e) => {
      const showIt = form.password.type === 'password';
      form.password.type = showIt ? 'text' : 'password';
      e.currentTarget.textContent = showIt ? 'Hide' : 'Show';
    });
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
    const tick = (ok, text) => `<li class="${ok ? 'ok' : ''}">${ok ? UI.icons.check : '<i></i>'}${text}</li>`;
    view.innerHTML = `<div class="login signup">${brandLink()}
      <div><h1>Create your account</h1><p class="muted" style="margin-top:10px">Free, and takes about a minute.</p></div>
      <form class="form" id="f" novalidate>
        <label class="field"><span>Full name</span><input class="input" name="name" autocomplete="name" placeholder="As it is on your bank account" /><span class="live" data-for="name"></span></label>
        <label class="field"><span>Username</span><span class="prefix-wrap"><b>@</b><input class="input" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="yourname" /></span><span class="live" data-for="username"></span></label>
        <label class="field"><span>Phone number</span><span class="prefix-wrap"><b>\u{1F1F3}\u{1F1EC} +234</b><input class="input" name="phone" type="tel" autocomplete="tel-national" placeholder="803 123 4567" /></span><span class="live" data-for="phone"></span></label>
        <label class="field"><span>Password</span><span class="prefix-wrap pw-wrap"><input class="input" name="password" type="password" autocomplete="new-password" placeholder="Create a password" /><button type="button" class="pw-eye" aria-label="Show password">Show</button></span><span class="live" data-for="password"></span></label>
        <label class="check"><input type="checkbox" name="agree" /> <span>I agree to the PayDuo terms and privacy policy</span></label>
        <button class="btn btn-volt btn-block" type="submit" disabled>Create account</button>
      </form>
      <p class="muted center">Already have an account? <a href="/login" data-link class="link-btn">Log in</a></p></div>`;
    const f = $('#f');
    const live = (n) => $(`.live[data-for="${n}"]`);
    const ok = { name: false, username: false, phone: false, password: false };
    const phoneDigits = () => f.phone.value.replace(/\D/g, '').replace(/^234/, '').replace(/^0/, '');
    const refresh = () => (f.querySelector('[type=submit]').disabled = !(Object.values(ok).every(Boolean) && f.agree.checked));
    const show = (n, html, cls = '') => { const el = live(n); el.innerHTML = html; el.className = 'live show ' + cls; };

    f.name.addEventListener('input', () => {
      const v = f.name.value.trim();
      ok.name = v.length >= 2;
      show('name', `<ul class="rules">${tick(v.split(/\s+/).length >= 2, 'First and last name')}</ul>`);
      refresh();
    });
    let ut;
    f.username.addEventListener('input', () => {
      f.username.value = f.username.value.replace(/^@/, '').toLowerCase().replace(/[^a-z0-9_]/g, '');
      const v = f.username.value;
      ok.username = false;
      refresh();
      if (!v) return show('username', '');
      if (v.length < 3) return show('username', `<ul class="rules">${tick(false, 'At least 3 letters or numbers')}</ul>`);
      show('username', '<span class="muted small">Checking\u2026</span>');
      clearTimeout(ut);
      ut = setTimeout(async () => {
        const r = await api('GET', '/api/signup/check?username=' + encodeURIComponent(v), undefined, { wallet: false }).catch(() => null);
        if (!r || r.username !== f.username.value) return;
        ok.username = r.valid && r.available;
        show('username', ok.username ? `<span class="good">${UI.icons.check} @${esc(v)} is free</span>` : `<span class="bad-text">@${esc(v)} is taken. Try another.</span>`);
        refresh();
      }, 350);
    });
    f.phone.addEventListener('input', () => {
      const d = phoneDigits();
      ok.phone = /^[789][01]\d{8}$/.test(d);
      show('phone', ok.phone ? `<span class="good">${UI.icons.check} For payment alerts only. Never shown to others.</span>` : `<ul class="rules">${tick(false, '10 digits, like 803 123 4567')}</ul>`);
      refresh();
    });
    f.password.addEventListener('input', () => {
      const v = f.password.value;
      const rules = [[v.length >= 8, 'At least 8 characters'], [/[a-z]/i.test(v), 'A letter'], [/\d/.test(v), 'A number']];
      ok.password = rules.every((r) => r[0]);
      const score = rules.filter((r) => r[0]).length + (v.length >= 12 ? 1 : 0) + (/[^a-z0-9]/i.test(v) ? 1 : 0);
      const word = ['Too weak', 'Weak', 'Okay', 'Good', 'Strong', 'Very strong'][score];
      show('password', `<div class="strength s${score}"><i></i><i></i><i></i><i></i><i></i><span>${word}</span></div><ul class="rules">${rules.map((r) => tick(...r)).join('')}</ul>`);
      refresh();
    });
    $('.pw-eye').addEventListener('click', (e) => {
      const showIt = f.password.type === 'password';
      f.password.type = showIt ? 'text' : 'password';
      e.currentTarget.textContent = showIt ? 'Hide' : 'Show';
      e.currentTarget.setAttribute('aria-label', showIt ? 'Hide password' : 'Show password');
    });
    f.agree.addEventListener('change', refresh);
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(f.querySelector('[type=submit]'), async () => {
        const r = await api('POST', '/api/signup', { name: f.name.value, username: f.username.value, phone: '0' + phoneDigits(), password: f.password.value, agree: f.agree.checked }, { wallet: false });
        state.walletKey = r.walletKey;
        state.me = r.wallet;
        store.set('walletKey', r.walletKey);
        store.set('me', JSON.stringify(r.wallet));
        UI.sound.success();
        go('/pin?new=1', true);
      });
    });
  }

  // ---------- Transaction PIN: create (after sign-up) or change ----------

  async function viewPin() {
    const view = $('#view');
    const fresh = new URLSearchParams(location.search).get('new');
    const w = await api('GET', '/api/wallet');
    state.me = w.wallet;
    store.set('me', JSON.stringify(w.wallet));
    const changing = w.wallet.pinSet;
    const steps = changing ? ['current', 'new', 'again'] : ['new', 'again'];
    const words = { current: ['Enter your current PIN', 'To change it, first confirm the one you have.'], new: [changing ? 'Choose a new PIN' : 'Create your transaction PIN', 'You\u2019ll enter it to approve every payment. Keep it different from your password.'], again: ['Enter it again', 'Just to be sure.'] };
    let at = 0;
    const got = {};
    let pin = '';
    const draw = (err = '') => {
      const [h, sub] = words[steps[at]];
      view.innerHTML = `<div class="narrow pin-page">
        ${fresh ? `<p class="wz-step">Account created \u2713 \u00b7 last step</p>` : back('/me', 'Back to profile')}
        <div class="pin-lock big">${UI.art.lockBig({ size: 6 })}</div>
        <h1>${h}</h1><p class="muted">${sub}</p>
        <div class="pin-dots ${err ? 'shake' : ''}" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<i class="${i < pin.length ? 'on' : ''}"></i>`).join('')}</div>
        <p class="pin-err" role="alert">${esc(err)}</p>
        <input class="pin-hidden" type="password" inputmode="numeric" maxlength="4" aria-label="4-digit PIN" autocomplete="off" />
        <div class="keypad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '', 0, '\u232b'].map((k) => k === '' ? '<span></span>' : `<button type="button" data-k="${k}">${k}</button>`).join('')}</div>
      </div>`;
      $$('[data-k]').forEach((b) => b.addEventListener('click', () => { UI.sound.tap(); press(b.dataset.k); }));
      const inp = $('.pin-hidden');
      inp.addEventListener('input', () => { pin = inp.value.replace(/\D/g, '').slice(0, 4); if (pin.length === 4) next(); else draw(); });
      document.onkeydown = (e) => { if (!$('.pin-page')) { document.onkeydown = null; return; } if (/^\d$/.test(e.key)) press(e.key); if (e.key === 'Backspace') press('\u232b'); };
    };
    const press = (k) => {
      if (k === '\u232b') pin = pin.slice(0, -1);
      else if (pin.length < 4) pin += k;
      if (pin.length === 4) next(); else draw();
    };
    const next = async () => {
      const step = steps[at];
      got[step] = pin;
      pin = '';
      if (step === 'new' && (/^(\d)\1{3}$/.test(got.new) || ['1234', '4321', '0000', '1212'].includes(got.new))) { UI.sound.error(); return draw('That PIN is too easy to guess. Pick another.'); }
      if (step === 'again' && got.again !== got.new) { at = steps.indexOf('new'); UI.sound.error(); return draw('The PINs didn\u2019t match. Start again.'); }
      if (step !== 'again') { at++; return draw(); }
      try {
        const r = await api('POST', '/api/wallet/pin', { pin: got.new, currentPin: got.current });
        state.me = r.wallet;
        store.set('me', JSON.stringify(r.wallet));
        document.onkeydown = null;
        UI.sound.success();
        toast(changing ? 'PIN changed' : 'PIN set. Your account is ready.');
        go(fresh ? '/' : '/me', true);
      } catch (e) {
        at = 0;
        UI.sound.error();
        draw(e.message);
      }
    };
    draw();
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
      ${state.me && state.me.accountNo ? `<button type="button" class="acct-chip" id="acctCopy" aria-label="Copy your account number">Account no. <b class="num">${acct(state.me.accountNo)}</b> <span>Copy</span></button>` : ''}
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
      <span class="row-amt">${usd(o.priceCkb) ? `<span class="num">${usd(o.priceCkb)}</span><span class="row-sub">${fmt(o.priceCkb)} CKB</span>` : `<span class="num">${fmt(o.priceCkb)}</span> CKB`}</span>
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
        <div class="setup-art">${UI.art.wallet({ size: 8 })}</div>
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
      <div class="setup-art ${failed ? '' : 'bob'}">${UI.art.wallet({ size: 8 })}</div>
      <h1>${failed ? 'Setup stopped' : 'Activating your wallet'}</h1>
      <p class="muted">${failed ? esc(setup.error || 'Something went wrong.') : (setup.prewarmed ? 'This takes a few seconds.' : 'This usually takes 2 to 5 minutes, while the CKB blockchain confirms your new wallet. You can leave this page and come back.')}</p>
      <ol class="setup-steps">${steps.map(([k, label], i) => `<li class="${i < at ? 'ok' : i === at ? 'now' : ''}">${label}${i === at ? ' <span class="spin" aria-hidden="true"></span>' : ''}</li>`).join('')}</ol>
      ${failed ? '<button class="btn btn-volt btn-block" id="retry">Try again</button>' : ''}
    </section>`;
  }

  // ---------- Wallet dashboard ----------

  function balanceCard(b) {
    const money = (ckb) => (usd(0) ? usd(ckb) : `${fmt(ckb)} CKB`);
    return `<section class="balance bal-card" aria-label="Your balance">
      <div class="bal-top"><p class="balance-label">Total balance</p><span class="bal-live"><i></i>Fiber wallet \u00b7 live</span></div>
      <p class="balance-amount"><span class="num">${money(b.availableCkb)}</span></p>
      <p class="balance-ckb"><span class="num">${fmt(b.availableCkb)}</span> CKB</p>
      ${state.me && state.me.accountNo ? `<button type="button" class="acct-chip" id="acctCopy" aria-label="Copy your account number">Account no. <b class="num">${acct(state.me.accountNo)}</b> <span>Copy</span></button>` : ''}
      <dl class="bal-strip">
        <div><dt>Ready to use</dt><dd class="num">${fmt(b.availableCkb)} CKB</dd></div>
        <div><dt>Locked in your deals</dt><dd class="num">${fmt(b.lockedInDealsCkb || 0)} CKB</dd></div>
        <div><dt>Coming to you</dt><dd class="num">${fmt(b.incomingHeldCkb || 0)} CKB</dd></div>
      </dl>
    </section>`;
  }

  function dayLabel(t) {
    const d = new Date(t);
    const today = new Date();
    const y = new Date(Date.now() - 864e5);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' });
  }

  function homeDashboard(w, orders, act, needs) {
    const b = w.balance;
    const month = Date.now() - 30 * 864e5;
    const recent = act.filter((e) => e.at >= month && e.status !== 'expired');
    const sum = (dir) => recent.filter((e) => e.direction === dir && e.amountCkb).reduce((t, e) => t + Number(e.amountCkb), 0);
    const open = orders.filter((o) => ['proposed', 'awaiting_deposit', 'active'].includes(o.status));
    const doneDeals = orders.filter((o) => o.status === 'completed').length;
    const stat = (label, val, sub, cls = '') => `<div class="stat-tile ${cls}"><span>${label}</span><b class="num">${val}</b><small>${sub}</small></div>`;

    // Transactions, grouped by day
    let lastDay = '';
    const txRows = act.slice(0, 8).map((e, i) => {
      const day = e.at ? dayLabel(e.at) : '';
      const head = day !== lastDay ? `<li class="day-head">${day}</li>` : '';
      lastDay = day;
      const time = e.at ? new Date(e.at).toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit' }) : '';
      const row = activityRow(e).replace('<span class="row-sub">', `<span class="row-sub">${time}${time ? ' \u00b7 ' : ''}`);
      return head.replace('class="day-head"', `class="day-head${i >= 4 ? ' hide-sm' : ''}"`) + (i >= 4 ? row.replace('<li class="row">', '<li class="row hide-sm">') : row);
    }).join('');

    return `<div class="wide dash">${topbar()}
      <div class="dash-grid">
        <div class="dash-main">
          ${balanceCard(b)}
          <div class="actions">
            <a class="action" href="/add" data-link><span class="action-dot">${icons.add}</span>Add</a>
            <a class="action" href="/send" data-link><span class="action-dot">${icons.send}</span>Send</a>
            <a class="action" href="/receive" data-link><span class="action-dot">${icons.receive}</span>Receive</a>
            <a class="action" href="/withdraw" data-link><span class="action-dot">${icons.out}</span>Withdraw</a>
          </div>
          <div class="stat-row hide-sm">
            ${stat('Money in', (sum('in') ? '+' : '') + fmt(sum('in')), 'CKB \u00b7 last 30 days', 'in')}
            ${stat('Money out', (sum('out') ? '\u2212' : '') + fmt(sum('out')), 'CKB \u00b7 last 30 days')}
            ${stat('Safe deals', open.length, `${doneDeals} completed`)}
          </div>
          ${needs.length ? `<section class="panel needs"><div class="section-head"><h2 class="section-title">Needs you</h2><a href="/deals" data-link>All deals</a></div><ul class="list">${needs.slice(0, 3).map(dealRow).join('')}</ul></section>` : ''}
          <section class="panel fiber-panel hide-sm">
            <div class="fp-ico">${UI.icons.activity}</div>
            <div><b>Connected to the Fiber Network</b><p class="muted small">${b.openChannels || 0} payment channel${b.openChannels === 1 ? '' : 's'} open \u00b7 you can receive up to <span class="num">${fmt(b.canReceiveCkb || 0)}</span> CKB instantly</p></div>
          </section>
        </div>
        <div class="dash-side">
          <section class="panel"><div class="section-head"><h2 class="section-title">Transactions</h2>${act.length ? '<a href="/activity" data-link>See all</a>' : ''}</div>
            ${act.length ? `<ul class="list tx-list">${txRows}</ul>` : `<div class="empty-art flat">${UI.art.coins({ size: 6 })}<p><b>No money moves yet</b></p><p class="muted">Add money or start a safe deal to see it here.</p><a href="/add" data-link class="btn btn-ghost">Add money</a></div>`}
          </section>
          <section class="panel hide-sm"><div class="section-head"><h2 class="section-title">Open deals</h2><a href="/new" data-link>+ New deal</a></div>
            ${open.length ? `<ul class="list">${open.slice(0, 4).map(dealRow).join('')}</ul>` : `<p class="muted small" style="padding:6px 0 4px">No open deals. Selling something? <a href="/new" data-link class="link-btn">Start a safe deal</a> and the buyer's money is held until they get it.</p>`}
          </section>
        </div>
      </div>
    </div>`;
  }


  // ---------- Landing page (logged-out visitors) ----------

  const PHOTOS = {
    seller: { id: 'photo-1575303093127-18b3c4ef8c41', alt: 'A trader in a Lagos market holding fresh tomatoes', by: 'Omotayo Tajudeen', user: 'omotayo_ty', page: 'zlZnNIS7eDk' },
    buyer: { id: 'photo-1739271933163-8dcc7c8e8a3e', alt: 'A woman smiling at her phone', by: 'Ninthgrid', user: 'ninthgrid_', page: 'aCAxMbGlr2A' },
    phone: { id: 'photo-1662988836971-aefba0a7907a', alt: 'A man in Lagos checking his phone', by: 'Ben Iwara', user: '1hundredimages', page: 'Vx6F1COGoXM' },
    parcel: { id: 'photo-1638045420324-e431122074c2', alt: 'A man carrying a parcel down a city street', by: 'Luke Minnaar', user: 'lukeminnaar', page: 'xwbCZN4S9oA' },
    tailor: { id: 'photo-1796673353274-a4687d06fa7e', alt: 'A tailor in Nigeria at his sewing machine', by: 'Nasiru Othman', user: 'othmanspixel', page: 'iVuCh933dHw' },
    market: { id: 'photo-1734255026082-82fdc81991f0', alt: 'Tomato and pepper sellers at Bodija Market, Ibadan', by: 'Tunde Buremo', user: 'tundeburemo', page: 'cnVn4Gg4b00' },
  };
  const UTM = 'utm_source=payduo&utm_medium=referral';
  const photo = (k, w = 900) => `<img src="https://images.unsplash.com/${PHOTOS[k].id}?auto=format&fit=crop&w=${w}&q=72" alt="${esc(PHOTOS[k].alt)}" loading="${k === 'seller' || k === 'buyer' ? 'eager' : 'lazy'}" decoding="async" />`;

  // Shared site footer (landing page and proof page).
  function siteFooter() {
    const yr = new Date().getFullYear();
    return `<footer class="site-foot">
      <div class="sf-top">
        <div class="sf-brand">
          <a href="/" data-link class="brand" aria-label="PayDuo home"><span class="brand-mark">${UI.art.shield({ size: 2 })}</span><span class="brand-word">PAYDUO</span></a>
          <p>Safe deals between strangers. Agree the terms, lock the money on Fiber, release it when the deal is done.</p>
          <p class="sf-net"><span class="dot"></span> Running on the CKB testnet</p>
        </div>
        <nav class="sf-col" aria-label="Product"><h4>Product</h4>
          <a href="/signup" data-link>Open a wallet</a><a href="/login" data-link>Log in</a><a href="/new" data-link>Start a safe deal</a><a href="/own">Keep my own keys</a></nav>
        <nav class="sf-col" aria-label="Trust"><h4>Check our work</h4>
          <a href="/proof" data-link>Live proof</a><a href="/#keys">Who holds the key</a><a href="/#how">How a deal works</a><a href="/u/tolucouture" data-link>A seller\u2019s record</a></nav>
        <nav class="sf-col" aria-label="Built on"><h4>Built on</h4>
          <a href="https://github.com/nervosnetwork/fiber" target="_blank" rel="noopener">Fiber Network</a><a href="https://www.nervos.org" target="_blank" rel="noopener">Nervos CKB</a><a href="https://pudge.explorer.nervos.org" target="_blank" rel="noopener">CKB testnet explorer</a></nav>
      </div>
      <div class="sf-note">
        <p><b>Testnet only.</b> Wallets, locks, releases and refunds are real Fiber payments, but the CKB here has no value. Bank transfer and card top-ups are simulated until we have a bank partner. PayDuo is not trustless: <a href="/proof" data-link>here\u2019s exactly what you trust us for</a>.</p>
      </div>
      <div class="sf-bottom">
        <span>\u00a9 ${yr} PayDuo \u00b7 Built for the Fiber Network \u201cShow Me the Use Case\u201d hackathon</span>
        <span class="credits">Photos: <a href="https://unsplash.com/?${UTM}" target="_blank" rel="noopener">Unsplash</a> \u00b7 ${Object.values(PHOTOS).map((p) => `<a href="https://unsplash.com/@${p.user}?${UTM}" target="_blank" rel="noopener">${esc(p.by)}</a>`).join(', ')}</span>
      </div>
    </footer>`;
  }

  async function viewLanding() {
    const view = $('#view');
    document.body.classList.add('landing-on');
    let demos = [];
    try { demos = await api('GET', '/api/demo-accounts', undefined, { wallet: false }); } catch { /* none */ }
    const demo = (role) => demos.find((d) => (role === 'seller' ? /tolu/i : /ada/i).test(d.username + d.name));
    const seller = demo('seller');
    const buyer = demo('buyer');

    view.innerHTML = `<div class="land l3">
      <header class="land-top">
        <a href="/" data-link class="brand" aria-label="PayDuo home"><span class="brand-mark">${UI.art.shield({ size: 3 })}</span><span class="brand-word">PAYDUO</span></a>
        <nav class="land-nav"><a href="#who">Who it's for</a><a href="#how">How it works</a><a href="#faq">Questions</a><a href="/proof" data-link>Proof</a>${seller || buyer ? '<a href="#try">Try it</a>' : ''}</nav>
        <div class="land-auth"><a href="/login" data-link class="btn btn-ghost btn-sm">Log in</a><a href="/signup" data-link class="btn btn-volt btn-sm">Create account</a></div>
      </header>

      <section class="x-hero">
        <div class="x-copy">
          <p class="hero-kicker">Payment protection for online deals</p>
          <h1 class="x-h1">We hold the money <span>until the deal is done.</span></h1>
          <p class="x-sub">The buyer pays into a lock. The seller sees it\u2019s real and delivers. The money is released when the buyer confirms, or refunded if the deal falls through.</p>
          <div class="hero-cta">
            <a href="/signup" data-link class="btn btn-volt">Open a free wallet</a>
            ${seller || buyer ? '<a href="#try" class="btn btn-ghost">Try a demo deal</a>' : '<a href="/proof" data-link class="btn btn-ghost">See the live proof</a>'}
          </div>
          <ul class="x-trust">
            <li>${UI.icons.check}Real payments on Fiber Network</li>
            <li>${UI.icons.check}Refund if it never arrives</li>
            <li>${UI.icons.check}No card chargebacks</li>
          </ul>
        </div>
        <div class="x-visual" aria-hidden="true">
          <div class="x-phone x-back"><img src="/img/app-wallet.jpg" alt=""></div>
          <div class="x-phone x-front"><img src="/img/app-deal.jpg" alt=""></div>
          <div class="x-chip c1"><span class="i">${UI.icons.lock}</span><span><b>\u20a6199,390 locked</b><small>Held on Fiber until delivery</small></span></div>
          <div class="x-chip c2"><span class="i ok">${UI.icons.check}</span><span><b>Released to Tolu</b><small>Paid in about a second</small></span></div>
          <div class="x-chip c3"><span class="i">${UI.icons.back}</span><span><b>Not shipped in 4 days?</b><small>Refunded automatically</small></span></div>
        </div>
      </section>

      <section class="x-sec" id="who">
        <div class="x-head"><h2>Who PayDuo protects</h2><p>Three everyday deals where someone usually loses money.</p></div>
        <div class="x-uses">
          <article class="x-use"><div class="x-use-img">${photo('buyer', 700)}</div><div class="x-use-body"><span class="x-tag">Buyers</span><h3>Buying from an online vendor</h3><p>Your money waits until the item arrives. If it never comes, you get it back.</p></div></article>
          <article class="x-use"><div class="x-use-img">${photo('market', 700)}</div><div class="x-use-body"><span class="x-tag">Sellers</span><h3>Selling to visitors from abroad</h3><p>They pay into a lock, not a card. No chargeback after they fly home.</p></div></article>
          <article class="x-use"><div class="x-use-img">${photo('phone', 700)}</div><div class="x-use-body"><span class="x-tag">Freelancers</span><h3>Working for clients you\u2019ve never met</h3><p>The client locks your fee before you start. You\u2019re paid when you deliver.</p></div></article>
        </div>
      </section>

      <section class="x-sec" id="how">
        <div class="x-head"><h2>How a deal works</h2><p>Four steps. Both sides see every one.</p></div>
        <ol class="x-steps">
          <li><span class="n">1</span><h3>Agree</h3><p>The seller sets the price and rules. The buyer agrees to those exact terms.</p><span class="x-ui">Terms ID 0x5059\u2026 \u2713</span></li>
          <li><span class="n">2</span><h3>Lock</h3><p>The buyer pays. The money leaves them but nobody can take it yet.</p><span class="x-ui">Hold invoice \u00b7 held</span></li>
          <li><span class="n">3</span><h3>Deliver</h3><p>The seller ships or hands over the work, with tracking or files.</p><span class="x-ui">Tracking GIG 48213</span></li>
          <li><span class="n">4</span><h3>Release</h3><p>The buyer confirms and the seller is paid. Or it\u2019s refunded.</p><span class="x-ui ok">Paid in ~1 second</span></li>
        </ol>
      </section>


      <section class="land-sec keys" id="keys">
        <div class="keys-copy">
          <h2>Who holds the key</h2>
          <p>Locked money is released by a secret. When you pay in the app, <b>your phone makes that secret</b> and splits it into three shares. Any two can open the lock; one alone can\u2019t.</p>
          <ul class="keys-list">
            <li><b>PayDuo alone</b> can only refund you, never pay the seller.</li>
            <li><b>The seller alone</b> can\u2019t take the money.</li>
            <li><b>You</b> release with one tap when the item arrives.</li>
            <li><b>The seller + PayDuo</b> can release only after proven delivery and a quiet check window, or a reviewer\u2019s decision.</li>
          </ul>
        </div>
        <div class="keys-art" aria-hidden="true">
          <div class="kshare k1"><span>Share 1</span><b>Buyer\u2019s phone</b></div>
          <div class="kshare k2"><span>Share 2</span><b>PayDuo</b></div>
          <div class="kshare k3"><span>Share 3</span><b>Seller\u2019s phone</b><em>encrypted on the buyer\u2019s phone</em></div>
          <div class="klock">${UI.art.lockBig({ size: 4 })}<span>any 2 of 3</span></div>
        </div>
      </section>

      <section class="land-sec" id="ways">
        <h2>Three ways to pay</h2>
        <div class="ways">
          <article class="way"><div class="way-bar"><i class="free" style="--w:30%"></i><i class="lock" style="--w:70%"></i></div><h3>Deposit, then the rest</h3><p>Pay a part now so the seller can start. The rest stays locked until delivery.</p><span class="muted small">Tailoring, furniture, cakes</span></article>
          <article class="way"><div class="way-bar"><i class="lock" style="--w:100%"></i></div><h3>Lock it all</h3><p>The full price is held until you confirm the item arrived as described.</p><span class="muted small">Online orders and deliveries</span></article>
          <article class="way"><div class="way-bar"><i class="free" style="--w:20%"></i><i class="lock" style="--w:30%"></i><i class="lock dim" style="--w:50%"></i></div><h3>Pay in stages</h3><p>Draft, approval, final: each part is locked and released on its own.</p><span class="muted small">Freelance and building work</span></article>
        </div>
        <p class="ways-foot">Pay from your wallet, by account number, QR code or bank transfer. Prices show in your currency: naira, dollars, pounds, cedis and more.</p>
      </section>


      <section class="x-sec x-center" id="faq">
        <div class="x-head"><h2>Questions</h2><p>The short answers.</p></div>
        <div class="x-faq">
          <details open><summary>Do I need to know anything about crypto?</summary><p>No. You see prices in naira or your own currency. The payment moves on Fiber Network behind the scenes.</p></details>
          <details><summary>What if the seller never ships?</summary><p>If there\u2019s no tracking by the deadline, the money goes back to you automatically. Nobody has to approve it.</p></details>
          <details><summary>What if something is wrong with the item?</summary><p>Report it with photos. The money stays locked until a reviewer decides: refund, pay the seller, or split.</p></details>
          <details><summary>Is this real money?</summary><p>Not yet. It runs on the CKB testnet, so the money has no value. Bank transfer is simulated until we have a licensed partner.</p></details>
        </div>
      </section>

      ${seller || buyer ? `<section class="x-cta" id="try">
        <div class="x-cta-copy">
          <span class="x-tag">No sign-up needed</span>
          <h2>Try a real deal<br><span>in one tap.</span></h2>
          <p>Open two windows. Be Tolu, the tailor, in one and Ada, his customer, in the other. Lock the money, ship the dress, release it, and watch it move on Fiber.</p>
          <div class="x-cta-btns">
            ${seller ? `<button class="btn btn-volt" data-demo="${esc(seller.username)}" data-p="${esc(seller.password)}">Try as Tolu, the seller</button>` : ''}
            ${buyer ? `<button class="btn btn-ghost" data-demo="${esc(buyer.username)}" data-p="${esc(buyer.password)}">Try as Ada, the buyer</button>` : ''}
          </div>
          <p class="x-cta-note">Demo PINs: ${[seller && `Tolu ${esc(seller.pin)}`, buyer && `Ada ${esc(buyer.pin)}`].filter(Boolean).join(' \u00b7 ')} \u00b7 <a href="/own">Run your own Fiber wallet</a> \u00b7 <a href="/review" data-link>Decide a dispute</a></p>
        </div>
        <div class="x-cta-art">
          <div class="x-cta-photo">${photo('tailor', 1100)}</div>
          <div class="x-chip ca"><span class="i">${UI.icons.lock}</span><span><b>Dress balance locked</b><small>Tolu can start sewing safely</small></span></div>
          <div class="x-chip cb"><span class="i ok">${UI.icons.check}</span><span><b>Paid on delivery</b><small>No chargeback, no chasing</small></span></div>
        </div>
      </section>` : ''}
    </div>
    ${siteFooter()}`;

    $$('[data-demo]').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      const r = await api('POST', '/api/login', { username: b.dataset.demo, password: b.dataset.p }, { wallet: false });
      state.walletKey = r.walletKey;
      state.me = r.wallet;
      store.set('walletKey', r.walletKey);
      store.set('me', JSON.stringify(r.wallet));
      go(r.wallet.pinSet === false ? '/pin?new=1' : '/', true);
    })));
    $$('a[href^="#"], a[href^="/#"]').forEach((a) => a.addEventListener('click', (e) => {
      const t = document.querySelector(a.getAttribute('href').replace(/^\//, ''));
      if (!t) return;
      e.preventDefault();
      t.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }));
    const ways = $('.ways');
    if (ways && 'IntersectionObserver' in window) {
      const io = new IntersectionObserver((es) => es.forEach((en) => { if (en.isIntersecting) { ways.classList.add('in'); io.disconnect(); } }), { threshold: 0.35 });
      io.observe(ways);
    } else if (ways) ways.classList.add('in');

    // Live numbers from the hub (the same data the proof page shows).
    api('GET', '/api/proof', undefined, { wallet: false }).then((p) => {
      const rules = (p.invariants || []).filter((r) => r.ok).length;
      const set = (id, v) => { const x = $(id); if (x) x.textContent = v; };
      set('#st-w', p.wallets ?? 0); set('#st-r', p.holds ? p.holds.released : 0); set('#st-f', p.holds ? p.holds.refunded : 0); set('#st-m', `${rules}/${(p.invariants || []).length}`);
      const el = $('#liveText');
      if (!el) return;
      const bits = [
        p.hub ? `Fiber hub online (fnn ${esc(p.hub.version)})` : 'Fiber hub offline',
        `${p.wallets ?? 0} wallet${p.wallets === 1 ? '' : 's'}`,
        `${p.holds ? p.holds.released : 0} lock${p.holds && p.holds.released === 1 ? '' : 's'} released`,
        `${p.holds ? p.holds.refunded : 0} refunded`,
        `${rules} of ${(p.invariants || []).length} money rules passing`,
      ];
      el.innerHTML = bits.map((b) => `<span class="lb-i">${b}</span>`).join('');
    }).catch(() => { const el = $('#liveText'); if (el) el.textContent = 'Live proof from our Fiber hub'; });
  }

  // ---------- Proof page (public) ----------

  async function viewProof() {
    const view = $('#view');
    document.body.classList.add('landing-on');
    const mine = new URLSearchParams(location.search).get('deal');
    view.innerHTML = '<div class="land"><p class="muted">Asking the PayDuo Fiber hub…</p></div>';
    const p = await api('GET', '/api/proof', undefined, { wallet: false });
    const tx = (h) => `<a href="https://pudge.explorer.nervos.org/transaction/${esc(h)}" target="_blank" rel="noopener" class="num">${esc(h.slice(0, 10))}…${esc(h.slice(-6))}</a>`;
    const short = (h) => `<span class="num" title="${esc(h)}">${esc(String(h).slice(0, 10))}…${esc(String(h).slice(-6))}</span>`;
    const when = (t) => (t ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
    const gap = (a, b) => { if (!a || !b) return ''; const s = Math.max(0, Math.round((b - a) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; };
    const chans = (p.hub && p.hub.channels) || [];
    const inv = p.invariants || [];
    const allOk = inv.length && inv.every((r) => r.ok);
    const timeline = (l) => {
      const steps = [];
      if (l.kind === 'deposit') return `<span class="muted small">Plain invoice, paid straight through ${when(l.at)}</span>`;
      if (l.createdAt) steps.push(`<span><code>new_invoice</code> ${when(l.createdAt)}</span>`);
      if (l.receivedAt) steps.push(`<span><code>send_payment</code> → held${l.createdAt ? ` after ${gap(l.createdAt, l.receivedAt)}` : ''}</span>`);
      if (l.settledAt) steps.push(`<span><code>settle_invoice</code>${l.settleMs != null ? ` in ${l.settleMs} ms` : ''}${l.receivedAt ? `, ${gap(l.receivedAt, l.settledAt)} after locking` : ''}</span>`);
      if (l.cancelledAt) steps.push(`<span><code>cancel_invoice</code>${l.cancelMs != null ? ` in ${l.cancelMs} ms` : ''}</span>`);
      return `<div class="tl">${steps.join('<i>›</i>')}</div>`;
    };
    // The buyer's and seller's Fiber channels at three moments, read from their nodes by list_channels.
    const chanTable = (l) => {
      const c = l.channels;
      if (!c || !c.beforePay) return '';
      const n = (x) => (x == null ? '\u2014' : Number(x).toLocaleString(undefined, { maximumFractionDigits: 2 }));
      const delta = (a, b) => { if (a == null || b == null) return ''; const d = Math.round((b - a) * 100) / 100; return d ? ` <em class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : ''}${n(d)}</em>` : ''; };
      const cols = [['Before paying', c.beforePay], ['While locked', c.held], [l.status === 'Cancelled' ? 'After refund' : 'After release', c.after]];
      const row = (who, k, lbl) => `<tr><th>${who} \u00b7 ${lbl}</th>${cols.map(([, v], i) => { const cur = v && v[who.toLowerCase()] ? v[who.toLowerCase()][k] : null; const prev = i ? (cols[i - 1][1] && cols[i - 1][1][who.toLowerCase()] ? cols[i - 1][1][who.toLowerCase()][k] : null) : null; return `<td class="num">${n(cur)}${i ? delta(prev, cur) : ''}</td>`; }).join('')}</tr>`;
      return `<div class="chan-wrap"><table class="chan"><thead><tr><th>Channel balance (CKB)</th>${cols.map(([h]) => `<th>${h}</th>`).join('')}</tr></thead><tbody>
        ${c.beforePay.buyer ? row('Buyer', 'spendableCkb', 'spendable') + row('Buyer', 'offeredHeldCkb', 'sent, in flight') : '<tr><th colspan="4" class="muted">Buyer paid from their own Fiber node: PayDuo can\u2019t read its channels</th></tr>'}
        ${row('Seller', 'receivedHeldCkb', 'arrived, held')}${row('Seller', 'spendableCkb', 'spendable')}
      </tbody></table><p class="muted small">Read from each node with <code>list_channels</code>. Other deals on the same channels can move these numbers too; the changes show this payment.</p></div>`;
    };
    const label = (l) => (l.status === 'Paid' ? (l.kind === 'deposit' ? 'Deposit paid' : 'Released') : l.status === 'Cancelled' ? 'Refunded' : 'Locked now');
    view.innerHTML = `<div class="land proof-page">
      <header class="land-top"><a href="/" data-link class="brand" aria-label="PayDuo home"><span class="brand-mark">${UI.art.shield({ size: 2 })}</span><span class="brand-word">PAYDUO</span></a><div class="land-auth"><a href="/" data-link class="btn btn-ghost btn-sm">Back to PayDuo</a></div></header>
      <h1 class="proof-h">Live proof</h1>
      <p>Read from PayDuo's Fiber hub and deal engine on the CKB ${esc(p.network)} at ${esc(when(p.checkedAt))}. Nothing here is typed in by hand. No names, keys or secrets are shown.</p>
      ${p.hubError ? `<div class="empty">${esc(p.hubError)}</div>` : ''}
      <dl class="fiber-facts proof-facts">
        <div><dt>${esc(p.wallets ?? '—')}</dt><dd>wallets, each its own Fiber node${p.ownWallets ? ` (${p.ownWallets} running in users\u2019 browsers)` : ''}</dd></div>
        <div><dt>${chans.length}</dt><dd>payment channels on the hub</dd></div>
        <div><dt>${p.holds ? p.holds.released : 0}</dt><dd>locks released to sellers</dd></div>
        <div><dt>${p.holds ? p.holds.refunded : 0}</dt><dd>locks refunded to buyers</dd></div>
      </dl>

      <section class="land-sec"><h2>How a lock works</h2>
        <p>Every deal payment is a Fiber <b>hold invoice</b>. The money leaves the buyer, but nobody can take it without the secret behind its payment hash. PayDuo holds only one of three shares of that secret, so <b>PayDuo alone can refund, but never pay out</b>.</p>
        <ol class="hold-flow">
          <li><b>Lock created</b><code>new_invoice</code><span>The buyer's device makes the secret and splits it into 3 shares (any 2 rebuild it): one stays with the buyer, one goes to PayDuo, one is encrypted for the seller's device. The seller's node makes an invoice from the payment hash only.</span></li>
          <li><b>Buyer pays</b><code>send_payment</code><span>The payment travels to the seller's node and stops there, held. Status: <i>Received</i>.</span></li>
          <li class="ok"><b>Release</b><code>settle_invoice</code><span>The buyer reveals the secret, or (after proven delivery and a quiet check window, or a reviewer's decision) the seller's share + PayDuo's share rebuild it. Final.</span></li>
          <li class="refund"><b>Or refund</b><code>cancel_invoice</code><span>Deadline missed, deal cancelled, reviewer decides, or nobody can open the lock in time → the held payment unwinds to the buyer. No secret needed.</span></li>
        </ol>
      </section>

      <section class="land-sec"><h2>Money rules, checked now</h2>
        <p>${allOk ? 'Every rule holds across all deals on this server.' : 'Some rules are failing. They are shown in red.'} The same checks run in the automated tests.</p>
        <ul class="rules">${inv.map((r) => `<li class="${r.ok ? 'ok' : 'bad'}"><span class="rb">${r.ok ? '\u2713' : '\u2715'}</span><span>${esc(r.rule)}${r.ok ? '' : ` <b>${r.failing} failing</b>`}</span></li>`).join('')}</ul>
      </section>

      ${mine && p.dealsShown && p.dealsShown[mine.slice(0, 6)] ? (() => {
        const d = p.dealsShown[mine.slice(0, 6)];
        const ls = (p.recent || []).filter((l) => l.deal === mine.slice(0, 6));
        return `<section class="land-sec chainview"><h2>Deal ${esc(mine.slice(0, 6))}, end to end</h2>
          <ol class="e2e">
            <li class="${d.agreement ? 'ok' : ''}"><b>Agreement</b><span>${d.agreement ? `Fingerprint ${short(d.agreement)} ${d.agreementIntact ? '\u2713 terms unchanged' : '\u2715 terms changed'}` : 'Made before agreements were fingerprinted'}</span><span class="muted small">${d.sellerAgreed ? 'Seller agreed' : ''}${d.buyerAgreed ? ' \u00b7 buyer agreed' : ''}</span></li>
            ${ls.map((l) => `<li class="ok"><b>${l.kind === 'deposit' ? 'Deposit' : 'Hold invoice'}</b><span>${short(l.paymentHash)} \u00b7 ${esc(l.amountCkb)} CKB</span><span class="muted small">${label(l)} \u00b7 ${l.custody === 'split' ? `secret made on the buyer\u2019s device, split 2-of-3${l.sellerShareCheckedAt ? ' \u00b7 seller\u2019s share checked' : ''}` : 'secret made and kept by PayDuo'}${l.preimage ? ` \u00b7 <button class="link-btn small" data-chk="${esc(l.paymentHash)}" data-pre="${esc(l.preimage)}">check the secret</button>` : ''}</span>${chanTable(l)}</li>`).join('')}
            ${(d.decisions || []).map((x) => `<li><b>Decision</b><span>${esc(x.reviewer || 'Reviewer')} \u2192 ${esc(x.outcome)}</span></li>`).join('')}
            <li class="${d.recordOk ? 'ok' : 'bad'}"><b>Deal record</b><span>${d.recordEntries} entries ${d.recordOk ? '\u2713 every seal checks out' : '\u2715 broken'}</span><span class="muted small">Latest seal ${d.recordSeal ? short(d.recordSeal) : '\u2014'}</span></li>
          </ol></section>`;
      })() : ''}
      <section class="land-sec"><h2>Latest locked payments</h2>
        ${mine ? `<p>Your deal <b class="num">${esc(mine)}</b> is highlighted.</p>` : '<p>Each row is one Fiber invoice, with the calls that moved it and how long they took.</p>'}
        <div class="ptable-wrap"><table class="ptable"><thead><tr><th>Deal</th><th>Status</th><th>Amount</th><th>Secret held by</th><th>Payment hash</th><th>What happened</th></tr></thead><tbody>
        ${(p.recent || []).map((l) => `<tr class="${mine && l.deal === mine.slice(0, 6) ? 'mine' : ''}"><td class="num">${esc(l.deal)}</td><td>${label(l)}</td><td class="num">${esc(l.amountCkb)} CKB</td><td class="small">${l.kind === 'deposit' ? '\u2014' : l.custody === 'split' ? '<b class="real">Buyer\u2019s device</b> (2-of-3)' : 'PayDuo'}</td><td>${short(l.paymentHash)}</td><td>${timeline(l)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No locked payments yet</td></tr>'}
        </tbody></table></div>
      </section>

      ${p.hub ? `<section class="land-sec"><h2>The hub node</h2>
        <p>The hub routes payments between wallets. PayDuo runs it, so today every route passes through one operator we control (see below).</p>
        <table class="ptable"><tr><th>Fiber version</th><td>fnn ${esc(p.hub.version || '?')}</td></tr><tr><th>Node ID</th><td class="num wrap">${esc(p.hub.nodeId || '?')}</td></tr><tr><th>Connected peers</th><td>${esc(p.hub.peers)}</td></tr></table>
        ${p.hub.graphNodes ? `<p>The hub sees <b>${p.hub.graphNodes}</b> nodes in the public Fiber testnet graph. ${chans.some((c) => c.external) ? `It has <b>${chans.filter((c) => c.external).length}</b> channel${chans.filter((c) => c.external).length === 1 ? '' : 's'} with nodes PayDuo doesn\u2019t run, so PayDuo wallets can pay invoices from outside PayDuo, routed through them.` : 'It has no channel with an outside node yet.'}</p>` : ''}
        <div class="ptable-wrap"><table class="ptable"><thead><tr><th>State</th><th>With</th><th>Size</th><th>Funding transaction</th></tr></thead><tbody>
        ${chans.map((c) => `<tr><td>${/ready/i.test(c.state || '') ? 'Open' : esc((c.state || '').replace(/_/g, ' ').toLowerCase())}</td><td>${c.external ? `<b class="real">Outside node</b> <span class="num muted">${esc(c.peer || '')}\u2026</span>${c.public ? ' \u00b7 public' : ''}` : `<span class="muted">PayDuo wallet</span>`}</td><td class="num">${Number(c.capacityCkb).toLocaleString()} CKB</td><td>${c.fundingTx ? tx(c.fundingTx) : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No channels yet</td></tr>'}
        </tbody></table></div></section>` : ''}

      <section class="land-sec"><h2>What is real, and what isn't</h2>
        <div class="ptable-wrap"><table class="ptable"><thead><tr><th>Part</th><th>Status</th></tr></thead><tbody>
          <tr><td>Fiber nodes, channels, hold-invoice locks, releases, refunds</td><td><b class="real">Real</b> on the CKB testnet</td></tr>
          <tr><td>Wallet sends and receives, account numbers, payment links, QR</td><td><b class="real">Real</b> Fiber payments</td></tr>
          <tr><td>Starter CKB and channel funding</td><td><b class="real">Real</b> on-chain testnet transactions</td></tr>
          <tr><td>"Keep my own keys" wallet</td><td><b class="real">Real</b> Fiber node in the browser (fiber-js 0.10.1)</td></tr>
          <tr><td>Exchange rates</td><td><b class="real">Real</b>, live, refreshed every 12 hours</td></tr>
          <tr><td>Bank transfer in and out, card top-up</td><td><b class="sim">Simulated</b>: no bank partner yet</td></tr>
          <tr><td>The money</td><td><b class="sim">Testnet CKB</b>, no value</td></tr>
        </tbody></table></div>
        <h3>What this proof does not show</h3>
        <ul class="notes">
          <li><b>Mainnet.</b> Everything here is on the testnet.</li>
          <li><b>Independent operators.</b> The hub and the hosted wallets all run on PayDuo's server. Payments are hub-routed, not routed across other people's nodes.</li>
          <li><b>Non-custodial hosted wallets.</b> Normal PayDuo wallets keep their node key on our server (encrypted, master key in Azure Key Vault), so PayDuo could move that money. Only "Keep my own keys" wallets are outside our control.</li>
          <li><b>Real bank rails.</b> Naira in and out is simulated.</li>
        </ul>
      </section>
    </div>
    ${siteFooter()}`;
    $$('[data-chk]').forEach((b) => b.addEventListener('click', async () => {
      const ok = (await sha256Hex(b.dataset.pre)) === b.dataset.chk;
      b.outerHTML = `<span class="chip ${ok ? 'go' : 'bad'}">${ok ? 'sha256(secret) = payment hash \u2713' : 'does not match'}</span>`;
    }));
    const m = $('.chainview') || $('tr.mine');
    if (m) m.scrollIntoView({ block: 'start' });
  }


  // ---------- Keep my own keys: a Fiber node in this browser ----------
  // The node's keys are made here and saved in this browser only, locked with the user's own
  // password (PBKDF2 + AES-GCM). PayDuo's server never sees them, so it cannot move this money.

  const own = { fiber: null, info: null, gw: null };
  const hex = (u8) => '0x' + [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
  const unhex = (h) => new Uint8Array(h.replace(/^0x/, '').match(/../g).map((x) => parseInt(x, 16)));
  const ckbHex = (ckb) => '0x' + (BigInt(Math.round(ckb * 1e8))).toString(16);
  const hexCkb = (h) => Number(BigInt(h || '0x0')) / 1e8;
  const ownKeyName = () => `payduo.own.${state.me && state.me.id}`;

  async function passKey(password, salt) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function sealKeys(keys, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await passKey(password, salt), new TextEncoder().encode(JSON.stringify(keys))));
    return { v: 1, salt: hex(salt), iv: hex(iv), ct: hex(ct) };
  }
  async function openKeys(box, password) {
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(box.iv) }, await passKey(password, unhex(box.salt)), unhex(box.ct));
      return JSON.parse(new TextDecoder().decode(pt));
    } catch { throw new Error('That password doesn\u2019t open this wallet.'); }
  }

  async function startOwnNode(keys, say) {
    if (own.fiber) return own.info;
    own.gw = own.gw || await api('GET', '/api/own/gateway', undefined, { wallet: false });
    if (!own.gw.hubWss) throw new Error('Own wallets aren\u2019t switched on for this server yet.');
    say('Downloading the Fiber engine (about 16 MB, only the first time)…');
    const mod = await import('/vendor/fiber-js-0.10.1.js');
    const fiber = new mod.Fiber();
    let yaml = fiber.getDefaultConfig(own.gw.network === 'mainnet' ? 'mainnet' : 'testnet', own.gw.ckbRpc);
    // Browsers can only use websockets: drop the TCP bootnodes, listen nowhere, use PayDuo's hub over wss.
    yaml = yaml.replace(/listening_addr:.*\n/, 'listening_addr: "/ip4/127.0.0.1/tcp/8228"\n')
      .replace(/bootnode_addrs:\n(\s+-.*\n)+/, `bootnode_addrs:\n    - "${own.gw.hubWss}"\n`)
      .replace(/announce_listening_addr:.*\n/, 'announce_listening_addr: false\n');
    say('Starting your Fiber node in this browser…');
    await Promise.race([
      fiber.start(yaml, unhex(keys.fiber), unhex(keys.ckb), undefined, 'error', `/payduo-own-${state.me.id}`),
      new Promise((_, rej) => setTimeout(() => rej(new Error('it took too long to reach the CKB testnet. Check your connection and try again.')), 120000)),
    ]);
    own.fiber = fiber;
    window.__pdOwn = own; // for checking the node from the browser console
    own.info = await fiber.nodeInfo();
    api('POST', '/api/own/link', { pubkey: own.info.pubkey }).catch(() => {});
    return own.info;
  }

  async function ownChannels() {
    const r = await own.fiber.listChannels({});
    return r.channels || [];
  }

  async function viewOwn() {
    const view = $('#view');
    if (!window.crossOriginIsolated) {
      // The Fiber engine needs a cross-origin-isolated page: those headers only arrive on a full load.
      view.innerHTML = '<div class="narrow"><p class="muted">Opening your own wallet…</p></div>';
      if (!sessionStorage.getItem('pd.ownReload')) { sessionStorage.setItem('pd.ownReload', '1'); location.reload(); return; }
      sessionStorage.removeItem('pd.ownReload');
      view.innerHTML = `<div class="narrow">${back('/me', 'Back to profile')}<div class="empty">This browser can\u2019t run a Fiber node on this page. Try the latest Chrome, Edge or Firefox.</div></div>`;
      return;
    }
    sessionStorage.removeItem('pd.ownReload');
    const box = JSON.parse(store.get(ownKeyName()) || 'null');
    const head = `${back('/me', 'Back to profile')}<div class="page-head"><h1>Keep my own keys</h1>
      <p class="muted">This wallet is a Fiber node that runs inside this browser. Its keys are made here and never leave this device, so PayDuo can\u2019t move this money. Only you can.</p></div>`;
    if (own.fiber) return ownDashboard();
    view.innerHTML = `<div class="narrow own">${head}
      <div class="own-art">${UI.art.lockBig({ size: 6 })}</div>
      <form class="form" id="ownForm">
        <label class="field"><span>${box ? 'Your wallet password' : 'Make a password for this wallet'}</span>
          <input class="input" name="pw" type="password" minlength="8" autocomplete="${box ? 'current-password' : 'new-password'}" required placeholder="At least 8 characters" /></label>
        ${box ? '' : '<p class="muted small">This password locks your keys on this device. PayDuo can\u2019t reset it. You\u2019ll get a backup file to keep.</p>'}
        <button class="btn btn-volt btn-block" type="submit">${box ? 'Unlock my wallet' : 'Create my own wallet'}</button>
        <p class="muted small" id="ownSay" aria-live="polite"></p>
      </form>
      ${box ? `<p class="muted small center"><button type="button" class="link-btn" id="ownBackup">Download backup file</button> \u00b7 <button type="button" class="link-btn" id="ownReset">Forgot the password? Start a new wallet</button></p>` : ''}
    </div>`;
    const say = (t) => { $('#ownSay').textContent = t; };
    const form = $('#ownForm');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(form.querySelector('button[type=submit]'), async () => {
        const pw = form.pw.value;
        let keys;
        if (box) keys = await openKeys(box, pw);
        else {
          keys = { fiber: hex(crypto.getRandomValues(new Uint8Array(32))), ckb: hex(crypto.getRandomValues(new Uint8Array(32))) };
          const sealed = await sealKeys(keys, pw);
          store.set(ownKeyName(), JSON.stringify(sealed));
          downloadBackup(sealed);
        }
        try { await startOwnNode(keys, say); } catch (err) { say(''); throw new Error(`Your node didn\u2019t start: ${err.message || err}`); }
        ownDashboard();
      });
    });
    const b = $('#ownBackup');
    if (b) b.addEventListener('click', () => downloadBackup(box));
    const rs = $('#ownReset');
    if (rs) rs.addEventListener('click', () => {
      if (!confirm('Start a new wallet on this device? The old one can only be opened again with its backup file and password. Any money in it stays there.')) return;
      store.set(ownKeyName(), null);
      viewOwn();
    });
  }

  function downloadBackup(sealed) {
    const blob = new Blob([JSON.stringify({ app: 'PayDuo own wallet', wallet: state.me.handle, ...sealed }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `payduo-own-wallet-${String(state.me.handle).replace('@', '')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  async function ownDashboard() {
    const view = $('#view');
    const lockArgs = own.info.default_funding_lock_script && own.info.default_funding_lock_script.args;
    view.innerHTML = `<div class="narrow own">${back('/me', 'Back to profile')}
      <div class="page-head"><h1>My own wallet</h1><p class="muted">Running in this browser. Keep this tab open while you pay or get paid.</p></div>
      <div class="bal-card own-bal"><span class="muted small">Ready to spend on Fiber</span><b id="ownBal" class="num">…</b><span class="muted small" id="ownUsd"></span></div>
      <ol class="own-steps" id="ownSteps">
        <li data-s="node" class="ok"><span class="tick"></span><div><b>Your node is running</b><span class="muted small num wrap">${esc(own.info.pubkey)}</span></div></li>
        <li data-s="peer"><span class="tick"></span><div><b>Connected to PayDuo\u2019s Fiber hub</b><span class="muted small" data-m></span></div></li>
        <li data-s="fund"><span class="tick"></span><div><b>Test CKB on your own key</b><span class="muted small" data-m></span></div></li>
        <li data-s="chan"><span class="tick"></span><div><b>Payment channel open</b><span class="muted small" data-m></span></div></li>
      </ol>
      <div id="ownPay"></div>
      <p class="muted small">Your node ID and on-chain key belong to this browser only. To use this wallet on another device, keep the backup file and your password.</p>
    </div>`;
    const step = (s, ok, msg) => { const li = $(`#ownSteps [data-s="${s}"]`); if (!li) return; li.classList.toggle('ok', !!ok); if (msg !== undefined) li.querySelector('[data-m]').textContent = msg; };

    // 1. Peer with the hub
    try {
      const peers = await own.fiber.listPeers();
      if (!(peers.peers || []).some((p) => p.pubkey === own.gw.hubPubkey)) await own.fiber.connectPeer({ address: own.gw.hubWss });
      step('peer', true, 'Over a secure websocket');
    } catch (err) { step('peer', false, `Couldn\u2019t reach the hub yet: ${err.message || err}`); }

    // 2. Channel or funding
    const refresh = async () => {
      const chans = await ownChannels().catch(() => []);
      const ready = chans.filter((c) => /READY/i.test(c.state.state_name));
      const pending = chans.filter((c) => !/READY|CLOSED/i.test(c.state.state_name));
      const bal = ready.reduce((n, c) => n + hexCkb(c.local_balance), 0);
      $('#ownBal').textContent = `${bal.toLocaleString(undefined, { maximumFractionDigits: 2 })} CKB`;
      $('#ownUsd').textContent = usd(1) ? `About ${usd(bal)}` : '';
      if (ready.length) { step('fund', true, 'Done'); step('chan', true, `${ready.length} open with the PayDuo hub`); renderOwnPay(); return true; }
      if (pending.length) { step('fund', true, 'Done'); step('chan', false, 'Opening… the funding transaction is being confirmed on CKB (a minute or two)'); return false; }
      const onChain = lockArgs ? (await api('GET', `/api/own/balance?lockArgs=${lockArgs}`).catch(() => ({ ckb: 0 }))).ckb : 0;
      if (onChain >= own.gw.channelCkb + 100) {
        step('fund', true, `${Math.floor(onChain)} test CKB on your key`);
        step('chan', false, 'Opening a channel with the PayDuo hub…');
        await own.fiber.openChannel({ pubkey: own.gw.hubPubkey, funding_amount: ckbHex(own.gw.channelCkb), public: false }).catch((err) => step('chan', false, `Couldn\u2019t open yet: ${err.message || err}`));
        return false;
      }
      const li = $('#ownSteps [data-s="fund"] [data-m]');
      if (!li.dataset.asked) {
        li.dataset.asked = '1';
        li.innerHTML = `${onChain ? `${Math.floor(onChain)} CKB so far. ` : ''}<button type="button" class="btn btn-ghost btn-sm" id="ownFund">Get ${own.gw.starterCkb} free test CKB</button>`;
        $('#ownFund').addEventListener('click', (e) => busy(e.currentTarget, async () => {
          const r = await api('POST', '/api/own/fund', { lockArgs });
          li.textContent = `Sent ${r.ckb} test CKB to your own key. Waiting for the CKB testnet to confirm it…`;
        }));
      }
      return false;
    };
    await refresh();
    every(8000, () => refresh().catch(() => {}));
  }

  async function renderOwnPay() {
    const box = $('#ownPay');
    if (!box || box.dataset.done) return;
    box.dataset.done = '1';
    const orders = await api('GET', '/api/wallet/orders').catch(() => []);
    const due = [];
    for (const o of orders) {
      if (o.viewerRole !== 'buyer') continue;
      for (const st of o.stages || []) if (st.status === 'awaiting_payment') for (const l of st.locks || []) if (l.status === 'Open') due.push({ o, st, l });
    }
    box.innerHTML = `<h2 class="sec-h">Pay a deal from my own keys</h2>
      ${due.length ? due.map((d, i) => `<div class="row-card"><div><b>${esc(d.o.title)}</b><span class="muted small">${esc(d.st.title)} · ${esc(d.l.amountCkb)} CKB${usd(1) ? ` (${usd(d.l.amountCkb)})` : ''}</span></div><button class="btn btn-volt btn-sm" data-pay="${i}">Pay and lock</button></div>`).join('')
        : '<p class="muted">No deals are waiting for your payment. When a seller asks you to pay, it shows here.</p>'}
      <details class="own-more"><summary>Pay any Fiber invoice</summary>
        <form class="form" id="ownInv"><label class="field"><span>Invoice</span><input class="input" name="inv" placeholder="fibt…" required /></label><button class="btn btn-ghost" type="submit">Pay</button></form></details>`;
    const pay = async (invoice) => {
      // The seller's channel with the hub is private, so ask PayDuo for a route hint through the hub.
      let hop_hints;
      try {
        const parsed = await own.fiber.parseInvoice({ invoice });
        const attrs = (parsed.invoice && parsed.invoice.data && parsed.invoice.data.attrs) || [];
        const pa = attrs.find((a) => a.PayeePublicKey || a.payee_public_key) || {};
        const payee = pa.PayeePublicKey || pa.payee_public_key;
        if (payee) hop_hints = (await api('GET', `/api/own/hints?pubkey=${payee}`)).hints;
      } catch { /* pay without hints */ }
      let r;
      try {
        r = await own.fiber.sendPayment({ invoice, ...(hop_hints && hop_hints.length ? { hop_hints } : {}) });
      } catch (err) {
        // A brand-new private channel may not be in this node's map yet: give it the exact route,
        // this browser -> PayDuo hub -> seller, over the two channels we know.
        if (!/no path/i.test(String(err && err.message || err)) || !hop_hints || !hop_hints.length) throw err;
        const mine = ((await own.fiber.listChannels({})).channels || []).find((c) => c.pubkey === own.gw.hubPubkey && /READY/i.test(c.state.state_name));
        if (!mine) throw err;
        const parsed = await own.fiber.parseInvoice({ invoice });
        const pa = (parsed.invoice.data.attrs || []).find((a) => a.PayeePublicKey || a.payee_public_key) || {};
        const fd = (parsed.invoice.data.attrs || []).find((a) => a.FinalHtlcMinimumExpiryDelta || a.final_htlc_minimum_expiry_delta) || {};
        const route = await own.fiber.buildRouter({
          amount: parsed.invoice.amount,
          ...(fd.FinalHtlcMinimumExpiryDelta || fd.final_htlc_minimum_expiry_delta ? { final_tlc_expiry_delta: fd.FinalHtlcMinimumExpiryDelta || fd.final_htlc_minimum_expiry_delta } : {}),
          hops_info: [
            { pubkey: own.gw.hubPubkey, channel_outpoint: mine.channel_outpoint },
            { pubkey: pa.PayeePublicKey || pa.payee_public_key, channel_outpoint: hop_hints[0].channel_outpoint },
          ],
        });
        r = await own.fiber.sendPaymentWithRouter({ invoice, router: route.router_hops });
      }
      for (let i = 0; i < 20; i++) {
        const p = await own.fiber.getPayment({ payment_hash: r.payment_hash });
        if (p.status === 'Success' || p.status === 'Inflight' && i > 6) return p;
        if (p.status === 'Failed') throw new Error(p.failed_error || 'The payment failed.');
        await new Promise((res) => setTimeout(res, 1000));
      }
      return r;
    };
    $$('[data-pay]', box).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      const d = due[Number(b.dataset.pay)];
      await pay(d.l.invoiceAddress);
      toast('Paid from your own keys. The money is locked until you release it.');
      setTimeout(() => go(`/o/${d.o.id}`), 1500);
    })));
    $('#ownInv').addEventListener('submit', (e) => {
      e.preventDefault();
      busy(e.target.querySelector('button'), async () => { await pay(e.target.inv.value.trim()); toast('Paid.'); });
    });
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
      if (w.wallet && (!state.me || state.me.accountNo !== w.wallet.accountNo)) { state.me = w.wallet; store.set('me', JSON.stringify(w.wallet)); }
      const bal = Number(w.balance.availableCkb) || 0;
      if (draw.bal != null && bal > draw.bal + 1e-9) UI.sound.coin();
      draw.bal = bal;
      const html = homeDashboard(w, orders, act, needs);
      if (html !== draw.last) {
        view.innerHTML = html; draw.last = html;
        const ac = $('#acctCopy');
        if (ac) ac.addEventListener('click', () => copy(state.me.accountNo, 'Account number copied'));
      }
    };
    await draw();
    every(4000, () => draw().catch(() => {}));
  }

  // ---------- Send ----------

  async function viewSend() {
    const view = $('#view');
    const qs = new URLSearchParams(location.search);
    view.innerHTML = `<div class="narrow">${back()}
      <div class="page-head"><h1>Send money</h1><p class="muted">To any PayDuo account. It arrives in seconds over the Fiber Network.</p></div>
      <form class="form" id="f">
        <label class="field"><span>Account number</span><input class="input input-acct num" name="to" value="${esc(acct(qs.get('to') || ''))}" placeholder="000 000 0000" autocomplete="off" inputmode="numeric" required /><span class="hint" id="who">Or paste a Fiber payment request.</span></label>
        <div id="wcard"></div>
        <label class="field" id="amt"><span>Amount</span><span class="amount-wrap amount-big"><input class="input input-amount" name="amount" value="${esc(qs.get('amount') || '')}" inputmode="decimal" placeholder="0" /><span class="unit">CKB</span></span><span class="hint" data-usd-for="amount">${qs.get('amount') && usd(1) ? `About ${usd(Number(qs.get('amount')))}` : ''}</span></label>
        <input type="hidden" name="note" value="" />
        <button class="btn btn-volt btn-block" type="submit">Send from wallet</button>
        <button class="btn btn-ghost btn-block" type="button" id="bankpay">Pay by bank</button>
      </form></div>`;
    const f = $('#f');
    let recipient = null;
    const isInvoice = (v) => /^fib[a-z]?1/i.test(v.trim());
    const lookup = async () => {
      const v = f.to.value.trim();
      const digits = v.replace(/\D/g, '');
      if (!v || isInvoice(v)) return;
      if (/^\d+$/.test(v.replace(/\s/g, '')) && digits.length < 10) { $('#wcard').innerHTML = ''; return; }
      try {
        recipient = await api('GET', '/api/users/' + encodeURIComponent(v));
        $('#wcard').innerHTML = `<div class="who-card ok"><span class="avatar">${esc(initials(recipient.name))}</span><span><b>${esc(recipient.name)}</b><span class="muted small num">${acct(recipient.accountNo)} \u00b7 PayDuo</span></span><span class="who-tick">${UI.icons.check}</span></div>`;
        $('#who').textContent = '';
      } catch (err) {
        recipient = null;
        $('#wcard').innerHTML = '';
        $('#who').textContent = 'No PayDuo account has this number.';
        $('#who').className = 'hint bad';
      }
    };
    f.to.addEventListener('input', () => {
      let v = f.to.value;
      if (/^[\d\s]*$/.test(v)) { const d = v.replace(/\D/g, '').slice(0, 10); f.to.value = acct(d.length === 10 ? d : '') || d; }
      v = f.to.value.trim();
      $('#amt').hidden = isInvoice(v);
      $('#bankpay').hidden = isInvoice(v);
      recipient = null;
      $('#who').textContent = isInvoice(v) ? 'Fiber payment request. The amount is inside it.' : '';
      $('#who').className = 'hint';
      if (v.replace(/\D/g, '').length === 10 || (!/^\d/.test(v) && v.length > 2 && !isInvoice(v))) lookup();
      else $('#wcard').innerHTML = '';
    });
    if (f.to.value) lookup();
    await loadBank();
    const doSend = async (body) => {
      const r = await withPin(`Send ${body.amountCkb ? fmt(body.amountCkb) + ' CKB' : 'this payment'}${recipient ? ' to ' + recipient.name : ''}`, (pin) => api('POST', '/api/wallet/send', body, { pin }));
      if (!r) return;
      view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">${UI.art.check({ size: 6 })}</div>
        <p class="big num">${body.amountCkb ? fmt(body.amountCkb) + ' CKB' : 'Paid'}</p>
        <p>${r.to ? `Sent to ${esc(r.to.name)}` : 'Payment request paid'}${r.feeCkb ? `. Network fee ${fmt(r.feeCkb, 8)} CKB` : ''}</p>
        <p class="muted small">Sent over the Fiber Network</p>
        <a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
    };
    const bodyOf = () => {
      const to = f.to.value.replace(/\s/g, '') .trim();
      const body = { to: /^\d{10}$/.test(to) ? to : f.to.value.trim(), note: f.note.value.trim() };
      if (!isInvoice(body.to)) body.amountCkb = Number(f.amount.value);
      return body;
    };
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(f.querySelector('button[type=submit]'), () => doSend(bodyOf()));
    });
    $('#bankpay').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const body = bodyOf();
      if (!recipient) throw new Error('Enter a PayDuo account number first.');
      if (!(body.amountCkb > 0)) throw new Error('Enter an amount first.');
      await bankSheet(body.amountCkb, `Pay ${recipient.name}`, () => doSend(body));
    }));
  }

  // ---------- Receive ----------

  async function viewReceive() {
    const view = $('#view');
    const me = state.me;
    const link = (amt) => `${location.origin}/pay/${me.accountNo}${amt ? `?amount=${encodeURIComponent(amt)}` : ''}`;
    let tab = 'acct';
    const draw = () => {
      view.innerHTML = `<div class="narrow">${back()}
        <div class="page-head"><h1>Receive</h1><p class="muted">Three ways to get paid. All of them land in your wallet over Fiber.</p></div>
        <div class="seg seg-3" role="tablist">
          ${[['acct', 'Account no.'], ['qr', 'QR code'], ['req', 'Request']].map(([k, l]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${tab === k}" aria-pressed="${tab === k}">${l}</button>`).join('')}
        </div>
        <div id="pane"></div></div>`;
      $$('[data-tab]').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; draw(); }));
      const pane = $('#pane');
      if (tab === 'acct') {
        pane.innerHTML = `<div class="acct-card">
          <p class="muted small">Your PayDuo account number</p>
          <p class="acct-big num">${acct(me.accountNo)}</p>
          <p class="muted">${esc(me.name)} \u00b7 PayDuo</p>
          <div class="btn-row"><button class="btn btn-volt" id="cpa">Copy number</button>
          <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`Pay me on PayDuo: ${me.name}, account number ${me.accountNo}. Or tap: ${link()}`)}">Share on WhatsApp</a></div></div>
          <p class="muted small center" style="margin-top:14px">Anyone on PayDuo can send to this number. The money moves over the Fiber Network.</p>`;
        $('#cpa').addEventListener('click', () => copy(me.accountNo, 'Account number copied'));
      } else if (tab === 'qr') {
        pane.innerHTML = `<div class="acct-card">
          <div class="qr"><img id="qrimg" src="${API}/api/qr?text=${encodeURIComponent(link())}" alt="QR code to pay ${esc(me.name)}" width="220" height="220"></div>
          <p><b>Scan to pay ${esc(me.name)}</b></p>
          <label class="field" style="text-align:left"><span>Amount <span class="muted">(optional)</span></span><span class="amount-wrap"><input class="input input-amount" name="qamt" inputmode="decimal" placeholder="0" /><span class="unit">CKB</span></span><span class="hint" data-usd-for="qamt"></span></label>
          <button class="btn btn-ghost btn-block" id="cpl">Copy payment link</button></div>
          <p class="muted small center" style="margin-top:14px">For face-to-face sales: the buyer scans this with their phone camera and pays.</p>`;
        const inp = $('[name=qamt]');
        const upd = () => ($('#qrimg').src = `${API}/api/qr?text=${encodeURIComponent(link(Number(inp.value) || ''))}`);
        let t;
        inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(upd, 300); });
        $('#cpl').addEventListener('click', () => copy(link(Number(inp.value) || ''), 'Payment link copied'));
      } else {
        pane.innerHTML = `<form class="form" id="f">
          <label class="field"><span>Amount</span><span class="amount-wrap"><input class="input input-amount" name="amount" inputmode="decimal" placeholder="0" required /><span class="unit">CKB</span></span><span class="hint" data-usd-for="amount"></span></label>
          <button class="btn btn-volt btn-block" type="submit">Create Fiber payment request</button></form>
          <p class="muted small center" style="margin-top:14px">Makes a one-time Fiber invoice that any Fiber wallet can pay, inside or outside PayDuo.</p>`;
        const f = $('#f');
        f.addEventListener('submit', (e) => {
          e.preventDefault();
          busy(f.querySelector('button'), async () => {
            const r = await api('POST', '/api/wallet/receive', { amountCkb: Number(f.amount.value), note: '' });
            view.innerHTML = `<div class="narrow">${back('/receive', 'Back')}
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
                view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">${UI.art.check({ size: 6 })}</div><p class="big num">+${fmt(r.amountCkb)} CKB</p><p>Received.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
              }
            });
          });
        });
      }
    };
    draw();
  }

  // ---------- Pay someone (from a link or QR code): /pay/<account number> ----------

  async function viewPay(m) {
    const view = $('#view');
    const no = m[1];
    const qs = new URLSearchParams(location.search);
    let payee;
    try { payee = await api('GET', '/api/users/' + no, undefined, { wallet: false }); } catch { payee = null; }
    if (!payee) { view.innerHTML = `<div class="narrow"><div class="empty-art">${UI.art.receipt({ size: 7 })}<p><b>Account not found</b></p><p class="muted">Check the account number and try again.</p></div></div>`; return; }
    if (!state.walletKey) {
      store.set('afterLogin', location.pathname + location.search);
      view.innerHTML = `<div class="narrow pay-page"><div class="pay-head"><span class="avatar avatar-lg">${esc(initials(payee.name))}</span>
        <p class="muted">Pay</p><h1>${esc(payee.name)}</h1><p class="muted num">${acct(payee.accountNo)} \u00b7 PayDuo</p></div>
        ${qs.get('amount') ? `<p class="pay-amt num">${fmt(Number(qs.get('amount')))} CKB</p>` : ''}
        <a class="btn btn-volt btn-block" href="/login" data-link>Log in to pay</a>
        <a class="btn btn-ghost btn-block" href="/signup" data-link style="margin-top:10px">Create a free account</a></div>`;
      return;
    }
    go(`/send?to=${encodeURIComponent(payee.accountNo)}${qs.get('amount') ? `&amount=${encodeURIComponent(qs.get('amount'))}` : ''}`, true);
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
          const p = await withPin('Withdraw to your bank', (pin) => api('POST', '/api/wallet/withdraw/bank', { amountCkb: Number(f.amount.value), bankCode: f.bank.value, accountNumber: f.acct.value.trim(), accountName: f.name.value.trim() }, { pin }));
          if (!p) return;
          view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">${UI.art.check({ size: 6 })}</div><p class="big">₦${Number(p.amountNgn).toLocaleString('en-NG')}</p>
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
          const r = await withPin('Withdraw to a CKB address', (pin) => api('POST', '/api/wallet/withdraw/chain', { address: f.addr.value.trim() }, { pin }));
          if (!r) return;
          view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">${UI.art.check({ size: 6 })}</div><p class="big num">${fmt(r.amountCkb)} CKB</p>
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
      view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">${UI.art.check({ size: 6 })}</div><p class="big num">+${fmt(r.amountCkb)} CKB</p>${usd(r.amountCkb) ? `<p class="muted">About ${usd(r.amountCkb)}</p>` : ''}<p>Added to your wallet.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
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
          view.innerHTML = `<div class="narrow"><div class="done"><div class="done-ring">${UI.art.check({ size: 6 })}</div><p class="big num">+${fmt(d.amountCkb)} CKB</p><p>Added to your wallet.</p><a class="btn btn-ghost" href="/" data-link>Done</a></div></div>`;
        }));
      });
    });
  }

  // ---------- New safe deal ----------

  async function viewNewDeal() {
    const view = $('#view');
    await loadBank();
    const d = { buyer: '', buyerUser: null, kind: 'goods', title: '', desc: '', price: '', type: 'escrow', dep: 50, stages: [], hold: false };
    let step = 0;
    const BUY = () => d.mode === 'buy';
    const sellerName = () => (d.sellerUser ? d.sellerUser.name : 'the seller');
    // Prices are typed in dollars; the CKB that actually moves over Fiber is shown under them.
    // Prices are typed in the person's own currency (they can change it); the CKB that moves over Fiber is shown under.
    const rate = state.rates ? true : null;
    d.cur = myCurrency();
    const ck = (u) => (rate ? Math.round(fromCur(u, d.cur) * 100) / 100 : Number(u));
    const dollars = (u) => (rate ? fmtMoney(u, d.cur) : `${fmt(u)} CKB`);
    const money = (u) => `<span class="num">${dollars(u)}</span>${rate ? ` <span class="muted">(${fmt(ck(u))} CKB)</span>` : ''}`;
    const unitHtml = () => (rate ? `<select class="cur-select" name="cur" aria-label="Currency">${Object.keys(CURRENCIES).map((c) => `<option value="${c}" ${c === d.cur ? 'selected' : ''}>${c}</option>`).join('')}</select>` : '<span class="unit">CKB</span>');
    const total = () => (d.type === 'milestones' ? d.stages.reduce((t, s) => t + (Number(s.amountCkb) || 0), 0) : Number(d.price) || 0);
    const buyerName = () => (d.buyerUser ? d.buyerUser.name : '') || 'the buyer';

    const shell = (title, sub, body, cta = 'Continue') => `<div class="narrow wizard">
      <button type="button" class="back back-btn" id="wback">${UI.icons.back}Back</button>
      <div class="wz-progress" aria-hidden="true">${Array.from({ length: steps.length }, (_, i) => `<i class="${i <= step ? 'on' : ''}"></i>`).join('')}</div>
      <p class="wz-step">Step ${step + 1} of ${steps.length}</p>
      <div class="page-head"><h1>${title}</h1>${sub ? `<p class="muted">${sub}</p>` : ''}</div>
      <form class="form" id="wf" novalidate>${body}<p class="hint bad-hint" id="werr" role="alert"></p>
        <button class="btn btn-volt btn-block" type="submit">${cta}</button></form></div>`;

    const sellerStep = {
      draw: () => shell('Who are you buying from?', 'Enter the seller\u2019s PayDuo account number. They\u2019ll be asked to accept the deal before you pay anything.', `
        <div class="wz-art">${UI.art.person({ size: 7 })}</div>
        <label class="field"><span>Seller's account number</span><input class="input input-acct num" name="seller" value="${esc(acct(d.seller || '') || d.seller || '')}" placeholder="000 000 0000" inputmode="numeric" autocomplete="off" /></label>
        <div id="scard">${sellerCard()}</div>`),
      wire: (f) => {
        let t;
        const lookup = async () => {
          if ((d.seller || '').length !== 10) return;
          try { d.sellerUser = await api('GET', '/api/users/' + d.seller); } catch { d.sellerUser = null; }
          $('#scard').innerHTML = sellerCard();
        };
        f.seller.addEventListener('input', () => {
          const dg = f.seller.value.replace(/\D/g, '').slice(0, 10);
          f.seller.value = dg.length === 10 ? acct(dg) : dg;
          d.seller = dg;
          d.sellerUser = null;
          $('#scard').innerHTML = '';
          clearTimeout(t);
          t = setTimeout(lookup, 300);
        });
      },
      check: () => (!d.sellerUser ? 'Enter the seller\u2019s 10-digit PayDuo account number.' : d.sellerUser.id === state.me.id ? 'That\u2019s your own account.' : ''),
    };
    function sellerCard() {
      if (d.sellerUser) return `<div class="who-card ok"><span class="avatar">${esc(initials(d.sellerUser.name))}</span><span><b>${esc(d.sellerUser.name)}</b><span class="muted small num">${acct(d.sellerUser.accountNo)} \u00b7 PayDuo</span></span><span class="who-tick">${UI.icons.check}</span></div>`;
      return (d.seller || '').length === 10 ? '<p class="hint bad">No PayDuo account has this number.</p>' : '';
    }

    let steps = [
      // 2. What are you selling?
      {
        draw: () => shell(BUY() ? 'What are you buying?' : 'What are you selling?', '', `
          <div class="seg" role="radiogroup" aria-label="Item or service">
            <button type="button" role="radio" data-kind="goods" aria-checked="${d.kind === 'goods'}">${UI.icons.item}An item</button>
            <button type="button" role="radio" data-kind="service" aria-checked="${d.kind === 'service'}">${UI.icons.service}A service</button>
          </div>
          <label class="field"><span>Name</span><input class="input" name="title" value="${esc(d.title)}" maxlength="120" placeholder="${d.kind === 'goods' ? 'Custom emerald dress' : 'Logo and brand design'}" /></label>
          <label class="field"><span>Price</span><span class="amount-wrap amount-big dollar"><b class="cur">${rate ? esc(curSymbol(d.cur)) : ''}</b><input class="input input-amount" name="price" value="${esc(d.price)}" inputmode="decimal" placeholder="0.00" ${rate ? `style="padding-left:calc(${[...curSymbol(d.cur)].length}ch + 36px)"` : ''} />${unitHtml()}</span><span class="hint" id="ckbhint">${d.price && rate ? `= ${fmt(ck(d.price))} CKB, sent over Fiber` : ''}</span></label>
          <label class="field"><span>Details <span class="muted">(optional)</span></span><textarea class="textarea" name="desc" placeholder="${d.kind === 'goods' ? 'Size, colour, delivery date' : 'What\u2019s included, deadline'}">${esc(d.desc)}</textarea></label>`),
        wire: (f) => {
          $$('[data-kind]').forEach((b) => b.addEventListener('click', () => { save(f); d.kind = b.dataset.kind; if (d.kind === 'goods' && d.type === 'milestones') d.type = 'escrow'; draw(); }));
          f.title.addEventListener('input', () => save(f));
          if (f.cur) f.cur.addEventListener('change', () => { save(f); d.cur = f.cur.value; draw(); });
          f.price.addEventListener('input', () => { save(f); $('#ckbhint').textContent = d.price && rate && Number(d.price) > 0 ? `= ${fmt(ck(d.price))} CKB, sent over Fiber` : ''; });
        },
        save: (f) => { d.title = f.title.value.trim(); d.price = f.price.value.trim(); d.desc = f.desc.value.trim(); },
        check: () => (!d.title ? 'Give it a name.' : !(Number(d.price) > 0) ? 'Enter a price.' : ''),
      },
      // 3. How should they pay?
      {
        draw: () => {
          const p = Number(d.price) || 0;
          const now = (p * d.dep) / 100;
          const opts = [
            { t: 'escrow', ico: UI.icons.lock, name: 'Pay in full, held safely', tag: 'Most popular',
              say: BUY() ? `You pay ${money(p)}. PayDuo holds it until you confirm it arrived, then ${esc(sellerName())} gets it.` : `${esc(buyerName().replace(/^the/, 'The'))} pays ${money(p)}. PayDuo holds it until they confirm it arrived, then it\u2019s yours.` },
            { t: 'deposit_balance', ico: UI.icons.split, name: 'Part now, rest on delivery', tag: 'Custom orders',
              say: BUY() ? `${esc(sellerName())} gets ${money(now)} now. The other ${money(p - now)} is held until you receive it.` : `You get ${money(now)} now. The other ${money(p - now)} is held until delivery.`,
              extra: `<div class="chips-pick" role="radiogroup" aria-label="Paid now">${[30, 50, 70].map((v) => `<button type="button" role="radio" data-dep="${v}" aria-checked="${d.dep === v}">${v}% now</button>`).join('')}</div>` },
          ];
          if (d.kind === 'service') opts.push({ t: 'milestones', ico: UI.icons.steps, name: 'Pay in stages', tag: 'Bigger jobs',
            say: 'Split the work into parts. Each part is paid when it\u2019s done.',
            extra: `<div id="ms" class="ms"></div><button type="button" class="link-btn" id="addms">+ Add a stage</button> <button type="button" class="link-btn" id="mstpl">Use 20 / 30 / 50 (draft, approval, final)</button><p class="muted small" id="mstotal"></p>` });
          return shell(BUY() ? 'How will you pay?' : 'How should they pay?', BUY() ? 'Your money is held safely until you get what you paid for.' : 'Whichever you pick, the buyer\u2019s money is safe and you can\u2019t be charged back.', `
            <div class="pay-opts" role="radiogroup" aria-label="How the buyer pays">${opts.map((o) => `
              <div class="pay-opt" role="radio" tabindex="0" data-t="${o.t}" aria-checked="${d.type === o.t}">
                <span class="pay-ico">${o.ico}</span>
                <span class="pay-body"><span class="pay-name">${o.name}<em>${o.tag}</em></span><span class="pay-say">${o.say}</span>
                  ${d.type === o.t && o.extra ? `<span class="pay-extra">${o.extra}</span>` : ''}</span>
                <span class="radio-dot" aria-hidden="true"></span>
              </div>`).join('')}</div>`);
        },
        wire: () => {
          $$('.pay-opt').forEach((el) => {
            const pick = (e) => {
              if (e.target.closest('.pay-extra')) return;
              d.type = el.dataset.t;
              if (d.type === 'milestones' && !d.stages.length) {
                const half = Math.round(((Number(d.price) || 0) / 2) * 100) / 100;
                d.stages = [{ title: 'First part', amountCkb: half || '' }, { title: 'Final part', amountCkb: (Number(d.price) || 0) - half || '' }];
              }
              UI.sound.tap();
              draw();
            };
            el.addEventListener('click', pick);
            el.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); pick(e); } });
          });
          $$('[data-dep]').forEach((b) => b.addEventListener('click', () => { d.dep = Number(b.dataset.dep); draw(); }));
          if ($('#ms')) drawStages();
        },
        check: () => {
          if (d.type !== 'milestones') return '';
          if (d.stages.length < 1) return 'Add at least one stage.';
          if (d.stages.some((s) => !String(s.title).trim() || !(Number(s.amountCkb) > 0))) return 'Give every stage a name and an amount.';
          return '';
        },
      },
      // 4. Check and send
      {
        draw: () => {
          const p = total();
          const how = { escrow: 'Pay in full, held safely', deposit_balance: `${d.dep}% now, rest on delivery`, milestones: `${d.stages.length} stages` }[d.type];
          const nowAmt = d.type === 'deposit_balance' ? (p * d.dep) / 100 : 0;
          if (BUY()) {
            return shell('Check and send request', `${esc(sellerName())} will be asked to accept. You only pay after they accept.`, `
            <div class="receipt">
              <div class="receipt-top"><span class="avatar">${esc(initials(sellerName()))}</span><div><b>${esc(sellerName())}</b><span class="muted small num">${acct(d.sellerUser.accountNo)} \u00b7 Seller</span></div></div>
              <dl>
                <div><dt>${d.kind === 'goods' ? 'Item' : 'Service'}</dt><dd>${esc(d.title)}</dd></div>
                <div><dt>Price</dt><dd>${money(p)}</dd></div>
                <div><dt>How you pay</dt><dd>${how}</dd></div>
                ${d.type === 'milestones' ? d.stages.map((s, i) => `<div><dt>Stage ${i + 1}: ${esc(s.title)}</dt><dd>${money(Number(s.amountCkb))}</dd></div>`).join('') : ''}
                <div><dt>PayDuo fee</dt><dd>Free</dd></div>
              </dl>
            </div>
            <label class="switch-row"><span><b>Keep 10% aside for disputes</b><span class="muted small">If something goes wrong, a reviewer can split the money fairly.</span></span>
              <input type="checkbox" name="hold" ${d.hold ? 'checked' : ''} /><span class="switch" aria-hidden="true"></span></label>`, `Send request to ${esc(sellerName())}`);
          }
          return shell('Check and create', 'You\u2019ll get a payment link and QR code to send your buyer. Whoever pays with it becomes the buyer.', `
            <div class="receipt">
              <dl>
                <div><dt>${d.kind === 'goods' ? 'Item' : 'Service'}</dt><dd>${esc(d.title)}</dd></div>
                <div><dt>Price</dt><dd>${money(p)}</dd></div>
                <div><dt>How they pay</dt><dd>${how}</dd></div>
                ${d.type === 'deposit_balance' ? `<div><dt>You get now</dt><dd>${money(nowAmt)}</dd></div><div><dt>Held until delivery</dt><dd>${money(p - nowAmt)}</dd></div>` : ''}
                ${d.type === 'milestones' ? d.stages.map((s, i) => `<div><dt>Stage ${i + 1}: ${esc(s.title)}</dt><dd>${money(Number(s.amountCkb))}</dd></div>`).join('') : ''}
                <div><dt>PayDuo fee</dt><dd>Free</dd></div>
              </dl>
            </div>
            <label class="switch-row"><span><b>Keep 10% aside for disputes</b><span class="muted small">If something goes wrong, a reviewer can split the money fairly.</span></span>
              <input type="checkbox" name="hold" ${d.hold ? 'checked' : ''} /><span class="switch" aria-hidden="true"></span></label>
            <details class="more" ${d.buyer ? 'open' : ''}><summary>Already know the buyer's PayDuo account? <span class="muted">(optional)</span></summary>
              <div class="form" style="margin-top:12px">
                <label class="field"><span>Buyer's account number</span><input class="input input-acct num" name="buyer" value="${esc(d.buyer)}" placeholder="000 000 0000" inputmode="numeric" autocomplete="off" /></label>
                <div id="bcard">${buyerCard()}</div>
                <p class="muted small">The deal will also appear in their PayDuo app.</p>
              </div></details>`, d.buyerUser ? `Create and send to ${esc(d.buyerUser.name)}` : 'Create payment link');
        },
        wire: (f) => {
          f.hold.addEventListener('change', () => (d.hold = f.hold.checked));
          if (BUY()) return;
          let t;
          const lookup = async () => {
            const v = d.buyer.replace(/\D/g, '');
            if (v.length !== 10) return;
            try { d.buyerUser = await api('GET', '/api/users/' + v); } catch { d.buyerUser = null; }
            $('#bcard').innerHTML = buyerCard();
            f.querySelector('[type=submit]').textContent = d.buyerUser ? `Create and send to ${d.buyerUser.name}` : 'Create payment link';
          };
          f.buyer.addEventListener('input', () => {
            const dg = f.buyer.value.replace(/\D/g, '').slice(0, 10);
            f.buyer.value = dg.length === 10 ? acct(dg) : dg;
            d.buyer = dg;
            d.buyerUser = null;
            $('#bcard').innerHTML = buyerCard();
            f.querySelector('[type=submit]').textContent = 'Create payment link';
            clearTimeout(t);
            t = setTimeout(lookup, 300);
          });
        },
        check: () => (!BUY() && d.buyer && !d.buyerUser ? 'No PayDuo account has this number. Clear it to create a link anyone can pay.' : ''),
        submit: async () => {
          const body = {
            type: d.type, title: d.title, description: d.desc, kind: d.kind, payNow: true,
            ...(rate ? { priceCurrency: d.cur, priceAmount: total() } : {}),
            holdbackPercent: d.hold ? 10 : 0,
            ...(d.buyerUser ? { buyerHandle: d.buyerUser.handle, buyerName: d.buyerUser.name } : {}),
          };
          if (d.type === 'milestones') body.stages = d.stages.map((s) => ({ title: String(s.title).trim(), amountCkb: ck(s.amountCkb) }));
          else body.priceCkb = ck(d.price);
          if (BUY()) {
            const r = await api('POST', '/api/orders', { ...body, asBuyer: true, sellerAccount: d.sellerUser.accountNo, payNow: false });
            store.set('key.' + r.order.id, r.buyerKey);
            UI.sound.success();
            toast(`Request sent to ${d.sellerUser.name}`);
            go(`/o/${r.order.id}?key=${encodeURIComponent(r.buyerKey)}`, true);
            return;
          }
          if (d.type === 'deposit_balance') body.depositPercent = d.dep;
          const r = await api('POST', '/api/orders', body);
          const o = await api('GET', `/api/orders/${r.order.id}`, undefined, { key: r.sellerKey });
          store.set('key.' + r.order.id, r.sellerKey);
          const link = `${location.origin}/o/${r.order.id}?key=${encodeURIComponent(o.buyerKey)}`;
          const dealUrl = `/o/${r.order.id}?key=${encodeURIComponent(r.sellerKey)}`;
          view.innerHTML = `<div class="narrow share-done">
            <div class="done"><div class="done-ring">${UI.art.check({ size: 5 })}</div>
              <h1>Payment link ready</h1>
              <p class="muted">${d.buyerUser ? `${esc(d.buyerUser.name)} can see it in their PayDuo app. You can also send them the link.` : 'Send it to your buyer. Their money stays locked until they get what they paid for.'}</p></div>
            <div class="acct-card">
              <p class="muted small">${esc(d.title)}</p>
              <p class="acct-big num">${dollars(total())}</p>
              <div class="qr"><img src="${API}/api/qr?text=${encodeURIComponent(link)}" alt="QR code of the payment link" width="200" height="200"></div>
              <p class="muted small">For face-to-face: the buyer scans this with their phone camera.</p>
              <div class="btn-row"><button class="btn btn-volt" id="cplink">Copy link</button>
              <a class="btn btn-ghost" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`Pay for "${d.title}" (${dollars(total())}) safely on PayDuo. Your money is held until you receive it: ${link}`)}">Share on WhatsApp</a></div>
            </div>
            <a class="btn btn-ghost btn-block" href="${dealUrl}" data-link style="margin-top:14px">View deal</a></div>`;
          $('#cplink').addEventListener('click', () => copy(link, 'Payment link copied'));
        },
      },
    ];

    function buyerCard() {
      if (!d.buyer) return '';
      if (d.buyerUser) return `<div class="who-card ok"><span class="avatar">${esc(initials(d.buyerUser.name))}</span><span><b>${esc(d.buyerUser.name)}</b><span class="muted small num">${acct(d.buyerUser.accountNo)} \u00b7 PayDuo</span></span><span class="who-tick">${UI.icons.check}</span></div>`;
      if (/^[\d\s]+$/.test(d.buyer)) return d.buyer.replace(/\D/g, '').length === 10 ? `<p class="hint bad">No PayDuo account has this number.</p>` : '';
      return `<div class="use-card"><span class="avatar">${esc(initials(d.buyer))}</span><span><b>${esc(d.buyer.replace(/^@/, ''))}</b><span class="muted small">Not on PayDuo yet. You\u2019ll get a link to send them.</span></span></div>`;
    }

    function drawStages() {
      const ms = $('#ms');
      ms.innerHTML = d.stages.map((s, i) => `<div class="stage-edit">
        <input class="input" data-i="${i}" data-k="title" value="${esc(s.title)}" placeholder="Stage ${i + 1}" aria-label="Stage ${i + 1} name" />
        <input class="input num" data-i="${i}" data-k="amountCkb" value="${esc(s.amountCkb)}" placeholder="${rate ? esc(curSymbol(d.cur)) + '0.00' : 'CKB'}" inputmode="decimal" aria-label="Stage ${i + 1} amount in ${rate ? d.cur : 'CKB'}" />
        <button type="button" class="icon-btn" data-del="${i}" aria-label="Remove stage ${i + 1}" ${d.stages.length < 2 ? 'disabled' : ''}>\u00d7</button></div>`).join('');
      const tot = () => ($('#mstotal').textContent = `Total: ${dollars(total())}${rate ? ` (${fmt(ck(total()))} CKB)` : ''}`);
      $$('input', ms).forEach((inp) => inp.addEventListener('input', () => { d.stages[inp.dataset.i][inp.dataset.k] = inp.value; tot(); }));
      $$('[data-del]', ms).forEach((b) => b.addEventListener('click', () => { d.stages.splice(Number(b.dataset.del), 1); drawStages(); }));
      $('#addms').onclick = () => { d.stages.push({ title: '', amountCkb: '' }); drawStages(); };
      const tpl = $('#mstpl');
      if (tpl) tpl.onclick = () => {
        const p = Number(d.price) || total() || 0;
        const part = (x) => (p ? String(Math.round(p * x * 100) / 100) : '');
        d.stages = [{ title: 'First draft submitted', amountCkb: part(0.2) }, { title: 'Draft approved by the buyer', amountCkb: part(0.3) }, { title: 'Final delivery accepted', amountCkb: p ? String(Math.round((p - Number(part(0.2)) - Number(part(0.3))) * 100) / 100) : '' }];
        drawStages();
      };
      tot();
    }

    function save(f) { if (steps[step].save) steps[step].save(f); }

    function draw() {
      view.innerHTML = steps[step].draw();
      const f = $('#wf');
      steps[step].wire(f);
      $('#wback').addEventListener('click', () => { save(f); if (step) { step--; draw(); } else choose(); });
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        save(f);
        const err = steps[step].check ? steps[step].check() : '';
        if (err) { $('#werr').textContent = err; UI.sound.error(); return; }
        if (steps[step].submit) return busy(f.querySelector('button[type=submit]'), steps[step].submit);
        step++;
        UI.sound.whoosh();
        draw();
      });
      const first = f.querySelector('input:not([type=checkbox])');
      if (first && step < 2) first.focus({ preventScroll: true });
    }
    // First: buying or selling?
    function choose() {
      view.innerHTML = `<div class="wide wizard role-page">
        <button type="button" class="back back-btn" id="cback">${UI.icons.back}Cancel</button>
        <div class="page-head"><h1>Start a safe deal</h1><p class="muted">Either side can start. Money is held safely until the buyer gets what they paid for.</p></div>
        <a class="sample-link" href="/new?sample=1" data-link>${UI.icons.item}<span><b>Just trying PayDuo?</b> <span class="muted">Use a ready-made sample deal</span></span><span class="chev">›</span></a>
        <div class="role-grid">
          <button type="button" class="role-card" data-mode="sell">
            <span class="role-art">${UI.art.box({ size: 6 })}</span>
            <span class="role-title">I\u2019m selling</span>
            <span class="role-sub">Get paid safely for an item or a service.</span>
            <ol class="role-steps"><li>Set your price</li><li>Share a link or QR code</li><li>Get paid when they receive it</li></ol>
            <span class="role-cta">Create a payment link</span>
          </button>
          <button type="button" class="role-card" data-mode="buy">
            <span class="role-art">${UI.art.shield({ size: 6 })}</span>
            <span class="role-title">I\u2019m buying</span>
            <span class="role-sub">Pay a seller with your money held safe.</span>
            <ol class="role-steps"><li>Enter the seller\u2019s account number</li><li>They accept the deal</li><li>Pay; it\u2019s held until you receive it</li></ol>
            <span class="role-cta">Request a deal</span>
          </button>
        </div></div>`;
      $('#cback').addEventListener('click', () => go('/'));
      $$('[data-mode]').forEach((b) => b.addEventListener('click', () => {
        d.mode = b.dataset.mode;
        steps = BUY() ? [sellerStep, ...baseSteps] : [...baseSteps];
        step = 0;
        UI.sound.tap();
        draw();
      }));
    }
    const baseSteps = [...steps];
    const qMode = new URLSearchParams(location.search).get('mode');
    const qs = new URLSearchParams(location.search);
    if (qs.get('sample') === '1' && qMode !== 'buy') {
      // Judge mode: a ready-made deal, small enough for the testnet, opened at the review step.
      Object.assign(d, { mode: 'sell', kind: 'goods', title: 'Owanbe dress (sample deal)', desc: 'Made-to-measure aso-oke owanbe dress, gold and wine, size 12. Ready in 10 days, sent by GIG Logistics.', type: 'deposit_balance', dep: 40 });
      const v = rate ? toCur(300, d.cur) : 300;
      d.price = String(v >= 1000 ? Math.round(v / 100) * 100 : Math.round(v * 100) / 100);
      steps = [...baseSteps];
      step = steps.length - 1;
      draw();
    } else if (qMode === 'sell' || qMode === 'buy') { d.mode = qMode; steps = BUY() ? [sellerStep, ...baseSteps] : [...baseSteps]; draw(); } else choose();
  }

  // ---------- Deal lists ----------

  async function viewDeals() {
    const view = $('#view');
    const orders = await api('GET', '/api/wallet/orders');
    const needs = orders.filter((o) => nextAction(o, o.viewerRole));
    const open = orders.filter((o) => !needs.includes(o) && ['proposed', 'awaiting_deposit', 'active'].includes(o.status));
    const done = orders.filter((o) => !['proposed', 'awaiting_deposit', 'active'].includes(o.status));
    const block = (title, list, emptyMsg) => `<section class="section"><div class="section-head"><h2>${title}</h2></div>
      ${list.length ? `<ul class="list">${list.map(dealRow).join('')}</ul>` : `<div class="empty">${emptyMsg}</div>`}</section>`;
    if (!orders.length) {
      view.innerHTML = `<div class="narrow">${topbar()}<div class="page-head"><h1>Deals</h1></div>
        <div class="empty-art">${UI.art.box({ size: 8 })}<p><b>No deals yet</b></p><p class="muted">Selling something? Start a safe deal and send it to your buyer. Their money is held until they get it.</p>
        <a href="/new" data-link class="btn btn-volt">Start a deal</a></div></div>`;
      return;
    }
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
      ${act.length ? `<ul class="list">${act.map(activityRow).join('')}</ul>` : `<div class="empty-art">${UI.art.receipt({ size: 8 })}<p><b>Nothing here yet</b></p><p class="muted">Every payment in and out of your wallet will show up here.</p></div>`}</div>`;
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
    let agreedHere = false; // the buyer ticked "I agree" on this page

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
        ? (o.buyerWalletId && !isNew ? '' : `<div class="share">${isNew ? `<p><b>Deal created.</b> Send the link to your buyer.</p>` : ''}
            <div class="btn-row"><button class="btn btn-ghost btn-sm" data-copy>Copy buyer link</button>
            <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`Here's our PayDuo deal for "${o.title}". Your money stays locked until you receive it: ${buyerLink}`)}">WhatsApp</a></div></div>`)
        : '';

      const cancelable = ['seller', 'buyer'].includes(role) && ['awaiting_deposit', 'active'].includes(o.status)
        && !o.stages.some((s) => ['awaiting_payment', 'locked', 'shipped', 'delivered', 'submitted', 'disputed'].includes(s.status));

      const html = `<div class="narrow">${role === 'reviewer' ? back('/review', 'All disputes') : state.walletKey ? back('/deals', 'Deals') : ''}
          <div class="deal-head">
            <h1>${esc(o.title)}</h1>
            <p class="muted">${role === 'seller' ? (o.buyerWalletId ? `To ${esc(o.buyerName)}` : 'No buyer yet') : role === 'buyer' ? `From ${esc(o.sellerName)}` : `${esc(o.sellerName)} to ${esc(o.buyerName)}`}</p>
            ${usd(o.priceCkb)
              ? `<p class="deal-price"><span class="num">${usd(o.priceCkb)}</span></p>
                 <p class="muted"><span class="num">${fmt(o.priceCkb)}</span> CKB${o.priceCurrency && o.priceAmount && o.priceCurrency !== myCurrency() ? ` \u00b7 ${o.proposedBy === 'buyer' ? 'Offered' : 'Seller\u2019s price'}: ${fmtMoney(o.priceAmount, o.priceCurrency)}` : ''}</p>`
              : `<p class="deal-price"><span class="num">${fmt(o.priceCkb)}</span> <span class="unit">CKB</span></p>`}
            <div class="split" role="img" aria-label="Payment progress: green is paid, striped is locked">${parts.map((p) => `<i class="${p.cls}" style="flex:${p.amt}"></i>`).join('')}</div>
          </div>
          ${termsCard(o, role)}
          ${o.status === 'proposed' ? (role === 'seller'
            ? `<div class="act proposal"><p><b>${esc(o.buyerName)} wants to buy this.</b> No one pays until you accept.</p>
                <div class="btn-row"><button class="btn btn-volt" data-act="accept">Accept the deal</button><button class="btn btn-ghost" data-act="decline">Decline</button></div></div>`
            : `<div class="act proposal"><p><b>Waiting for ${esc(o.sellerName)} to accept.</b> Nothing charged yet.</p></div>`) : ''}
          ${o.status === 'proposed' ? '' : shareBlock}
          <h2 class="sec-h pay-h">Payments</h2>
          <ol class="steps">
            ${o.deposit ? depositStep(o, role) : ''}
            ${o.stages.map((s) => stageStep(o, s, role)).join('')}
          </ol>
          ${o.stages.some((st) => ['released', 'refunded', 'split', 'locked', 'shipped', 'delivered', 'submitted', 'disputed'].includes(st.status)) ? `<p class="proof-link"><a href="/proof?deal=${esc(o.id.slice(0, 6))}">${UI.icons.lock} See it on the live proof</a></p>` : ''}
          <details class="more record" id="dealRecord"><summary>Deal record</summary>
            <div class="record-body"><p class="muted small">Checking the record\u2026</p></div>
          </details>
          <details class="more"><summary>History</summary>
            <p class="muted small">${role === 'seller' || role === 'buyer' ? `<a href="/u/${encodeURIComponent((role === 'seller' ? o.buyerHandle : o.sellerHandle) || '')}" data-link class="link-btn">See ${esc(role === 'seller' ? o.buyerName : o.sellerName)}'s record</a>` : ''}</p>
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



    const KIND = { created: 'Agreement', agreed: 'Agreement', accepted: 'Agreement', deposit_paid: 'Money', stage_locked: 'Money', shipped: 'Submitted', submitted: 'Submitted', delivered: 'Delivered', released: 'Accepted', dispute_opened: 'Dispute', seller_responded: 'Dispute', decision: 'Decision', refunded: 'Money', split: 'Money', cancelled: 'Closed', declined: 'Closed' };
    const KIND_NOTE = { Submitted: 'The seller says it was sent or done. This is not proof it arrived or is right.', Delivered: 'Delivery was reported. The buyer still checks it.', Accepted: 'The buyer accepted, or the check window passed with no problem.' };
    const hx = (h) => `<span class="num" title="${esc(h)}">${esc(String(h).slice(0, 10))}\u2026${esc(String(h).slice(-4))}</span>`;
    async function loadRecord(rec) {
      const body = rec.querySelector('.record-body');
      try {
        const a = await api('GET', `/api/orders/${id}/audit`, undefined, { key, wallet: Boolean(state.walletKey) });
        rec.dataset.loaded = '1';
        const ok = a.chain.ok && (!a.agreement || a.agreement.matches);
        body.innerHTML = `<p class="rec-status ${ok ? 'ok' : 'bad'}">${ok ? `\u2713 Record checks out: ${a.chain.entries} entries, each sealed to the one before${a.chain.unchained ? ` (${a.chain.unchained} older entries from before sealing)` : ''}.` : `\u2715 ${esc(a.chain.reason || 'The agreement does not match its fingerprint.')}`}</p>
          <ol class="rec-list">${a.history.map((h) => {
            const kind = KIND[h.event] || 'Update';
            const d = h.data || {};
            const ev = (d.evidence || []).map((e) => `<li>${/^\/uploads\//.test(e.file) ? 'File' : 'Link or note'} ${e.sha256 ? `fingerprint ${hx(e.sha256)}` : `<span class="muted">${esc(e.file.slice(0, 60))}</span>`}</li>`).join('');
            const fib = (d.fiber || []).map((f) => `<li><code>${esc(f.call)}</code> ${esc(f.amountCkb)} CKB \u00b7 hash ${hx(f.paymentHash)}${f.preimage ? ` \u00b7 secret ${hx(f.preimage)}` : ''}${f.ms != null ? ` \u00b7 ${f.ms} ms` : ''}</li>`).join('');
            const dec = h.event === 'decision' ? `<li>Reviewer: <b>${esc(d.reviewer || '?')}</b> \u00b7 outcome: <b>${esc(d.outcome)}</b>${d.reason ? ` \u00b7 reason: ${esc(d.reason)}` : ''} \u00b7 ${(d.evidenceConsidered || []).length} pieces of evidence considered</li>` : '';
            return `<li class="rec-item k-${kind.toLowerCase()}"><div class="rec-top"><span class="rec-kind">${kind}</span><time>${new Date(h.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</time></div>
              <p>${esc(h.note)}</p>${KIND_NOTE[kind] ? `<p class="muted small">${KIND_NOTE[kind]}</p>` : ''}
              ${dec || ev || fib ? `<ul class="rec-data">${dec}${ev}${fib}</ul>` : ''}
              ${h.hash ? `<p class="rec-hash muted small">seal ${hx(h.hash)}</p>` : ''}</li>`;
          }).join('')}</ol>
          <p class="muted small">How to check it yourself: ${esc(a.howToCheck)}</p>`;
      } catch (err) {
        body.innerHTML = `<p class="muted small">${esc(err.message || 'Could not load the record.')}</p>`;
      }
    }

    // Every rule that can move money in this deal, and whether a person or the software decides it.
    // Software only acts on facts it can see (a payment arrived, a deadline passed). Whether an item or
    // a piece of work is good is always decided by a person.
    const condTable = (o, r) => {
      const t = o.terms || { shipDays: 5, workDays: 7, checkDays: 3 };
      const goods = o.kind === 'goods';
      const dep = o.deposit ? o.deposit.amountCkb : o.plannedDepositCkb || 0;
      const pct = (x) => `${Math.round((x / o.priceCkb) * 100)}%`;
      const AUTO = '<span class="who auto">Automatic</span>';
      const BUYER = '<span class="who person">Buyer</span>';
      const SELLER = '<span class="who person">Seller</span>';
      const REV = '<span class="who person">Reviewer</span>';
      const rows = [];
      if (dep > 0) rows.push(['Buyer pays the deposit', `${pct(dep)} goes to the seller, final`, `${BUYER} pays · ${AUTO} delivery over Fiber`]);
      o.stages.forEach((st, i) => {
        const nm = o.stages.length > 1 ? `Stage ${i + 1} (${esc(st.title)})` : dep > 0 ? 'The balance' : 'The full price';
        rows.push([`Seller asks for ${nm.toLowerCase().startsWith('stage') ? nm : nm.toLowerCase()} and the buyer pays`, `${pct(st.amountCkb)} locked in a hold invoice`, `${SELLER} asks · ${BUYER} pays`]);
        rows.push([goods ? 'Buyer confirms the item arrived as described' : `Buyer approves ${o.stages.length > 1 ? esc(st.title) : 'the work'}`, `Release ${pct(st.amountCkb)} to the seller`, `${BUYER} reveals the secret from their device`]);
        rows.push([`${goods ? 'Delivery proven' : 'Work delivered'}, then ${t.checkDays} day${t.checkDays === 1 ? '' : 's'} with no problem raised`, `Release ${pct(st.amountCkb)} to the seller`, `${AUTO} timer, using the seller\u2019s share + PayDuo\u2019s`]);
        rows.push([`Nothing ${goods ? 'shipped' : 'delivered'} within ${goods ? t.shipDays : t.workDays} day${(goods ? t.shipDays : t.workDays) === 1 ? '' : 's'} of locking`, `Refund ${pct(st.amountCkb)} to the buyer`, AUTO + ' timer']);
      });
      rows.push(['Buyer reports a problem, with evidence', 'Freeze only that stage\u2019s locked money', `${BUYER} reports · ${AUTO} freeze`]);
      rows.push(['A reviewer weighs both sides\u2019 evidence against these terms', `Release, refund${o.holdbackPercent ? ', or split' : ''} that stage`, REV]);
      return `<table class="cond-table"><thead><tr><th>When</th><th>Money</th><th>Decided by</th></tr></thead><tbody>${rows.map((x) => `<tr><td>${x[0]}</td><td>${x[1]}</td><td>${x[2]}</td></tr>`).join('')}</tbody></table>
        <p class="muted small">Software only handles payments and deadlines. A person always judges the item or work.</p>`;
    };
    const money = (ckb) => usd(ckb) || `${fmt(ckb)} CKB`;
    const termsCard = (o, r) => {
      const t = o.terms || { shipDays: 5, workDays: 7, checkDays: 3 };
      const d = (n) => `${n} day${n === 1 ? '' : 's'}`;
      const goods = o.kind === 'goods';
      const sel = o.seller || {};
      const dep = o.deposit ? o.deposit.amountCkb : o.plannedDepositCkb || 0;
      const pct = (x) => Math.round((x / o.priceCkb) * 100);
      const youBuy = r === 'buyer' || r === null;
      const seller = esc(o.sellerName);
      const plan = [];
      if (dep > 0) plan.push(`<li><span class="pl-dot paid"></span><div><span><b>${money(dep)}</b> <span class="muted">now</span></span><span class="muted small">Goes to ${seller} to start. Not refundable.</span></div></li>`);
      o.stages.forEach((st, i) => {
        const when = o.stages.length > 1 ? esc(st.title) : dep > 0 ? 'on delivery' : (goods ? 'on delivery' : 'when done');
        plan.push(`<li><span class="pl-dot locked"></span><div><span><b>${money(st.amountCkb)}</b> <span class="muted">${when}</span></span><span class="muted small">Locked. Released when ${youBuy ? 'you' : 'the buyer'} confirm${youBuy ? '' : 's'}.</span></div></li>`);
      });
      if (o.holdbackPercent > 0) plan.push(`<li><span class="pl-dot"></span><div><b>${o.holdbackPercent}% kept back</b><span class="muted small">Held a little longer as a guarantee.</span></div></li>`);
      const bar = [dep > 0 ? `<i class="pb paid" style="flex:${pct(dep)}"></i>` : '', ...o.stages.map((st) => `<i class="pb locked" style="flex:${pct(st.amountCkb)}"></i>`)].join('');
      const you = youBuy ? 'you' : 'the buyer';
      return `<section class="terms" aria-label="Deal terms">
        <div class="terms-row">
          <div class="terms-who"><span class="avatar">${esc(initials(o.sellerName))}</span><div><b>${seller}</b><span class="muted small">Seller${sel.accountNo ? ` \u00b7 ${esc(acct(sel.accountNo))}` : ''}</span></div></div>
          <a class="terms-rec" href="/u/${encodeURIComponent(o.sellerHandle || '')}" data-link><span><b class="num">${sel.completed || 0}</b> done</span><span><b class="num">${sel.disputes || 0}</b> disputes</span></a>
        </div>
        <div class="terms-what">
          ${o.description ? `<p>${esc(o.description)}</p>` : `<p class="muted">No description. Ask the seller for photos first.</p>`}
        </div>
        <div class="terms-plan">
          <div class="plan-bar">${bar}</div>
          <ol class="plan-list">${plan.join('')}</ol>
        </div>
        <ul class="terms-rules">
          <li>${UI.icons.lock}<span>${goods ? `Not shipped in <b>${d(t.shipDays)}</b>? Refunded automatically.` : `Not delivered in <b>${d(t.workDays)}</b>? Refunded automatically.`}</span></li>
          <li>${UI.icons.check}<span><b>${d(t.checkDays)}</b> to check it after ${goods ? 'delivery' : 'it\u2019s delivered'}.</span></li>
          <li>${UI.icons.deals}<span>Problem? The money stays locked until a reviewer decides.</span></li>
        </ul>
        <details class="conds"><summary>See all the rules</summary>${condTable(o, r)}</details>
        ${o.agreement ? `<div class="terms-agree">
          ${r === 'buyer' && !o.agreement.buyerAgreedAt && o.status !== 'proposed' ? `<label class="agree" id="agreeBox"><input type="checkbox" id="agreeTick" ${agreedHere ? 'checked' : ''} /><span><b>I agree to these terms</b><span class="muted small">Saved on the deal record.</span></span></label>`
            : `<p class="small agreed">${o.agreement.sellerAgreedAt ? '\u2713 Seller agreed' : 'Seller hasn\u2019t agreed yet'} \u00b7 ${o.agreement.buyerAgreedAt ? '\u2713 Buyer agreed' : 'Buyer hasn\u2019t agreed yet'}</p>`}
          <p class="muted small fp-line">Terms ID <span class="num fp" title="${esc(o.agreement.hash)}">${esc(o.agreement.hash.slice(0, 8))}</span> \u00b7 <button type="button" class="link-btn small" data-dl-agreement>Download</button></p>
        </div>` : ''}
      </section>`;
    };

    const depositStep = (o, r) => {
      const paid = o.deposit.status === 'Paid';
      const cancelled = o.status === 'cancelled' && !paid;
      let body = '';
      if (!paid && !cancelled) body = r === 'buyer' ? payBlock('deposit', o.deposit.invoiceAddress, o.deposit.amountCkb, 'Pay deposit') : `<p class="step-msg muted">Waiting for the buyer.</p>`;
      return `<li class="step ${paid ? 'is-done' : cancelled ? 'is-bad' : 'is-now'}">
        <div class="step-top"><h3>Deposit</h3><span class="step-amt num">${usd(o.deposit.amountCkb) || fmt(o.deposit.amountCkb)}</span></div>
        <p class="step-state">${paid ? 'Paid' : cancelled ? 'Not paid' : 'Waiting for payment'}</p>
        ${body ? `<div class="step-body">${body}</div>` : ''}</li>`;
    };

    const payBlock = (what, invoice, amt, label, stageIndex) => {
      if (state.walletKey) {
        return `<div class="act">
          <button class="btn btn-volt ${order.agreement && !order.agreement.buyerAgreedAt && !agreedHere ? 'is-off' : ''}" data-act="pay" ${stageIndex != null ? `data-i="${stageIndex}"` : ''}>${label} <span class="num">${usd(amt) || fmt(amt) + ' CKB'}</span></button>
          <button class="btn btn-ghost ${order.agreement && !order.agreement.buyerAgreedAt && !agreedHere ? 'is-off' : ''}" data-act="paybank" data-amt="${amt}" ${stageIndex != null ? `data-i="${stageIndex}"` : ''}>Pay by bank</button></div>`;
      }
      return `<div class="act"><button class="btn btn-volt" data-act="login">Log in to pay</button>
        ${invoice ? `<button class="link-btn small" data-copytext="${esc(invoice)}">Copy Fiber payment request</button>` : ''}</div>`;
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
      const clock = st.status === 'locked' && st.deliverBy ? st.deliverBy : ['delivered', 'submitted'].includes(st.status) ? st.releaseAt : ['disputed', 'shipped'].includes(st.status) ? st.actBy : null;
      const showTitle = o.stages.length > 1 ? st.title : goods ? 'Balance' : 'Payment';
      const bits = [];
      if (current) {
        bits.push(`<p class="step-msg">${esc(stageWords(o, st, r))}${clock ? ` <span class="muted">(<span class="clock" data-until="${clock}"></span> left)</span>` : ''}</p>`);
        if (lockedish) {
          const split = (st.locks || []).some((l) => l.custody === 'split');
          bits.push(`<div class="keychips" aria-label="Who can move this money">${split
            ? '<span class="on">Buyer: can release</span><span>PayDuo: refund only</span><span>Seller: after delivery</span>'
            : '<span>PayDuo holds the key</span><span>Moves only by the rules</span>'}</div>`);
        }
        if (clock && o.demoDeal && ['buyer', 'seller', 'reviewer'].includes(r)) bits.push(`<button class="link-btn small" data-skip="${st.index}">Skip the wait (demo)</button>`);
        const proof = st.submission || st.shipping;
        if (proof && r !== 'seller') bits.push(`<p class="proof">${st.submission ? 'Work' : 'Tracking'}: <b>${esc(proof.proof)}</b></p>${evidenceThumbs(proof.evidence)}`);
        if (st.dispute) {
          const d = st.dispute;
          bits.push(`<div class="act"><p class="proof">Problem: <b>${esc(d.reason)}</b></p>${evidenceThumbs(d.evidence)}
            ${d.response ? `<p class="proof">Seller: <b>${esc(d.response)}</b></p>${evidenceThumbs(d.responseEvidence)}` : ''}</div>`);
        }
        bits.push(actionsFor(o, st, r));
      }
      return `<li class="step ${stepCls}"><div class="step-top"><h3>${esc(showTitle)}</h3><span class="step-amt num">${usd(st.amountCkb) || fmt(st.amountCkb)}</span></div>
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
    const filesField = (label, required) => `<label class="field"><span>${label}</span><input type="file" name="files" multiple accept="image/*,video/*,application/pdf" ${required ? 'required' : ''}/></label>`;

    const actionsFor = (o, st, r) => {
      const i = st.index;
      const goods = o.kind === 'goods';
      if (r === 'seller') {
        if (st.status === 'pending' && o.status === 'active' && prevDone(o, st)) return `<button class="btn btn-volt" data-act="request" data-i="${i}">Ask for this payment</button>`;
        if (st.status === 'locked' && goods) return form('ship', i, 'Mark as shipped', `<label class="field"><span>Tracking number</span><input class="input" name="proof" required placeholder="e.g. GIG 12345" /></label>${filesField('Photo (optional)')}`, 'Mark as shipped');
        if (st.status === 'shipped') return form('delivered', i, 'Mark as delivered', `<label class="field"><span>Proof of delivery</span><input class="input" name="proof" required placeholder="e.g. signed slip" /></label>${filesField('Photo (optional)')}`, 'Mark as delivered');
        if (st.status === 'locked' && !goods) return form('submit', i, 'Deliver the work', `<label class="field"><span>Link to the work</span><input class="input" name="proof" required placeholder="https://" /></label>${filesField('Files (optional)')}`, 'Deliver');
        if (st.status === 'disputed' && st.dispute && !st.dispute.response) return form('respond', i, 'Answer the problem', `<label class="field"><span>Your side</span><textarea class="textarea" name="text" required></textarea></label>${filesField('Your evidence (optional)')}`, 'Send answer');
      }
      if (r === 'buyer') {
        if (st.status === 'awaiting_payment') {
          const inv = st.locks.length === 1 ? st.locks[0].invoiceAddress : null;
          return payBlock('stage', inv, st.amountCkb, 'Pay and lock', i);
        }
        if (['shipped', 'delivered', 'submitted'].includes(st.status)) {
          const pform = form('problem', i, 'Report a problem', `<label class="field"><span>What's wrong?</span><textarea class="textarea" name="text" required placeholder="e.g. wrong size"></textarea></label>${filesField('Add photos', true)}`, 'Report');
          return `<div class="btn-row"><button class="btn btn-volt" data-act="approve" data-i="${i}">Release payment</button></div>${pform}`;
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

    const run = async (btn, fn, msg, raw) => {
      const doIt = async () => {
        order = await fn();
        if (order && order.id && role === 'seller' && !order.buyerKey) await load();
        openForm = null;
        draw();
        if (msg) toast(msg);
        return true;
      };
      return raw ? doIt() : busy(btn, doIt);
    };

    const wire = () => {
      const base = `/api/orders/${id}`;
      const k = { key };
      $$('[data-copy]').forEach((b) => b.addEventListener('click', () => copy(`${location.origin}/o/${order.id}?key=${encodeURIComponent(order.buyerKey)}`, 'Link copied')));
      $$('[data-copytext]').forEach((b) => b.addEventListener('click', () => copy(b.dataset.copytext, 'Payment request copied')));
      $$('[data-open]').forEach((b) => b.addEventListener('click', () => { openForm = b.dataset.open; draw(); }));
      $$('[data-skip]').forEach((b) => b.addEventListener('click', () => {
        if (!confirm('Demo only: act as if the time has run out?')) return;
        run(b, () => api('POST', `${base}/stages/${b.dataset.skip}/skip-wait`, {}, k), 'Time skipped');
      }));
      $$('[data-close]').forEach((b) => b.addEventListener('click', () => { openForm = null; draw(); }));
      const ag = $('#agreeTick');
      if (ag) ag.addEventListener('change', () => { agreedHere = ag.checked; $$('[data-act="pay"], [data-act="paybank"]').forEach((x) => x.classList.toggle('is-off', !agreedHere)); });
      $$('[data-dl-agreement]').forEach((x) => x.addEventListener('click', () => {
        const blob = new Blob([JSON.stringify({ hash: order.agreement.hash, terms: order.agreement.terms }, null, 2)], { type: 'application/json' });
        const el = document.createElement('a'); el.href = URL.createObjectURL(blob); el.download = `payduo-agreement-${order.id.slice(0, 6)}.json`; el.click();
      }));
      const rec = $('#dealRecord');
      if (rec) rec.addEventListener('toggle', () => { if (rec.open && !rec.dataset.loaded) loadRecord(rec); });
      $$('[data-act]').forEach((b) => b.addEventListener('click', () => {
        const i = b.dataset.i;
        const a = b.dataset.act;
        if (a === 'login') { store.set('afterLogin', location.pathname + location.search); go('/login'); return; }
        const agreementHash = order.agreement ? order.agreement.hash : undefined;
        const mustAgree = ['pay', 'paybank'].includes(a) && order.agreement && !order.agreement.buyerAgreedAt && !agreedHere;
        if (mustAgree) {
          const box = $('#agreeBox');
          if (box) { box.classList.add('shake'); box.scrollIntoView({ behavior: 'smooth', block: 'center' }); setTimeout(() => box.classList.remove('shake'), 600); }
          toast('Tick "I agree to these terms" first.', true);
          return;
        }
        const payNow = () => withPin(`Pay for ${order.title}`, (pin) => run(b, async () => {
          const custody = i == null ? undefined : await buyerCustody(order, i).catch(() => undefined);
          const out = await api('POST', i == null ? `${base}/deposit/pay` : `${base}/stages/${i}/pay`, { agreementHash, custody }, { ...k, pin });
          if (custody) setTimeout(() => toast('Your phone made the key and split it into 3 shares.'), 1600);
          return out;
        }, i == null ? 'Deposit paid' : 'Paid and locked', true));
        if (a === 'pay') return payNow();
        if (a === 'paybank') return busy(b, () => bankSheet(Number(b.dataset.amt), order.title, payNow));
        if (a === 'accept') return run(b, () => api('POST', `${base}/accept`, { agreementHash }, k), 'Deal accepted. The buyer can pay now.');
        if (a === 'decline') {
          if (!confirm('Decline this deal? The buyer will see that you said no.')) return;
          return run(b, () => api('POST', `${base}/decline`, undefined, k), 'Deal declined');
        }
        if (a === 'request') return run(b, () => api('POST', `${base}/stages/${i}/request`, undefined, k), 'Payment requested from the buyer');
        if (a === 'approve') {
          if (!confirm('Release the payment to the seller? This is final.')) return;
          return withPin(`Release the payment for ${order.title}`, (pin) => run(b, () => api('POST', `${base}/stages/${i}/approve`, { preimages: buyerPreimages(order.stages[Number(i)]) }, { ...k, pin }), 'Payment released', true));
        }
        if (a === 'cancel') {
          if (!confirm('Cancel this deal? Any deposit already paid stays with the seller.')) return;
          return run(b, () => api('POST', `${base}/cancel`, undefined, k), 'Deal cancelled');
        }
      }));
      $$('[data-resolve]').forEach((b) => b.addEventListener('click', () => {
        const i = b.dataset.i;
        const note = ($(`[data-note="${i}"]`) || {}).value || '';
        const words = { seller: 'Pay the seller', buyer: 'Refund the buyer', split: 'Split the payment' }[b.dataset.resolve];
        withPin(`${words}: this decision is final`, (pin) => run(b, () => api('POST', `${base}/stages/${i}/resolve`, { outcome: b.dataset.resolve, note }, { ...k, pin }), 'Decision saved', true));
      }));
      $$('form[data-form]').forEach((fm) => fm.addEventListener('submit', (e) => {
        e.preventDefault();
        const i = fm.dataset.i;
        const name = fm.dataset.form;
        run(fm.querySelector('[type=submit]'), async () => {
          const evidence = await uploadFiles(id, key, fm.files);
          const text = fm.text ? fm.text.value.trim() : undefined;
          const proof = fm.proof ? fm.proof.value.trim() : undefined;
          const shares = ['ship', 'delivered', 'submit'].includes(name) ? await sellerShares(order.stages[Number(i)]).catch(() => undefined) : undefined;
          const map = {
            ship: ['ship', { proof, evidence, sellerShares: shares }], delivered: ['delivered', { proof, evidence, sellerShares: shares }], submit: ['submit', { proof, evidence, sellerShares: shares }],
            problem: ['problem', { reason: text, evidence }], respond: ['respond', { response: text, evidence }],
          };
          const [path, body] = map[name];
          return api('POST', `${base}/stages/${i}/${path}`, body, k);
        }, { ship: 'Marked as shipped', delivered: 'Marked as delivered', submit: 'Work delivered', problem: 'Problem reported', respond: 'Answer sent' }[name]);
      }));
    };

    const tickClocks = () => $$('[data-until]').forEach((c) => (c.textContent = left(Number(c.dataset.until))));

    draw();
    if (state.walletKey) deviceKey().catch(() => {});
    if (role === 'seller') {
      for (const st of order.stages) {
        if (!['shipped', 'delivered', 'submitted', 'disputed'].includes(st.status)) continue;
        sellerShares(st).then((sh) => sh && api('POST', `/api/orders/${id}/stages/${st.index}/seller-share`, { sellerShares: sh }, { key }).then(() => load()).then(draw)).catch(() => {});
      }
    }
    every(1000, tickClocks);
    every(4000, async () => {
      if (openForm || document.activeElement && document.activeElement.matches('input,textarea,select')) return;
      const before = JSON.stringify(order);
      await load().catch(() => {});
      if (JSON.stringify(order) !== before) draw();
    });
  }


  // ---------- Split custody (buyer-made lock secrets) ----------
  // Each device that sells has an ECDH key pair; buyers encrypt the seller's share to it.
  const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const SH = window.PD_SHAMIR;
  async function deviceKey() {
    if (!state.me || !window.crypto || !crypto.subtle) return null;
    const name = `dk.${state.me.id}`;
    let k = JSON.parse(store.get(name) || 'null');
    if (!k) {
      const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
      k = { id: 'dev-' + Math.random().toString(36).slice(2, 12), pub: b64(await crypto.subtle.exportKey('raw', pair.publicKey)), priv: await crypto.subtle.exportKey('jwk', pair.privateKey) };
      store.set(name, JSON.stringify(k));
    }
    if (!sessionStorage.getItem(`pd.dkSent.${k.id}`)) {
      try { await api('POST', '/api/wallet/device-key', { id: k.id, pub: k.pub }, { quiet401: true }); sessionStorage.setItem(`pd.dkSent.${k.id}`, '1'); } catch { /* try again later */ }
    }
    return k;
  }
  async function aesFrom(bits) {
    return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', bits), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  async function sealFor(pubB64, hexText) {
    const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const pub = await crypto.subtle.importKey('raw', unb64(pubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const key = await aesFrom(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(hexText));
    return { epk: b64(await crypto.subtle.exportKey('raw', eph.publicKey)), iv: b64(iv), ct: b64(ct) };
  }
  async function openSealed(dk, box) {
    const priv = await crypto.subtle.importKey('jwk', dk.priv, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const epk = await crypto.subtle.importKey('raw', unb64(box.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const key = await aesFrom(await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, priv, 256));
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct)));
  }
  // Buyer: make each lock's secret here, split it 2-of-3, keep the secret and share 1 on this device.
  async function buyerCustody(order, i) {
    const st = order.stages[Number(i)];
    if (!SH || !crypto.subtle || !(order.sellerDevices || []).length || !st) return undefined;
    const locks = [];
    for (const l of st.locks.filter((x) => x.status === 'Open')) {
      const P = crypto.getRandomValues(new Uint8Array(32));
      const preimage = SH.toHex(P);
      const paymentHash = '0x' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', P))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const [s1, s2, s3] = SH.split(P, (n) => crypto.getRandomValues(new Uint8Array(n)));
      const sellerShares = [];
      for (const d of order.sellerDevices.slice(0, 5)) sellerShares.push({ device: d.id, ...(await sealFor(d.pub, s3)) });
      store.set(`lk.${paymentHash}`, JSON.stringify({ preimage, s1, order: order.id }));
      locks.push({ label: l.label, paymentHash, payduoShare: s2, sellerShares });
    }
    return locks.length ? { locks } : undefined;
  }
  // Seller: open this device's share of each split lock that isn't claimable yet.
  async function sellerShares(st) {
    const split = (st.locks || []).filter((l) => l.custody === 'split' && !l.claimableAt && l.status !== 'Paid');
    if (!split.length) return undefined;
    const dk = await deviceKey();
    if (!dk) return undefined;
    const out = {};
    for (const l of split) {
      const box = ((l.shares && l.shares.sellerEnc) || []).find((x) => x.device === dk.id);
      if (box) { try { out[l.label] = await openSealed(dk, box); } catch { /* not ours */ } }
    }
    return Object.keys(out).length ? out : undefined;
  }
  // Buyer: the secrets this device made, to release.
  function buyerPreimages(st) {
    const out = {};
    for (const l of st.locks || []) {
      const k = JSON.parse(store.get(`lk.${l.paymentHash}`) || 'null');
      if (k && k.preimage) out[l.label] = k.preimage;
    }
    return Object.keys(out).length ? out : undefined;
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
      <div class="stats rep-stats">
        <div class="stat"><b>${s.completed}</b><span>Deals done</span></div>
        <div class="stat"><b>${usd(s.ckbReleased) || fmt(s.ckbReleased) + ' CKB'}</b><span>Paid out</span></div>
        <div class="stat"><b>${s.repeatBuyers}</b><span>Repeat buyers</span></div>
        <div class="stat"><b>${s.disputes}</b><span>Disputes${s.disputes ? ` (${s.disputesWon} won)` : ''}</span></div>
      </div>
      <p class="muted small rep-note">Counted from real deals, not reviews.${rep.proofs.length ? ' <button class="link-btn small" id="checkAll">Check all receipts</button>' : ''}</p>
      <section class="section"><div class="section-head"><h2>Receipts</h2></div>
        ${rep.proofs.length ? `<ul class="list">${rep.proofs.slice(0, 20).map((p, i) => `<li class="row"><span class="row-icon in">✓</span>
          <span><span class="row-title">${esc(p.stage)}</span><span class="row-sub">${p.at ? ago(p.at) : ''}</span></span>
          <span class="row-amt"><span class="num">${fmt(p.amountCkb)}</span> CKB<br><button class="link-btn small" data-verify="${i}">Check</button></span></li>`).join('')}</ul>` : `<div class="empty">No paid deals yet.</div>`}
      </section>
      ${mine ? `<section class="section"><div class="section-head"><h2>Settings</h2></div>
        <label class="switch-row"><span class="sr-ico">${UI.sound.enabled() ? UI.icons.sound : UI.icons.mute}</span><span><b>Sounds</b><span class="muted small">Little sounds when money moves</span></span>
          <input type="checkbox" id="snd" ${UI.sound.enabled() ? 'checked' : ''} /><span class="switch" aria-hidden="true"></span></label>
        <label class="switch-row"><span class="sr-ico">${UI.icons.wallet}</span><span><b>Currency</b><span class="muted small">Prices and balances are shown in this. CKB still moves over Fiber.</span></span>
          <select class="cur-select boxed" id="curPick">${Object.entries(CURRENCIES).map(([c, n]) => `<option value="${c}" ${c === myCurrency() ? 'selected' : ''}>${c} \u00b7 ${n}</option>`).join('')}</select></label>
        <a class="switch-row" href="/pin" data-link><span class="sr-ico">${UI.icons.lock}</span><span><b>Transaction PIN</b><span class="muted small">${state.me.pinSet === false ? 'Not set yet. Set it to send money.' : 'Change the 4-digit PIN you pay with'}</span></span><span class="chev">›</span></a>
        <a class="switch-row" href="/own"><span class="sr-ico">${UI.icons.wallet}</span><span><b>Keep my own keys</b><span class="muted small">Run your own Fiber wallet in this browser. PayDuo can’t move it.</span></span><span class="chev">›</span></a>
        <button class="btn btn-ghost btn-block logout" id="lo">${UI.icons.logout}Log out</button></section>` : ''}</div>`;
    $$('[data-verify]').forEach((btn) => btn.addEventListener('click', async () => {
      const p = rep.proofs[Number(btn.dataset.verify)];
      const h = await sha256Hex(p.preimage);
      const ok = h === p.paymentHash;
      btn.outerHTML = `<span class="chip ${ok ? 'go' : 'bad'}">${ok ? 'Genuine' : 'Does not match'}</span>`;
      toast(ok ? 'The secret matches the payment. This receipt is genuine.' : 'This receipt does not match.', !ok);
    }));
    const ca = $('#checkAll');
    if (ca) ca.addEventListener('click', async () => {
      let good = 0;
      for (const p of rep.proofs) if ((await sha256Hex(p.preimage)) === p.paymentHash) good++;
      ca.outerHTML = `<span class="chip ${good === rep.proofs.length ? 'go' : 'bad'}">${good} of ${rep.proofs.length} genuine</span>`;
    });
    const lo = $('#lo');
    if (lo) lo.addEventListener('click', () => logout());
    const cp = $('#curPick');
    if (cp) cp.addEventListener('change', () => { store.set('currency', cp.value); toast(`Showing money in ${CURRENCIES[cp.value]}`); });
    const snd = $('#snd');
    if (snd) snd.addEventListener('change', () => {
      UI.sound.set(snd.checked);
      snd.closest('.switch-row').querySelector('.sr-ico').innerHTML = snd.checked ? UI.icons.sound : UI.icons.mute;
      if (snd.checked) UI.sound.success();
    });
  }

  // ---------- Reviewer ----------

  async function viewReview() {
    const view = $('#view');
    const key = store.get('reviewerKey');
    if (!key) {
      let demo = null;
      try { demo = await api('GET', '/api/demo-reviewer', undefined, { wallet: false }); } catch { /* none */ }
      view.innerHTML = `<div class="login">${brandLink()}
        <div><h1>Reviewer login</h1><p class="muted" style="margin-top:10px">Reviewers decide disputes.</p></div>
        <form class="form" id="f">
          <label class="field"><span>Reviewer username</span><input class="input" name="u" autocomplete="username" autocapitalize="none" required /></label>
          <label class="field"><span>Password</span><input class="input" name="p" type="password" autocomplete="current-password" required /></label>
          <button class="btn btn-volt btn-block" type="submit">Log in</button>
          ${demo ? `<button class="btn btn-ghost btn-block" type="button" id="demoRev">Try as the demo reviewer</button>
          <p class="muted small" style="text-align:center">Demo PIN ${esc(demo.pin)}. Sees only demo deals.</p>` : ''}
        </form></div>`;
      const f = $('#f');
      const dr = $('#demoRev');
      if (dr) dr.addEventListener('click', () => { f.u.value = demo.username; f.p.value = demo.password; f.requestSubmit(); });
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        busy(f.querySelector('button'), async () => {
          const r = await api('POST', '/api/reviewer/login', { username: f.u.value.trim(), password: f.p.value }, { wallet: false });
          store.set('reviewerKey', r.reviewerKey);
          store.set('reviewerName', r.reviewer.name);
          render();
        });
      });
      return;
    }
    let list;
    try {
      list = await api('GET', '/api/disputes', undefined, { key, wallet: false });
    } catch (err) {
      store.set('reviewerKey', null);
      throw new Error('Your reviewer login has ended. Please log in again.');
    }
    view.innerHTML = `<div class="narrow"><div class="page-head"><p class="muted small">Signed in as ${esc(store.get('reviewerName') || 'reviewer')}</p><h1>Disputes</h1><p class="muted">${list.length ? `${list.length} waiting for a decision` : 'Nothing to decide right now.'}</p></div>
      ${list.length ? `<ul class="list">${list.map((o) => {
        const st = o.stages.find((s) => s.status === 'disputed');
        return `<li><a class="row" href="/o/${o.id}?key=${encodeURIComponent(key)}" data-link><span class="row-icon locked">!</span>
          <span><span class="row-title">${esc(o.title)}</span><span class="row-sub">${esc(o.buyerName)}: ${esc(st.dispute.reason)}</span></span>
          <span class="row-amt"><span class="num">${fmt(st.amountCkb)}</span> CKB<br><span class="clock small" data-until="${st.actBy}"></span></span></a></li>`;
      }).join('')}</ul>` : `<div class="empty-art">${UI.art.shield({ size: 7 })}<p><b>All clear</b></p><p class="muted">New disputes show up here.</p></div>`}
      <div id="signups"></div>
      <button class="btn btn-ghost btn-block logout" id="lo" style="margin-top:24px">${UI.icons.logout}Log out</button></div>`;
    $$('[data-until]').forEach((c) => (c.textContent = 'decide in ' + left(Number(c.dataset.until))));
    // Team reviewers also see who has signed up (the demo reviewer gets a 403 and sees nothing).
    api('GET', '/api/admin/signups', undefined, { key, wallet: false }).then((r) => {
      const words = { ready: 'Active', needs_funding: 'Not activated', starting: 'Setting up', funding: 'Setting up', connecting: 'Setting up', failed: 'Setup failed' };
      const when = (t) => (t ? new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
      $('#signups').innerHTML = `<div class="page-head" style="margin-top:32px"><h1>Sign-ups</h1>
        <p class="muted">${r.total} people \u00b7 ${r.today} today \u00b7 ${r.active} active</p></div>
        ${r.people.length ? `<ul class="list">${r.people.map((p) => `<li class="row"><span class="row-icon ${p.status === 'ready' ? 'in' : ''}">${esc((p.name || '?')[0].toUpperCase())}</span>
          <span><span class="row-title">${esc(p.name)} <span class="muted">${esc(p.handle)}</span></span><span class="row-sub">Joined ${esc(when(p.joinedAt))} \u00b7 ${esc(words[p.status] || p.status)}${p.deals ? ` \u00b7 ${p.deals} deal${p.deals > 1 ? 's' : ''}` : ''}</span></span></li>`).join('')}</ul>`
          : '<p class="muted">No sign-ups yet.</p>'}`;
    }).catch(() => {});
    $('#lo').addEventListener('click', async () => {
      await api('POST', '/api/reviewer/logout', undefined, { key, wallet: false }).catch(() => {});
      store.set('reviewerKey', null);
      render();
    });
  }

  render();
  // Register this device so buyers can encrypt the seller's share of a lock secret to it.
  if (state.walletKey && state.me) setTimeout(() => deviceKey().catch(() => {}), 1500);
})();
