// Checks that every wallet node and the payout partner (hub) node are running, and shows their channels.
// Run: npm run check-nodes

const { loadConfig } = require('../server');
const { FiberClient, hexToCkb } = require('../src/fiber');

const config = loadConfig();

async function report(label, client) {
  console.log(`\n=== ${label} (${client.url}) ===`);
  try {
    const info = await client.nodeInfo();
    console.log(`Running: version ${info.version}`);
    console.log(`Node id (pubkey): ${info.pubkey}`);
    console.log(`Addresses: ${(info.addresses || []).join(', ') || 'none'}`);
    const { channels } = await client.call('list_channels', {});
    if (!channels.length) console.log('Channels: none yet');
    for (const c of channels) {
      console.log(
        `Channel with ${String(c.pubkey || c.peer_id || '?').slice(0, 12)}...: ${c.state.state_name}, ` +
          `can send ${hexToCkb(c.local_balance)} CKB, can receive ${hexToCkb(c.remote_balance)} CKB` +
          (c.failure_detail ? `, problem: ${c.failure_detail}` : '')
      );
    }
  } catch (err) {
    console.log(`NOT REACHABLE: ${err.message}`);
  }
}

(async () => {
  console.log(`Using ${config.file}`);
  for (const w of config.wallets || []) await report(`${w.name} wallet (${w.handle})`, new FiberClient(w.rpcUrl, w.name));
  if (config.bankDesk && config.bankDesk.rpcUrl) await report('Hub / payout partner', new FiberClient(config.bankDesk.rpcUrl, 'hub'));
  console.log('\nEvery wallet needs a ChannelReady channel with the hub: one it can send through and one it can receive through.');
})();
