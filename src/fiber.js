// Small client for a Fiber node's JSON-RPC interface.
// Fiber sends and expects numbers as hex strings, e.g. 100 CKB -> "0x2540be400" shannons.

const SHANNONS_PER_CKB = 100000000n;

function ckbToHex(ckb) {
  // Avoid floating point errors: work in shannons as a BigInt.
  const shannons = BigInt(Math.round(Number(ckb) * 1e8));
  return '0x' + shannons.toString(16);
}

function hexToCkb(hex) {
  if (hex === undefined || hex === null) return null;
  const shannons = BigInt(hex);
  return Number(shannons) / Number(SHANNONS_PER_CKB);
}

function secondsToHex(seconds) {
  return '0x' + BigInt(Math.round(seconds)).toString(16);
}

function msToHex(ms) {
  return '0x' + BigInt(Math.round(ms)).toString(16);
}

class FiberClient {
  constructor(url, name) {
    this.url = url;
    this.name = name;
    this.nextId = 1;
  }

  async call(method, params) {
    const body = {
      jsonrpc: '2.0',
      id: String(this.nextId++),
      method,
      params: params === undefined ? [] : [params],
    };
    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(`Cannot reach the ${this.name} Fiber node at ${this.url}. Is it running? (${err.message})`);
    }
    const json = await res.json();
    if (json.error) {
      const msg = json.error.message || JSON.stringify(json.error);
      throw new Error(`${this.name} node ${method} failed: ${msg}`);
    }
    return json.result;
  }

  nodeInfo() {
    return this.call('node_info');
  }

  // A normal invoice: the node makes its own secret and settles as soon as it is paid.
  newInvoice({ amountCkb, description, currency, expirySeconds }) {
    return this.call('new_invoice', {
      amount: ckbToHex(amountCkb),
      currency,
      description,
      expiry: secondsToHex(expirySeconds),
      allow_trampoline_routing: true,
    });
  }

  // A hold invoice: we only give the node the fingerprint (hash) of our secret.
  // The payment is accepted and held ("Received") until we call settle_invoice with the secret.
  newHoldInvoice({ amountCkb, description, currency, expirySeconds, lockSeconds, paymentHash }) {
    return this.call('new_invoice', {
      amount: ckbToHex(amountCkb),
      currency,
      description,
      expiry: secondsToHex(expirySeconds),
      final_expiry_delta: msToHex(lockSeconds * 1000),
      payment_hash: paymentHash,
      hash_algorithm: 'sha256',
      // Lets payers add route hints through the hub (wallet channels with the hub are private).
      allow_trampoline_routing: true,
    });
  }

  getInvoice(paymentHash) {
    return this.call('get_invoice', { payment_hash: paymentHash });
  }

  settleInvoice(paymentHash, paymentPreimage) {
    return this.call('settle_invoice', { payment_hash: paymentHash, payment_preimage: paymentPreimage });
  }

  cancelInvoice(paymentHash) {
    return this.call('cancel_invoice', { payment_hash: paymentHash });
  }

  sendPayment(invoiceAddress) {
    return this.call('send_payment', { invoice: invoiceAddress });
  }

  getPayment(paymentHash) {
    return this.call('get_payment', { payment_hash: paymentHash });
  }

  // The node's payment channels. A wallet's spendable money is its side of its open channels.
  listChannels(includeClosed = false) {
    return this.call('list_channels', includeClosed ? { include_closed: true } : {});
  }

  // Close a channel and send this node's share to a normal CKB address (a lock script).
  // Fiber currently only accepts the standard single-signature (secp256k1_blake160) lock here.
  shutdownChannel(channelId, closeScript, feeRateShannonsPerKb = 1000) {
    return this.call('shutdown_channel', {
      channel_id: channelId,
      close_script: closeScript,
      fee_rate: '0x' + BigInt(feeRateShannonsPerKb).toString(16),
    });
  }
}

module.exports = { FiberClient, ckbToHex, hexToCkb, secondsToHex, msToHex };
