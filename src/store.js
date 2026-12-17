// Very small JSON file store. Good enough for a hackathon demo; swap for a real database later.
const fs = require('fs');
const path = require('path');

class Store {
  constructor(file) {
    this.file = file;
    this.data = { orders: {}, sellers: {} };
    if (fs.existsSync(file)) {
      try {
        this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        console.error(`Could not read ${file}, starting with an empty store:`, err.message);
      }
    }
    this.data.orders = this.data.orders || {};
    this.data.sellers = this.data.sellers || {};
    this.data.walletKeys = this.data.walletKeys || {}; // wallet id -> login key
    this.data.sessions = this.data.sessions || {}; // login token -> { walletId, exp }
    this.data.accountNos = this.data.accountNos || {}; // wallet id -> 10-digit PayDuo account number
    this.data.walletTx = this.data.walletTx || {}; // wallet id -> list of activity entries
    this.data.payouts = this.data.payouts || {};
    this.data.users = this.data.users || {}; // people who signed up (PIN stored only as a hash) // bank payouts and top-ups (simulated)
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  allOrders() {
    return Object.values(this.data.orders).sort((a, b) => b.createdAt - a.createdAt);
  }

  getOrder(id) {
    return this.data.orders[id] || null;
  }

  putOrder(order) {
    this.data.orders[order.id] = order;
    this.save();
    return order;
  }

  getSeller(token) {
    return this.data.sellers[token] || null;
  }

  putSeller(token, seller) {
    this.data.sellers[token] = seller;
    this.save();
    return seller;
  }
}

module.exports = { Store };
