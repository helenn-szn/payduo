// PayDuo look and feel: line icons, pixel illustrations (same pixel style as the logo) and sounds.
(() => {
  'use strict';

  // ---------- Line icons (24 x 24, drawn with currentColor) ----------
  const line = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true" class="ico">${d}</svg>`;
  const icons = {
    wallet: line('<rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1.2" fill="currentColor" stroke="none"/>'),
    deals: line('<path d="M12 3 4.5 6v5.5c0 4.4 3.2 8 7.5 9.5 4.3-1.5 7.5-5.1 7.5-9.5V6z"/><path d="m8.6 12 2.4 2.4 4.4-4.6"/>'),
    activity: line('<path d="M3 12h3.5l2.5-6 5 12 2.5-6H21"/>'),
    profile: line('<circle cx="12" cy="8.5" r="3.6"/><path d="M4.8 20c1.2-3.7 4-5.6 7.2-5.6s6 1.9 7.2 5.6"/>'),
    plus: line('<path d="M12 5v14M5 12h14"/>'),
    lock: line('<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><path d="M12 14.5v2"/>'),
    split: line('<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5V12h8.5"/>'),
    steps: line('<path d="M4 19h5v-5h5V9h6"/><circle cx="20" cy="5.5" r="1.5"/>'),
    item: line('<path d="M4 8.5 12 4l8 4.5v7L12 20l-8-4.5z"/><path d="M4 8.5 12 13l8-4.5M12 13v7"/>'),
    service: line('<path d="M14.5 5.5a4 4 0 0 0-5.3 5.3L4 16l4 4 5.2-5.2a4 4 0 0 0 5.3-5.3l-2.6 2.6-2.8-.6-.6-2.8z"/>'),
    check: line('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
    back: line('<path d="M15 5 8 12l7 7"/>'),
    sound: line('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
    mute: line('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>'),
    logout: line('<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/><path d="M10 16l-4-4 4-4M6 12h10"/>'),
  };

  // ---------- Pixel illustrations ----------
  // Rows of characters: A = lime, K = black detail, . = empty.
  // Every sprite gets a dark-green shadow one pixel down and right, like the logo.
  const LIME = '#A6F05A';
  const SHADOW = '#3E8F45';
  const INK = '#000000';
  function pix(rows, { size = 10, label = '', cls = '' } = {}) {
    const w = Math.max(...rows.map((r) => r.length)) + 1;
    const h = rows.length + 1;
    let shadow = '';
    let body = '';
    rows.forEach((r, y) => [...r].forEach((c, x) => {
      if (c === '.') return;
      shadow += `<rect x="${x + 1}" y="${y + 1}" width="1" height="1"/>`;
      body += `<rect x="${x}" y="${y}" width="1" height="1" fill="${c === 'K' ? INK : LIME}"/>`;
    }));
    const aria = label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"';
    return `<svg class="pix ${cls}" ${aria} viewBox="0 0 ${w} ${h}" width="${w * size}" height="${h * size}" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg"><g fill="${SHADOW}">${shadow}</g>${body}</svg>`;
  }

  const sprites = {
    shield: [
      '......AAAA......',
      '...AAAAAAAAAA...',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAKAA..',
      '..AAAAAAAAKKAA..',
      '..AAAAAAAKKAAA..',
      '..AAKAAAKKAAAA..',
      '..AAKKAKKAAAAA..',
      '...AAKKKAAAAA...',
      '...AAAKAAAAAA...',
      '....AAAAAAAA....',
      '.....AAAAAA.....',
      '......AAAA......',
      '.......AA.......',
    ],
    box: [
      '..AAAAAAAAAAAA..',
      '.AAAAAAKKAAAAAA.',
      '.AAAAAAKKAAAAAA.',
      '.KKKKKKKKKKKKKK.',
      '.AAAAAAKKAAAAAA.',
      '.AAAAAAKKAAAAAA.',
      '.AAAAAAKKAAAAAA.',
      '.AAAAAAAAAAAAAA.',
      '.AAAAAAAAAKKKKA.',
      '.AAAAAAAAAAAAAA.',
      '..AAAAAAAAAAAA..',
    ],
    receipt: [
      '..AAAAAAAAAAA..',
      '..AAAAAAAAAAA..',
      '..AKKKKKKKKKA..',
      '..AAAAAAAAAAA..',
      '..AKKKKKKAAAA..',
      '..AAAAAAAAAAA..',
      '..AKKKKKKKKKA..',
      '..AAAAAAAAAAA..',
      '..AKKKKAAKKKA..',
      '..AAAAAAAAAAA..',
      '..AA.AA.AA.AA..',
    ],
    wallet: [
      '....AAAAAAAA....',
      '..AAAAAAAAAAAA..',
      '..KKKKKKKKKKKK..',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAKKKKA',
      '..AAAAAAAAAKAAKA',
      '..AAAAAAAAAKKKKA',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAAAA..',
    ],
    check: [
      '..............AA',
      '.............AAA',
      '............AAA.',
      '...........AAA..',
      'AA........AAA...',
      'AAA......AAA....',
      '.AAA....AAA.....',
      '..AAA..AAA......',
      '...AAAAAA.......',
      '....AAAA........',
      '.....AA.........',
    ],
    person: [
      '.....AAAA.....',
      '....AAAAAA....',
      '....AAKKAA....',
      '....AAAAAA....',
      '.....AAAA.....',
      '..............',
      '...AAAAAAAA...',
      '..AAAAAAAAAA..',
      '.AAAAAAAAAAAA.',
      '.AAAAAAAAAAAA.',
    ],
    coins: [
      '....AAAAAAAA....',
      '..AAAAAAAAAAAA..',
      '..AAAAKKKKAAAA..',
      '..AAAAAAAAAAAA..',
      '..KKKKKKKKKKKK..',
      '..AAAAAAAAAAAA..',
      '..KKKKKKKKKKKK..',
      '..AAAAAAAAAAAA..',
      '..KKKKKKKKKKKK..',
      '..AAAAAAAAAAAA..',
      '....AAAAAAAA....',
    ],
    lockBig: [
      '.....AAAAAA.....',
      '....AA....AA....',
      '....AA....AA....',
      '....AA....AA....',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAAAA..',
      '..AAAAAKKAAAAA..',
      '..AAAAAKKAAAAA..',
      '..AAAAAKKAAAAA..',
      '..AAAAAAAAAAAA..',
      '..AAAAAAAAAAAA..',
    ],
  };
  const art = {};
  for (const [k, rows] of Object.entries(sprites)) art[k] = (opts) => pix(rows, opts);

  // ---------- Sounds (made in the browser, no files) ----------
  let ctx = null;
  const on = () => { try { return localStorage.getItem('payduo.sound') !== 'off'; } catch { return true; } };
  function audio() {
    if (!ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ctx = new C();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  function tone(freq, start, dur, { type = 'sine', vol = 0.12, slide = 0 } = {}) {
    const a = audio();
    if (!a) return;
    const t = a.currentTime + start;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(freq * slide, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(a.destination);
    o.start(t);
    o.stop(t + dur + 0.02);
  }
  const sound = {
    enabled: on,
    set(v) { try { localStorage.setItem('payduo.sound', v ? 'on' : 'off'); } catch { /* private mode */ } },
    tap() { if (on()) tone(520, 0, 0.06, { type: 'triangle', vol: 0.05 }); },
    success() {
      if (!on()) return;
      tone(784, 0, 0.18, { vol: 0.1 });
      tone(1047, 0.09, 0.22, { vol: 0.1 });
      tone(1568, 0.19, 0.35, { vol: 0.08 });
    },
    coin() {
      if (!on()) return;
      tone(988, 0, 0.08, { type: 'square', vol: 0.04 });
      tone(1319, 0.07, 0.25, { type: 'square', vol: 0.04 });
    },
    error() {
      if (!on()) return;
      tone(220, 0, 0.12, { type: 'triangle', vol: 0.09 });
      tone(180, 0.13, 0.16, { type: 'triangle', vol: 0.09 });
    },
    whoosh() { if (on()) tone(300, 0, 0.22, { type: 'sine', vol: 0.06, slide: 3 }); },
  };

  window.PD_UI = { icons, art, sound };
})();
