// Creates a brand-new Fiber wallet (its own Fiber node) for every person who signs up.
//
// For each new user, step by step:
//   1. starting:   make a new CKB key, write a node config with free ports, start the Fiber node
//      needs_funding: waits for the user to tap "Add CKB" in the app
//   2. funding:    send the wallet a little starter CKB on the CKB chain (a new Fiber wallet needs
//                  about 100 CKB of its own before it can join a payment channel)
//   3. connecting: the hub connects to the new wallet and opens a payment channel to it
//   4. ready
//
// Steps 2 and 3 wait for the CKB chain twice, which takes a few minutes. To make sign-up fast, the
// host keeps a small pool of spare wallets that are already set up ("ready spares"). A new user
// takes one of those, so activating takes seconds, and a replacement is set up in the background.
//
// Mode "fnn" runs real Fiber nodes on this computer. Mode "mock" asks the pretend Fiber server
// (npm run mock) for a new pretend node instead, for testing.

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { FiberClient, ckbToHex, hexToCkb } = require('./fiber');
const { newKey, localAddress } = require('./ckb-keys');
const crypto = require('crypto');
const os = require('os');
const secrets = require('./secrets');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const READY = new Set(['ChannelReady', 'CHANNEL_READY']);

// Child processes must not inherit PayDuo's own secrets.
function cleanEnv() {
  const env = { ...process.env };
  for (const k of ['PAYDUO_MASTER_KEY', 'HUB_PASSWORD', 'TOLU_PASSWORD', 'WALLET_PASSWORD', 'REVIEWER_KEY']) delete env[k];
  return env;
}

class WalletHost {
  constructor({ config, store, registry, dataDir }) {
    this.config = config;
    this.store = store;
    this.registry = registry;
    this.masterKey = config.masterKey || null;
    this.opts = {
      mode: 'mock',
      firstPort: 8300,
      starterCkb: 200,
      channelCkb: 300,
      ckbRpcUrl: 'https://testnet.ckb.dev/',
      network: config.network || 'testnet',
      ...(config.walletHost || {}),
    };
    this.dataDir = dataDir;
    this.procs = new Map();
    this.store.data.spares = this.store.data.spares || []; // wallets set up ahead of time, not yet given to anyone
    this.poolSize = Number(this.opts.poolSize ?? (this.opts.mode === 'mock' ? 0 : 2));
    this.filling = false;
    this.hub = config.bankDesk && config.bankDesk.rpcUrl ? new FiberClient(config.bankDesk.rpcUrl, 'hub') : null;
  }

  enabled() {
    return Boolean(this.config.signup && this.config.signup.enabled !== false && this.hub);
  }

  users() {
    return Object.values(this.store.data.users);
  }

  spares() {
    return this.store.data.spares;
  }

  nextPort() {
    const used = new Set([...this.users(), ...this.spares()].map((u) => u.rpcPort));
    let p = this.opts.firstPort;
    while (used.has(p)) p += 10;
    return p;
  }

  setStep(user, status, extra = {}) {
    user.setup = { ...(user.setup || {}), status, ...extra, at: Date.now() };
    if (status !== 'failed') delete user.setup.error;
    if (user.spare) {
      this.store.save(); // a spare lives in store.data.spares, not in users
      return;
    }
    this.store.data.users[user.id] = user;
    this.store.save();
    const w = this.registry.get(user.id);
    if (w) w.setup = user.setup;
  }

  // Start setting up a new user's wallet. Runs in the background; progress is saved on user.setup.
  create(user) {
    if (this.takeSpare(user)) return user;
    const port = this.nextPort();
    user.rpcPort = port;
    user.p2pPort = port + 1;
    user.rpcUrl = `http://127.0.0.1:${port}`;
    const key = newKey(this.opts.network);
    user.ckbAddress = key.address;
    user.lockArg = key.lockArg;
    // Each wallet's node key gets its own random password, kept encrypted with the master key.
    if (this.masterKey) user.nodePass = secrets.seal(this.masterKey, crypto.randomBytes(24).toString('hex'));
    this.setStep(user, 'starting');
    this.start(user, key.privHex).catch((err) => this.setStep(user, 'failed', { error: err.message }));
    return user;
  }

