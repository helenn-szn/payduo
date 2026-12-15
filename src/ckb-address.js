// Turns a normal CKB address (ckt1... on testnet, ckb1... on mainnet) into the "lock script"
// Fiber needs when it pays a channel out to that address.
// Supports the current full format and the old short format. Fiber only accepts the standard
// single-signature lock (secp256k1_blake160) for this, so other address types are refused.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const SECP256K1_BLAKE160 = '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8';
const HASH_TYPES = { 0: 'data', 1: 'type', 2: 'data1', 4: 'data2' };

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(data, from, to) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error('bad padding');
  return out;
}

function decodeBech32(address) {
  const addr = address.trim();
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) throw new Error('mixed case');
  const lower = addr.toLowerCase();
  const pos = lower.lastIndexOf('1');
  if (pos < 1 || pos + 7 > lower.length) throw new Error('bad separator');
  const hrp = lower.slice(0, pos);
  const data = [];
  for (const c of lower.slice(pos + 1)) {
    const v = CHARSET.indexOf(c);
    if (v === -1) throw new Error('bad character');
    data.push(v);
  }
  const check = polymod(hrpExpand(hrp).concat(data));
  const variant = check === BECH32M_CONST ? 'bech32m' : check === BECH32_CONST ? 'bech32' : null;
  if (!variant) throw new Error('bad checksum');
  return { hrp, variant, bytes: Buffer.from(convertBits(data.slice(0, -6), 5, 8)) };
}

function addressToScript(address, network = 'testnet') {
  let decoded;
  try {
    decoded = decodeBech32(String(address || ''));
  } catch (err) {
    throw new Error(`That is not a valid CKB address (${err.message}).`);
  }
  const wantHrp = network === 'mainnet' ? 'ckb' : 'ckt';
  if (decoded.hrp !== wantHrp)
    throw new Error(`That address is for the wrong network. Use a ${network} address starting with "${wantHrp}1".`);

  const b = decoded.bytes;
  let script;
  if (b[0] === 0x00 && decoded.variant === 'bech32m') {
    // Full format: 0x00 | code_hash (32 bytes) | hash_type (1 byte) | args
    if (b.length < 34) throw new Error('That CKB address is too short.');
    const hashType = HASH_TYPES[b[33]];
    if (!hashType) throw new Error('That CKB address has an unknown script type.');
    script = { code_hash: '0x' + b.subarray(1, 33).toString('hex'), hash_type: hashType, args: '0x' + b.subarray(34).toString('hex') };
  } else if (b[0] === 0x01 && decoded.variant === 'bech32') {
    // Old short format: 0x01 | code index | args. Index 0 is the standard single-signature lock.
    if (b[1] !== 0x00) throw new Error('Only standard CKB wallet addresses are supported for withdrawals.');
    script = { code_hash: SECP256K1_BLAKE160, hash_type: 'type', args: '0x' + b.subarray(2).toString('hex') };
  } else {
    throw new Error('This CKB address format is not supported. Use a full address starting with ckt1q...');
  }

  if (script.code_hash !== SECP256K1_BLAKE160 || script.hash_type !== 'type' || script.args.length !== 42)
    throw new Error('Fiber can only pay out to a standard CKB wallet address (single signature). Try the address from Neuron, JoyID or ckb-cli.');
  return script;
}

// For tests: build a full-format testnet address from 20 bytes of args.
function scriptToAddress(argsHex, hrp = 'ckt') {
  const payload = Buffer.concat([
    Buffer.from([0x00]),
    Buffer.from(SECP256K1_BLAKE160.slice(2), 'hex'),
    Buffer.from([0x01]),
    Buffer.from(argsHex.replace(/^0x/, ''), 'hex'),
  ]);
  return encode(hrp, payload);
}

function encode(hrp, bytes) {
  let acc = 0;
  let bits = 0;
  const data = [];
  for (const v of bytes) {
    acc = (acc << 8) | v;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const mod = polymod(hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ BECH32M_CONST;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((mod >> (5 * (5 - i))) & 31);
  return hrp + '1' + data.concat(checksum).map((d) => CHARSET[d]).join('');
}

module.exports = { addressToScript, scriptToAddress, SECP256K1_BLAKE160 };
