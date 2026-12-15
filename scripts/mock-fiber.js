// Pretend Fiber nodes for testing PayDuo without real nodes or crypto.
// By default: Tolu's wallet on 8227, Ada's wallet on 8237, the payout partner on 8247
// (the same ports as the real setup). New sign-ups get a new empty node (mock_add_node).
// Change with MOCK_NODES="name:port,name:port,...".
//
// It copies the behaviour PayDuo relies on: normal invoices, hold invoices ("Received" until
// settled or cancelled), invoice expiry, lock expiry, channel balances (list_channels) and
// closing a channel to a CKB address (shutdown_channel). Money is pretend CKB.
//
// Run: npm run mock

const http = require('http');
const crypto = require('crypto');

const SPEC = process.env.MOCK_NODES || 'tolu:8227,ada:8237,desk:8247';
const NODES = SPEC.split(',').map((x) => {
  const [name, port] = x.split(':');
  return { name, port: Number(port) };
});

const SHANNONS = 100000000n;
const state = {
  invoices: new Map(), // payment_hash -> invoice (owner = node that made it)
  payments: new Map(), // payment_hash -> payment (payer = node that sent it)
  nodes: {}, // name -> { local, offered, received, remote, closed: bool, closedTo }
  onchain: [], // withdrawals to CKB addresses
};
function initNode(n, startCkb) {
  state.nodes[n.name] = {
    local: BigInt(startCkb) * SHANNONS,
    offered: 0n,
    received: 0n,
    remote: 1_000_000n * SHANNONS,
    closed: false,
    channelId: '0x' + crypto.createHash('sha256').update('channel-' + n.name).digest('hex'),
  };
}
for (const n of NODES) initNode(n, n.name === 'desk' ? 1_000_000 : 10_000);

const hex = (n) => '0x' + BigInt(n).toString(16);
const nowMs = () => Date.now();
const sha256Hex = (pre) => '0x' + crypto.createHash('sha256').update(Buffer.from(pre.slice(2), 'hex')).digest('hex');

function sweep() {
  for (const inv of state.invoices.values()) {
    if (inv.status === 'Open' && nowMs() > inv.expiresAt) inv.status = 'Expired';
    if (inv.status === 'Received' && nowMs() > inv.lockExpiresAt) {
      inv.status = 'Cancelled';
      failPayment(inv);
    }
  }
}

function failPayment(inv) {
  const p = state.payments.get(inv.payment_hash);
  if (p && p.status === 'Inflight') {
    p.status = 'Failed';
    p.failed_error = 'Held payment was cancelled or timed out';
    p.last_updated_at = nowMs();
    const payer = state.nodes[p.payer];
    const owner = state.nodes[inv.owner];
    payer.offered -= inv.amount;
    payer.local += inv.amount;
    owner.received -= inv.amount;
  }
}

function invoiceView(inv) {
  return {
    invoice_address: inv.address,
    invoice: { currency: inv.currency, amount: hex(inv.amount), data: { payment_hash: inv.payment_hash, timestamp: hex(inv.createdAt) } },
    status: inv.status,
  };
}

function lockedTotal() {
  let t = 0n;
  for (const n of Object.values(state.nodes)) t += n.offered;
  return t;
}

