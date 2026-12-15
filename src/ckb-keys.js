// Making a brand-new CKB key for a new user's wallet, and working out its address.
const crypto = require('crypto');
const { blake2b } = require('@noble/hashes/blake2b');
const { scriptToAddress, SECP256K1_BLAKE160 } = require('./ckb-address');

const PERSONAL = new TextEncoder().encode('ckb-default-hash');
const ckbHash = (bytes) => Buffer.from(blake2b(bytes, { dkLen: 32, personalization: PERSONAL }));

function pubkeyFromPrivkey(privHex) {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(privHex.replace(/^0x/, ''), 'hex'));
  return ecdh.getPublicKey(null, 'compressed');
}

function lockArgFromPrivkey(privHex) {
  return '0x' + ckbHash(pubkeyFromPrivkey(privHex)).subarray(0, 20).toString('hex');
}

function newKey(network = 'testnet') {
  let priv;
  do priv = crypto.randomBytes(32);
  while (priv.every((b) => b === 0));
  const privHex = priv.toString('hex');
  const lockArg = lockArgFromPrivkey(privHex);
  return {
    privHex, // stored only in the user's own wallet folder (the Fiber node encrypts it on first start)
    lockArg,
    lockScript: { code_hash: SECP256K1_BLAKE160, hash_type: 'type', args: lockArg },
    address: scriptToAddress(lockArg, network === 'mainnet' ? 'ckb' : 'ckt'),
  };
}

module.exports = { newKey, lockArgFromPrivkey, ckbHash };

// A Fiber node's network ID (peer id): base58 of [0x12, 0x20] + sha256(compressed public key).
// Needed because a node that doesn't announce its address shows "addresses: none".
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(buf) {
  let n = BigInt('0x' + Buffer.from(buf).toString('hex'));
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of buf) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out;
}
function peerIdFromPubkey(pubkeyHex) {
  const digest = crypto.createHash('sha256').update(Buffer.from(pubkeyHex.replace(/^0x/, ''), 'hex')).digest();
  return base58(Buffer.concat([Buffer.from([0x12, 0x20]), digest]));
}
// The local address to reach a node on this computer.
function localAddress(info, p2pPort) {
  const listed = (info.addresses || []).find((a) => a.includes('/tcp/'));
  if (listed) return listed.replace('/ip4/0.0.0.0/', '/ip4/127.0.0.1/');
  if (!p2pPort) throw new Error('This node shows no address and no p2pPort is set for it in config.json.');
  return `/ip4/127.0.0.1/tcp/${p2pPort}/p2p/${peerIdFromPubkey(info.pubkey)}`;
}
module.exports.peerIdFromPubkey = peerIdFromPubkey;
module.exports.localAddress = localAddress;
