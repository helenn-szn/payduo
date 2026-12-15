// Connects every wallet node to the hub node (the payout partner's node) and opens channels.
//
//   npm run connect-nodes -- 500 500
//     first number:  CKB each wallet puts in its own channel to the hub (what it can SEND)
//     second number: CKB the hub puts in a channel to each wallet (what the wallet can RECEIVE)
//
// All payments between wallets go wallet -> hub -> wallet. The hub only passes payments on;
// it cannot keep them. Channels are public so Fiber can find the route.

const { loadConfig } = require('../server');
const { FiberClient, ckbToHex, hexToCkb } = require('../src/fiber');
const { localAddress } = require('../src/ckb-keys');

const config = loadConfig();
const sendCkb = Number(process.argv[2] || 500);
const receiveCkb = Number(process.argv[3] || sendCkb);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const local = (addr) => addr.replace('/ip4/0.0.0.0/', '/ip4/127.0.0.1/');

async function openAndWait(from, toInfo, amount, label) {
  console.log(`  Opening ${label} with ${amount} CKB...`);
  const r = await from.call('open_channel', { pubkey: toInfo.pubkey, funding_amount: ckbToHex(amount), public: true });
  console.log(`  Requested (temporary id ${r.temporary_channel_id}). Waiting for the CKB testnet to confirm it...`);
  for (let i = 0; i < 90; i++) {
    await sleep(10000);
    const { channels } = await from.call('list_channels', { pubkey: toInfo.pubkey });
    const mine = channels.find((c) => hexToCkb(c.local_balance) >= amount * 0.9 || c.state.state_name !== 'ChannelReady');
    if (!mine) continue;
    process.stdout.write(`    ${mine.state.state_name}\n`);
    if (mine.state.state_name === 'ChannelReady') return;
    if (mine.failure_detail) throw new Error(mine.failure_detail);
  }
  throw new Error('Not ready after 15 minutes. Run "npm run check-nodes" later.');
}

(async () => {
  try {
    if (!config.bankDesk || !config.bankDesk.rpcUrl) throw new Error('Set bankDesk.rpcUrl (the hub node) in config.json first.');
    const hub = new FiberClient(config.bankDesk.rpcUrl, 'hub');
    const hubInfo = await hub.nodeInfo();
    const hubAddr = localAddress(hubInfo, config.bankDesk.p2pPort);
    console.log(`Hub address: ${hubAddr}`);

    // The demo wallets in config.json. (People who sign up are connected automatically.)
    for (const w of config.wallets) {
      console.log(`\n${w.name} (${w.handle})`);
      const client = new FiberClient(w.rpcUrl, w.name);
      let info;
      try {
        info = await client.nodeInfo();
      } catch {
        console.log('  Not running, skipped.');
        continue;
      }
      await client.call('connect_peer', { address: hubAddr });
      await sleep(2000);
      await openAndWait(client, hubInfo, sendCkb, `the wallet's channel to the hub (for sending)`);
      try {
        await openAndWait(hub, info, receiveCkb, `the hub's channel to the wallet (for receiving)`);
      } catch (err) {
        console.log(`  Could not open the receiving channel: ${err.message}`);
        console.log('  The wallet can still send. Ask in the Build on CKB Telegram group how to add receiving capacity.');
      }
    }
    console.log('\nDone. Run "npm run check-nodes" to see everything.');
  } catch (err) {
    console.error(`Could not set up the channels: ${err.message}`);
    process.exit(1);
  }
})();