  // The user taps "Add CKB" to activate: starter CKB, then the payment channel.
  activate(user) {
    const st = user.setup && user.setup.status;
    if (st !== 'needs_funding' && st !== 'failed') return user;
    this.setStep(user, user.setup.funded ? 'connecting' : 'funding');
    this.fundAndConnect(user).catch((err) => this.setStep(user, 'failed', { error: err.message }));
    return user;
  }

  retry(user) {
    if (!user.setup || user.setup.status !== 'failed') return user;
    if (!user.pubkey) {
      this.setStep(user, 'starting');
      this.start(user, null).catch((err) => this.setStep(user, 'failed', { error: err.message }));
      return user;
    }
    return this.activate(user);
  }

  // ---------- spare wallets, set up ahead of time ----------

  // Gives the new user a spare wallet that is already funded and connected. Returns false if none is ready.
  takeSpare(user) {
    const list = this.spares();
    const i = list.findIndex((s) => s.setup && s.setup.status === 'ready');
    if (i < 0) {
      this.fillPool();
      return false;
    }
    const [s] = list.splice(i, 1);
    for (const k of ['nodeId', 'rpcPort', 'p2pPort', 'rpcUrl', 'ckbAddress', 'lockArg', 'nodePass', 'pubkey']) if (s[k] !== undefined) user[k] = s[k];
    // Already funded and connected: "Add CKB" only has to send the first CKB, over Fiber, in seconds.
    this.setStep(user, 'needs_funding', { funded: true, prewarmed: true });
    this.fillPool();
    return true;
  }

  // Keeps poolSize spare wallets set up, one at a time, in the background.
  fillPool() {
    if (this.filling || !this.poolSize || !this.hub) return;
    this.filling = true;
    (async () => {
      try {
        for (;;) {
          const list = this.spares();
          const broken = list.find((s) => s.setup && s.setup.status === 'failed');
          if (broken && Date.now() - broken.setup.at < 5 * 60 * 1000) break; // wait a bit before retrying a failed one
          if (broken) {
            await this.buildSpare(broken);
            continue;
          }
          const busy = list.find((s) => s.setup && s.setup.status !== 'ready');
          if (busy) {
            await this.buildSpare(busy); // was interrupted (e.g. by a restart): carry on
            continue;
          }
          if (list.length >= this.poolSize) break;
          await this.buildSpare(this.newSpare());
        }
      } catch (err) {
        console.error(`Spare wallet setup stopped: ${err.message}`);
      } finally {
        this.filling = false;
      }
    })();
    // Check again later, in case a spare failed or one was taken while busy.
    if (!this.poolTimer) this.poolTimer = setInterval(() => this.fillPool(), 5 * 60 * 1000);
    if (this.poolTimer.unref) this.poolTimer.unref();
  }

  newSpare() {
    const port = this.nextPort();
    const key = newKey(this.opts.network);
    const s = { spare: true, nodeId: 'spare_' + crypto.randomBytes(5).toString('hex'), rpcPort: port, p2pPort: port + 1, rpcUrl: `http://127.0.0.1:${port}`, ckbAddress: key.address, lockArg: key.lockArg, name: 'spare', handle: 'spare', setup: { status: 'starting', at: Date.now() } };
    if (this.masterKey) s.nodePass = secrets.seal(this.masterKey, crypto.randomBytes(24).toString('hex'));
    if (this.opts.mode !== 'mock') this.writeNodeFiles(s, key.privHex); // the key goes straight into the node's own key file
    this.spares().push(s);
    this.store.save();
    return s;
  }

  async buildSpare(s) {
    try {
      if (!s.pubkey) {
        this.setStep(s, 'starting');
        await this.start(s, null); // key file already written by newSpare
      } else if (this.opts.mode !== 'mock') {
        try { await this.client(s).nodeInfo(); } catch { this.startNode(s); await this.waitFor(async () => this.client(s).nodeInfo(), 90, 'The spare wallet did not start.'); }
      }
      this.setStep(s, s.setup.funded ? 'connecting' : 'funding');
      await this.fundAndConnect(s);
    } catch (err) {
      this.setStep(s, 'failed', { error: err.message });
      throw err;
    }
  }

  client(user) {
    return new FiberClient(user.rpcUrl, `${user.name}'s wallet`);
  }

  // 1. Start the user's own Fiber node.
  async start(user, privHex) {
    if (this.opts.mode === 'mock') {
      await this.hub.call('mock_add_node', { name: user.nodeId || user.id, port: user.rpcPort });
    } else {
      this.writeNodeFiles(user, privHex);
      this.startNode(user);
    }
    const info = await this.waitFor(async () => this.client(user).nodeInfo(), 90, 'The wallet did not start.');
    user.pubkey = info.pubkey;
    this.setStep(user, 'needs_funding');
  }

