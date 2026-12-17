// Secrets and encryption at rest.
//
// The master key (32 random bytes, hex) never needs to sit on the server's disk:
//   - On Azure, set KEYVAULT_URL and the server reads its secrets from Azure Key Vault at start,
//     using the VM's own managed identity (no password stored anywhere).
//   - Otherwise PAYDUO_MASTER_KEY can come from the environment (handy on a laptop).
//   - With no master key at all, nothing is encrypted (local demos and tests only).
//
// seal()/open() use AES-256-GCM: anyone who copies the data files without the master key gets nothing useful.
const crypto = require('crypto');

const PREFIX = 'pdenc1:';

function keyFrom(hex) {
  if (!hex) return null;
  const k = Buffer.from(String(hex).trim(), 'hex');
  if (k.length !== 32) throw new Error('The master key must be 32 bytes written as 64 hex characters.');
  return k;
}

function seal(key, plain) {
  if (!key) return plain;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(Buffer.from(String(plain), 'utf8')), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

function isSealed(text) {
  return typeof text === 'string' && text.startsWith(PREFIX);
}

function open(key, text) {
  if (!isSealed(text)) return text;
  if (!key) throw new Error('This data is encrypted, but no master key was given (KEYVAULT_URL or PAYDUO_MASTER_KEY).');
  const raw = Buffer.from(text.slice(PREFIX.length), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ---------- Azure Key Vault, through the VM's managed identity ----------

const IMDS = 'http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net';

async function vaultToken() {
  const r = await fetch(IMDS, { headers: { Metadata: 'true' } });
  if (!r.ok) throw new Error(`Could not get a Key Vault token from Azure (${r.status}). Is the VM's managed identity turned on?`);
  return (await r.json()).access_token;
}

async function vaultGet(vaultUrl, name, token) {
  const r = await fetch(`${vaultUrl.replace(/\/$/, '')}/secrets/${name}?api-version=7.4`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Key Vault refused secret "${name}" (${r.status}). Does the VM have the "Key Vault Secrets" role?`);
  return (await r.json()).value;
}

async function vaultSet(vaultUrl, name, value, token) {
  const r = await fetch(`${vaultUrl.replace(/\/$/, '')}/secrets/${name}?api-version=7.4`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value }),
  });
  if (!r.ok) throw new Error(`Could not save secret "${name}" in Key Vault (${r.status}).`);
}

// Fills process.env from Key Vault: PAYDUO_MASTER_KEY, HUB_PASSWORD, TOLU_PASSWORD, WALLET_PASSWORD.
const NAMES = { 'payduo-master-key': 'PAYDUO_MASTER_KEY', 'hub-password': 'HUB_PASSWORD', 'tolu-password': 'TOLU_PASSWORD', 'wallet-password': 'WALLET_PASSWORD' };

async function loadFromVault(vaultUrl = process.env.KEYVAULT_URL) {
  if (!vaultUrl) return false;
  const token = await vaultToken();
  for (const [name, env] of Object.entries(NAMES)) {
    const v = await vaultGet(vaultUrl, name, token);
    if (v) process.env[env] = v;
  }
  return true;
}

module.exports = { keyFrom, seal, open, isSealed, vaultToken, vaultGet, vaultSet, loadFromVault, NAMES };
