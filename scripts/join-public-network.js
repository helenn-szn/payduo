#!/usr/bin/env node
// Connect the PayDuo hub to Fiber testnet nodes that PayDuo does not run, and open a public channel,
// so PayDuo wallets can pay invoices from outside PayDuo and outside wallets can route to PayDuo.
//
// Run on the server:  sudo docker exec payduo node scripts/join-public-network.js [fundingCkb]
// Safe to run again: it skips peers and channels that already exist.

const fs = require('fs');
const path = require('path');
const { FiberClient } = require('../src/fiber');

const CONFIG = process.env.PAYDUO_CONFIG || 'config.json';
const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', CONFIG), 'utf8'));
const hubUrl = (config.bankDesk || {}).rpcUrl;
if (!hubUrl) { console.error('No hub (bankDesk.rpcUrl) in the config.'); process.exit(1); }
const hub = new FiberClient(hubUrl, 'hub');
const fundingCkb = Number(process.argv[2] || 500);

// Public testnet nodes run by the Fiber team (the bootnodes in fnn's own testnet config).
function publicNodes() {
  const yml = [path.join(process.env.APP_DIR || '/app', 'bin/config/testnet/config.yml'), path.join(__dirname, '..', 'bin/config/testnet/config.yml')].find((f) => fs.existsSync(f));
  const found = yml ? [...fs.readFileSync(yml, 'utf8').matchAll(/"(\/ip4\/[^"]+\/p2p\/[A-Za-z0-9]+)"/g)].map((m) => m[1]) : [];
  return found.length ? found : [
    '/ip4/54.179.226.154/tcp/8228/p2p/Qmes1EBD4yNo9Ywkfe6eRw9tG1nVNGLDmMud1xJMsoYFKy',
    '/ip4/16.163.7.105/tcp/8228/p2p/QmdyQWjPtbK4NWWsvy8s69NGJaQULwgeQDT5ZpNDrTNaeV',
  ];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (ckb) => '0x' + BigInt(Math.round(ckb * 1e8)).toString(16);

(async () => {
  const me = await hub.nodeInfo();
  console.log(`Hub ${me.pubkey || me.node_id} (fnn ${me.version})`);
  const targets = publicNodes();
  for (const addr of targets) {
    try {
      await hub.call('connect_peer', { address: addr });
      console.log(`Connected (or already connected) to ${addr}`);
    } catch (err) {
      console.log(`Could not connect to ${addr}: ${err.message}`);
    }
  }
  await sleep(3000);
  const peers = (await hub.call('list_peers', {})).peers || [];
  const ids = targets.map((a) => a.split('/p2p/')[1]);
  const external = peers.filter((p) => ids.some((id) => JSON.stringify(p).includes(id)));
  if (!external.length) { console.log('None of the public nodes answered. Try again later.'); process.exit(2); }

  const chans = (await hub.listChannels()).channels || [];
  for (const p of external.slice(0, 1)) {
    const has = chans.find((c) => c.pubkey === p.pubkey && !/CLOSED/i.test(c.state.state_name));
    if (has) { console.log(`Channel with ${p.pubkey.slice(0, 12)}… already ${has.state.state_name}`); continue; }
    try {
      const r = await hub.call('open_channel', { pubkey: p.pubkey, funding_amount: hex(fundingCkb), public: true });
      console.log(`Opening a public ${fundingCkb} CKB channel with ${p.pubkey.slice(0, 12)}…: ${JSON.stringify(r)}`);
      console.log('It is ready after the funding transaction confirms on CKB (a few minutes). Check /proof.');
    } catch (err) {
      console.log(`Could not open a channel with ${p.pubkey.slice(0, 12)}…: ${err.message}`);
    }
  }
  try {
    const g = await hub.call('graph_nodes', { limit: '0x64' });
    console.log(`The hub can see ${(g.nodes || []).length} nodes in the public Fiber testnet graph.`);
  } catch { /* older nodes */ }
})().catch((err) => { console.error(err.message); process.exit(1); });