  // 2 and 3. Starter CKB on chain, then the hub opens a payment channel to the wallet.
  async fundAndConnect(user) {
    const client = this.client(user);
    const info = await client.nodeInfo();
    if (!user.setup.funded) {
      if (this.opts.mode !== 'mock') {
        await this.sendStarterCkb(user.ckbAddress);
        await this.waitFor(async () => (await this.chainCapacity(user.lockArg)) >= this.opts.starterCkb, 600, 'The starter CKB did not arrive in 10 minutes.', 3);
      } else {
        await sleep(800);
      }
      this.setStep(user, 'connecting', { funded: true });
    }
    const hasReady = async () => ((await client.listChannels()).channels || []).some((c) => READY.has(c.state && c.state.state_name));
    if (!(await hasReady())) {
      if (this.opts.mode !== 'mock') {
        await this.hub.call('connect_peer', { address: localAddress(info, user.p2pPort) });
        await sleep(1500);
        await this.hub.call('open_channel', { pubkey: info.pubkey, funding_amount: ckbToHex(this.opts.channelCkb), public: true });
      }
      await this.waitFor(hasReady, 1200, 'The payment channel was not ready after 20 minutes.', 3);
    }
    this.setStep(user, 'ready');
    if (user.spare) return; // a spare waits for its owner; the first CKB is sent when someone takes it
    // The user's first CKB to spend (what they asked for when they tapped "Add CKB").
    if (this.onReady) await this.onReady(user).catch((err) => console.error(`First CKB for ${user.handle} failed: ${err.message}`));
  }

  async waitFor(fn, seconds, message, everySec = 2) {
    const until = Date.now() + seconds * 1000;
    let lastErr = null;
    while (Date.now() < until) {
      try {
        const v = await fn();
        if (v) return v;
      } catch (err) {
        lastErr = err;
      }
      await sleep(everySec * 1000);
    }
    throw new Error(message + (lastErr ? ` (${lastErr.message})` : ''));
  }

  // ---------- real Fiber nodes ----------

  nodeDir(user) {
    return path.join(this.opts.baseDir || path.join(this.dataDir, 'wallets'), user.nodeId || user.id);
  }

  writeNodeFiles(user, privHex) {
    const dir = this.nodeDir(user);
    fs.mkdirSync(path.join(dir, 'ckb'), { recursive: true });
    const keyFile = path.join(dir, 'ckb', 'key');
    if (privHex && !fs.existsSync(keyFile)) fs.writeFileSync(keyFile, privHex + '\n', { mode: 0o600 });
    if (!this.opts.configTemplate) throw new Error('walletHost.configTemplate is not set in config.json.');
    let yml = fs.readFileSync(this.opts.configTemplate, 'utf8');
    yml = yml.replace(/(\/ip4\/[0-9.]+\/tcp\/)8228/g, `$1${user.p2pPort}`).replace(/127\.0\.0\.1:8227/g, `127.0.0.1:${user.rpcPort}`);
    fs.writeFileSync(path.join(dir, 'config.yml'), yml);
  }

  startNode(user) {
    const pid = user.nodeId || user.id;
    if (this.procs.has(pid)) return;
    if (!this.opts.fnnPath || !fs.existsSync(this.opts.fnnPath)) throw new Error('walletHost.fnnPath does not point to fnn.exe.');
    const pass = user.nodePass ? secrets.open(this.masterKey, user.nodePass) : this.opts.password;
    if (!pass) throw new Error('walletHost.password is not set in config.json.');
    const dir = this.nodeDir(user);
    const log = fs.openSync(path.join(dir, 'node.log'), 'a');
    const child = spawn(this.opts.fnnPath, ['-c', path.join(dir, 'config.yml'), '-d', dir], {
      cwd: dir,
      env: { ...cleanEnv(), FIBER_SECRET_KEY_PASSWORD: pass, RUST_LOG: 'info' },
      stdio: ['pipe', log, log],
      windowsHide: true,
    });
    // Answers fnn's one-time store migration question after a Fiber upgrade (non-breaking; backed up first).
    try { child.stdin.end('y\n'); } catch { /* already closed */ }
    child.on('exit', () => this.procs.delete(pid));
    this.procs.set(pid, child);
  }

