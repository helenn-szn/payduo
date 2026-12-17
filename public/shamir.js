// 2-of-3 secret sharing (Shamir) over GF(256), byte by byte.
// A 32-byte lock secret P is split into shares s1, s2, s3 (x = 1, 2, 3). Any two rebuild P; one alone
// says nothing about it. PayDuo: s1 stays with the buyer, s2 goes to PayDuo, s3 is encrypted so only
// the seller's device can read it. Works in the browser (window.PD_SHAMIR) and in Node (require).
(function (root) {
  // GF(256) with the AES polynomial x^8 + x^4 + x^3 + x + 1.
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0); // multiply by generator 3
    x &= 0xff;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
  const div = (a, b) => {
    if (b === 0) throw new Error('divide by zero');
    return a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255];
  };

  const toHex = (u8) => '0x' + Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
  const fromHex = (h) => {
    const s = String(h || '').replace(/^0x/, '');
    if (!/^[0-9a-f]*$/i.test(s) || s.length % 2) throw new Error('not hex');
    return Uint8Array.from(s.match(/../g) || [], (b) => parseInt(b, 16));
  };

  // f(x) = P + a*x for a random a, per byte. Shares are f(1), f(2), f(3).
  function split(secret, random) {
    const P = typeof secret === 'string' ? fromHex(secret) : secret;
    const a = random(P.length);
    const shares = [1, 2, 3].map((xi) => P.map((p, k) => p ^ mul(a[k], xi)));
    return shares.map(toHex);
  }

  // Lagrange at 0 from two points (xa, ya), (xb, yb): P = ya*xb/(xa+xb) + yb*xa/(xa+xb).
  function combine(xa, shareA, xb, shareB) {
    const A = fromHex(shareA);
    const B = fromHex(shareB);
    if (A.length !== B.length || xa === xb) throw new Error('bad shares');
    const den = xa ^ xb;
    const la = div(xb, den);
    const lb = div(xa, den);
    return toHex(A.map((ya, k) => mul(ya, la) ^ mul(B[k], lb)));
  }

  const api = { split, combine, toHex, fromHex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PD_SHAMIR = api;
})(typeof window !== 'undefined' ? window : globalThis);
