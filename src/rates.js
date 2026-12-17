// Exchange rates for showing prices in each person's own currency.
// CKB is what moves over Fiber; its dollar value comes from config (usdPerCkb), and other
// currencies come from daily US-dollar exchange rates (open.er-api.com, free, no key),
// with built-in fallback rates if that service can't be reached.
const FALLBACK = { USD: 1, NGN: 1550, GBP: 0.79, EUR: 0.92, CAD: 1.37, GHS: 15.2, KES: 129, ZAR: 18.3, AED: 3.67, INR: 84 };

class Rates {
  constructor(config) {
    this.usdPerCkb = config.usdPerCkb || 0.0008;
    this.fx = { ...FALLBACK };
    this.at = null;
    this.source = 'built-in fallback';
  }

  async refresh() {
    try {
      const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      if (j.result !== 'success') return false;
      for (const k of Object.keys(FALLBACK)) if (j.rates[k] > 0) this.fx[k] = j.rates[k];
      this.at = Date.now();
      this.source = 'Rates by Exchange Rate API (open.er-api.com)';
      return true;
    } catch {
      return false;
    }
  }

  info() {
    return { base: 'USD', usdPerCkb: this.usdPerCkb, rates: this.fx, updatedAt: this.at, source: this.source };
  }
}

module.exports = { Rates, CURRENCIES: Object.keys(FALLBACK) };