  // After a restart of PayDuo, start every signed-up user's node again.
  async startAll() {
    if (this.opts.mode === 'mock') {
      this.fillPool();
      return;
    }
    for (const s of this.spares()) {
      if (!s.pubkey) continue; // never started: fillPool sets it up from scratch
      try { await new FiberClient(s.rpcUrl, 'spare').nodeInfo(); } catch { try { this.startNode(s); } catch (err) { console.error(`Could not start a spare wallet: ${err.message}`); } }
    }
    this.fillPool();
    for (const u of this.users()) {
      try {
        await new FiberClient(u.rpcUrl, 'wallet').nodeInfo();
      } catch {
        try {
          this.startNode(u);
        } catch (err) {
          console.error(`Could not start ${u.handle}'s wallet: ${err.message}`);
        }
      }
      if (u.setup && !['ready', 'failed', 'needs_funding'].includes(u.setup.status)) {
        u.setup.status = 'failed'; // was interrupted by the restart: carry on where it stopped
        this.retry(u);
      }
    }
  }

  stopAll() {
    for (const c of this.procs.values()) c.kill();
  }

  // ---------- starter CKB (from PayDuo's funding account) ----------

  funderKeyPath() {
    return this.opts.funderKeyPath || path.join(this.dataDir, 'funder.key');
  }