function methodsFor(name) {
  const me = () => state.nodes[name];
  const mine = (hash) => {
    const inv = state.invoices.get(hash);
    if (!inv || inv.owner !== name) throw new Error('Invoice not found');
    return inv;
  };
  return {
    node_info: () => ({ version: 'mock', pubkey: 'mock-' + name, node_name: `Mock ${name} node` }),

    new_invoice: (p) => {
      let paymentHash = p.payment_hash;
      let preimage = p.payment_preimage || null;
      const hold = Boolean(paymentHash);
      if (!hold) {
        preimage = preimage || '0x' + crypto.randomBytes(32).toString('hex');
        paymentHash = sha256Hex(preimage);
      }
      if (state.invoices.has(paymentHash)) throw new Error('Duplicated payment hash');
      const inv = {
        owner: name,
        payment_hash: paymentHash,
        preimage,
        hold,
        amount: BigInt(p.amount),
        currency: p.currency,
        description: p.description || '',
        status: 'Open',
        createdAt: nowMs(),
        expiresAt: nowMs() + Number(BigInt(p.expiry || '0xe10')) * 1000,
        lockMs: p.final_expiry_delta ? Number(BigInt(p.final_expiry_delta)) : 16 * 3600 * 1000,
        lockExpiresAt: null,
        address: `${String(p.currency || 'fibt').toLowerCase()}1mock${paymentHash.slice(2)}`,
      };
      state.invoices.set(paymentHash, inv);
      return invoiceView(inv);
    },

    get_invoice: (p) => invoiceView(mine(p.payment_hash)),

    cancel_invoice: (p) => {
      const inv = mine(p.payment_hash);
      if (inv.status === 'Paid' || inv.status === 'Cancelled') throw new Error(`Invoice can not be cancelled, current status: ${inv.status}`);
      if (inv.status === 'Received' && !inv.hold) throw new Error('Invoice can not be cancelled: preimage is stored');
      const wasReceived = inv.status === 'Received';
      inv.status = 'Cancelled';
      if (wasReceived) failPayment(inv);
      return invoiceView(inv);
    },

    settle_invoice: (p) => {
      const inv = mine(p.payment_hash);
      if (inv.status !== 'Received') throw new Error(`Invoice is not waiting to be settled, current status: ${inv.status}`);
      if (sha256Hex(p.payment_preimage) !== inv.payment_hash) throw new Error('Preimage does not match the payment hash');
      inv.preimage = p.payment_preimage;
      inv.status = 'Paid';
      const pay = state.payments.get(inv.payment_hash);
      pay.status = 'Success';
      pay.payment_preimage = p.payment_preimage;
      pay.last_updated_at = nowMs();
      state.nodes[pay.payer].offered -= inv.amount;
      me().received -= inv.amount;
      me().local += inv.amount;
      return null;
    },

    send_payment: (p) => {
      const address = p.invoice || '';
      const hash = '0x' + address.split('1mock')[1];
      const inv = state.invoices.get(hash);
      if (!inv) throw new Error('Invoice not found on the network');
      if (inv.owner === name) throw new Error('Cannot pay an invoice from the same node');
      if (inv.status !== 'Open') throw new Error(`Invoice is not payable, current status: ${inv.status}`);
      if (me().closed) throw new Error('No open channel');
      if (me().local < inv.amount) throw new Error('Failed to build route: not enough balance in the channel');
      me().local -= inv.amount;
      const pay = { payment_hash: hash, payer: name, status: 'Inflight', created_at: nowMs(), last_updated_at: nowMs(), fee: '0x0', payment_preimage: null, failed_error: null };
      state.payments.set(hash, pay);
      const owner = state.nodes[inv.owner];
      if (inv.hold) {
        inv.status = 'Received';
        inv.lockExpiresAt = nowMs() + inv.lockMs;
        me().offered += inv.amount;
        owner.received += inv.amount;
      } else {
        inv.status = 'Paid';
        pay.status = 'Success';
        pay.payment_preimage = inv.preimage;
        owner.local += inv.amount;
      }
      const { payer, ...view } = pay;
      return view;
    },

    get_payment: (p) => {
      const pay = state.payments.get(p.payment_hash);
      if (!pay || pay.payer !== name) throw new Error('Payment not found');
      const { payer, ...view } = pay;
      return view;
    },

    list_channels: (p) => {
      const n = me();
      if (n.closed && !p.include_closed) return { channels: [] };
      return {
        channels: [
          {
            channel_id: n.channelId,
            is_public: true,
            pubkey: 'mock-hub',
            funding_udt_type_script: null,
            state: { state_name: n.closed ? 'Closed' : 'ChannelReady', state_flags: [] },
            local_balance: hex(n.closed ? 0n : n.local),
            offered_tlc_balance: hex(n.offered),
            remote_balance: hex(n.remote),
            received_tlc_balance: hex(n.received),
          },
        ],
      };
    },

    shutdown_channel: (p) => {
      const n = me();
      if (p.channel_id !== n.channelId || n.closed) throw new Error('Channel not found');
      const s = p.close_script || {};
      if (!s.code_hash || !s.hash_type || !s.args) throw new Error('Invalid close_script');
      state.onchain.push({ node: name, amount: n.local, script: s, at: nowMs() });
      n.closed = true;
      return null;
    },

    // Pretend version of "start a brand-new Fiber node for a new user".
    mock_add_node: (p) => {
      if (!state.nodes[p.name]) {
        initNode({ name: p.name }, 0);
        NODES.push({ name: p.name, port: Number(p.port) });
        serve(Number(p.port), methodsFor(p.name), p.name);
      }
      return null;
    },

    mock_balances: () => {
      const nodes = {};
      for (const [k, v] of Object.entries(state.nodes)) nodes[k] = Number(v.local) / 1e8;
      return {
        nodes,
        locked_ckb: Number(lockedTotal()) / 1e8,
        seller_ckb: nodes[NODES[0].name],
        buyer_ckb: nodes[NODES[1].name],
        onchain: state.onchain.map((x) => ({ node: x.node, ckb: Number(x.amount) / 1e8, args: x.script.args })),
      };
    },
  };
}

function serve(port, methods, name) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let id = null;
      try {
        const msg = JSON.parse(body || '{}');
        id = msg.id;
        sweep();
        const fn = methods[msg.method];
        if (!fn) throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
        const result = fn((msg.params && msg.params[0]) || {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: err.code || -32000, message: err.message } }));
      }
    });
  });
  server.listen(port, '127.0.0.1', () => console.log(`Mock Fiber node "${name}" on http://127.0.0.1:${port}`));
  return server;
}

function start() {
  return NODES.map((n) => serve(n.port, methodsFor(n.name), n.name));
}

if (require.main === module) start();

module.exports = { start, state, NODES };