  // The funding account's private key, encrypted on disk when there is a master key.
  funderPriv() {
    const p = this.funderKeyPath();
    if (!fs.existsSync(p)) {
      const k = newKey(this.opts.network);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, secrets.seal(this.masterKey, k.privHex) + '\n', { mode: 0o600 });
    }
    const text = fs.readFileSync(p, 'utf8').trim();
    if (this.masterKey && !secrets.isSealed(text)) fs.writeFileSync(p, secrets.seal(this.masterKey, text) + '\n', { mode: 0o600 }); // encrypt an old plain key
    return secrets.open(this.masterKey, text);
  }

  funder() {
    const { lockArgFromPrivkey } = require('./ckb-keys');
    const { scriptToAddress } = require('./ckb-address');
    const lockArg = lockArgFromPrivkey(this.funderPriv());
    return { lockArg, address: scriptToAddress(lockArg, this.opts.network === 'mainnet' ? 'ckb' : 'ckt') };
  }

  sendStarterCkb(toAddress, amountCkb) {
    if (!this.opts.ckbCliPath) throw new Error('walletHost.ckbCliPath is not set in config.json.');
    // ckb-cli needs the key in a file: write it to memory-backed storage for a moment, then delete it.
    const dir = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
    const tmp = path.join(dir, `pd-${crypto.randomBytes(8).toString('hex')}.key`);
    fs.writeFileSync(tmp, this.funderPriv() + '\n', { mode: 0o600 });
    const args = ['--url', this.opts.ckbRpcUrl, 'wallet', 'transfer', '--privkey-path', tmp, '--to-address', toAddress, '--capacity', String(amountCkb || this.opts.starterCkb)];
    return new Promise((resolve, reject) => {
      execFile(this.opts.ckbCliPath, args, { timeout: 120000, windowsHide: true, env: cleanEnv() }, (err, stdout, stderr) => {
        try { fs.unlinkSync(tmp); } catch { /* already gone */ }
        if (err) reject(new Error(`Sending starter CKB failed: ${(stderr || stdout || err.message).toString().trim().slice(0, 300)}`));
        else resolve(stdout.toString().trim());
      });
    });
  }

  async chainCapacity(lockArg) {
    const r = await fetch(this.opts.ckbRpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'get_cells_capacity',
        params: [{ script: { code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8', hash_type: 'type', args: lockArg }, script_type: 'lock' }],
      }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result ? hexToCkb(j.result.capacity) : 0;
  }

  async status() {
    const out = { mode: this.opts.mode, signupEnabled: this.enabled(), users: this.users().length, spares: this.spares().map((s) => ({ status: s.setup && s.setup.status, error: s.setup && s.setup.error })), poolSize: this.poolSize };
    if (this.opts.mode !== 'mock') {
      const f = this.funder();
      out.funderAddress = f.address;
      try {
        out.funderCkb = await this.chainCapacity(f.lockArg);
      } catch (err) {
        out.funderError = err.message;
      }
      out.signupsLeft = Math.floor((out.funderCkb || 0) / (this.opts.starterCkb + 1));
    }
    // Each node's own CKB account (on chain): what to fund from the faucet.
    const { scriptToAddress } = require('./ckb-address');
    const prefix = this.opts.network === 'mainnet' ? 'ckb' : 'ckt';
    const nodes = [['hub', this.hub], ...(this.config.wallets || []).map((w) => [w.handle, new FiberClient(w.rpcUrl, w.name)])];
    out.nodes = [];
    for (const [name, client] of nodes) {
      if (!client) continue;
      try {
        const info = await client.nodeInfo();
        const args = info.default_funding_lock_script && info.default_funding_lock_script.args;
        const row = { name, running: true, address: args ? scriptToAddress(args, prefix) : null };
        if (args && this.opts.mode !== 'mock') row.onChainCkb = await this.chainCapacity(args).catch(() => null);
        const ch = await client.listChannels();
        row.channels = (ch.channels || []).map((c) => ({ state: c.state && c.state.state_name, ckb: hexToCkb(c.local_balance) }));
        out.nodes.push(row);
      } catch (err) {
        out.nodes.push({ name, running: false, error: err.message });
      }
    }
    return out;
  }

  // For "Keep my own keys" wallets: where a browser Fiber node should connect.
  async gateway(publicHost) {
    if (!this.hub) throw new Error('There is no PayDuo hub on this server.');
    const info = await this.hub.nodeInfo();
    const { peerIdFromPubkey } = require('./ckb-keys');
    const pubkey = info.pubkey || info.node_id;
    return {
      hubPubkey: pubkey,
      hubWss: publicHost ? `/dns4/${publicHost}/tcp/443/wss/p2p/${peerIdFromPubkey(pubkey)}` : null,
      autoAcceptMinCkb: info.open_channel_auto_accept_min_ckb_funding_amount ? Number(BigInt(info.open_channel_auto_accept_min_ckb_funding_amount)) / 1e8 : 100,
    };
  }

  // Route hints for a payee whose channel with the hub is private: "go through the hub, over this channel".
  async routeHints(payeePubkey) {
    if (!this.hub || !payeePubkey) return [];
    const [info, ch] = await Promise.all([this.hub.nodeInfo(), this.hub.listChannels()]);
    const hubKey = info.pubkey || info.node_id;
    return (ch.channels || [])
      .filter((c) => c.pubkey === payeePubkey && /READY/i.test((c.state && c.state.state_name) || '') && c.channel_outpoint)
      .map((c) => ({
        pubkey: hubKey,
        channel_outpoint: String(c.channel_outpoint),
        fee_rate: '0x' + BigInt(c.tlc_fee_proportional_millionths || 1000).toString(16),
        tlc_expiry_delta: '0x' + BigInt(c.tlc_expiry_delta || 4 * 60 * 60 * 1000).toString(16),
      }));
  }

  // Public, read-only evidence for judges: no names, no keys, no secrets.
  async proof(ours = new Set()) {
    ours = new Set([...ours, ...this.spares().map((s) => s.pubkey).filter(Boolean)]);
    const out = { network: this.opts.network || 'testnet', mode: this.opts.mode, checkedAt: new Date().toISOString() };
    if (!this.hub) return out;
    try {
      const info = await this.hub.nodeInfo();
      out.hub = { version: info.version, nodeId: info.node_id || info.pubkey, peers: Number(info.peers_count || 0) };
      const ch = await this.hub.listChannels();
      out.hub.channels = (ch.channels || []).map((c) => ({
        state: c.state && c.state.state_name,
        peer: c.pubkey ? String(c.pubkey).slice(0, 12) : null,
        external: Boolean(c.pubkey && ours.size && !ours.has(c.pubkey)),
        public: Boolean(c.is_public),
        capacityCkb: Math.round(hexToCkb(c.local_balance) + hexToCkb(c.remote_balance || '0x0')),
        fundingTx: c.channel_outpoint ? String(c.channel_outpoint).slice(0, 66) : null,
      }));
      try {
        const g = await this.hub.call('graph_nodes', { limit: '0xc8' });
        out.hub.graphNodes = (g.nodes || []).length;
      } catch { /* not supported */ }
    } catch (err) {
      out.hubError = 'The PayDuo hub node is not answering right now.';
    }
    return out;
  }
}

module.exports = { WalletHost };
