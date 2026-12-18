# PayDuo

**Payment protection for online deals.** PayDuo holds the money, locked on Fiber Network, until the deal is done.
It stops three things that hurt Nigerian buyers and sellers: online vendor scams, card chargebacks from visitors after they fly home, and unpaid freelance work.

PayDuo isn't trying to be another payment link. It makes **doing business with a stranger** safer, and lets you check that it did:

1. Both sides agree to fingerprinted terms.
2. Fiber hold invoices enforce the payments.
3. Delivery evidence is fingerprinted.
4. Disputes get a recorded decision.
5. Reputation is counted from settled payments, with receipts anyone can check.

- **Live app:** https://payduo.vercel.app (one tap "Try as Tolu, the seller" or "Try as Ada, the buyer")
- **Live proof from our Fiber node:** https://payduo.vercel.app/proof
- **Demo video:** https://youtu.be/JGxTrRuGtbA
- **Hackathon:** Show Me the Use Case: Fiber Network Product Hackathon (Nervos Community Catalyst, on CKBoost, 4–18 Dec 2026). New project, built during the hackathon.

## Screenshots

Taken from the live app (payduo.vercel.app, CKB testnet). All 13 are in [docs/screenshots](docs/screenshots).

![PayDuo landing page](docs/screenshots/01-landing.png)

| The buyer's view of a deal | The seller's wallet |
| --- | --- |
| ![Deal page, buyer's view: seller record, payment plan, rules and "I agree"](docs/screenshots/06-deal-buyer.png) | ![Wallet with locked and free balances](docs/screenshots/04-wallet.png) |
| **Start a deal** | **Live proof from our Fiber node** |
| ![New deal: check and create](docs/screenshots/05-new-deal.png) | ![Live proof page: money rules and locked payments](docs/screenshots/10-proof.png) |

On a phone:

<p>
  <img src="docs/screenshots/03-landing-mobile.png" width="250" alt="Landing page on a phone" />
  <img src="docs/screenshots/12-wallet-mobile.png" width="250" alt="Wallet on a phone" />
  <img src="docs/screenshots/13-deal-mobile.png" width="250" alt="Deal page on a phone" />
</p>

---

## Judges' 2-minute test

1. Open https://payduo.vercel.app in two browser windows (one normal, one private).
2. Window 1: **Try as Tolu, the seller.** Tap **New deal → Just trying PayDuo? Use a ready-made sample deal → Create payment link**. (Or make your own: item, price in your currency, and how the buyer pays.) Copy the payment link.
3. Window 2: **Try as Ada, the buyer.** Paste the link, tick **I agree to these terms**, tap **Pay and lock**, and enter the demo PIN shown on the landing page.
4. Both windows now show **Locked**. Small tags under the payment show who can move the money right now. Tolu's balance shows it as locked (checkered), not spendable.
5. Tolu taps **Mark as shipped**. Ada taps **Release payment** → PIN. Tolu's balance goes up within seconds. Open **Deal record** at the bottom: every step is sealed, and the release entry shows the `settle_invoice` call and the secret that matches the payment hash.
6. Tap **See it on the live proof**: your deal is highlighted, with each Fiber call (`new_invoice` → `send_payment` → `settle_invoice`), its timing, and the money rules checked live.

**More to try (demo deals only):**
- **Skip the wait (demo)** on a locked payment: see the automatic refund (seller never shipped) or automatic release (buyer stayed silent) happen now instead of in days.
- **Report a problem** instead of releasing, then open `/review` → **Try as the demo reviewer** (PIN 2468) and refund, pay or split. The demo reviewer only sees deals between demo accounts.
- **Run your own Fiber wallet in this browser** (`/own`): a real Fiber node in the page, with keys that never leave the device.

---

## The problem

Online and face-to-face deals in Nigeria run on trust that often isn't there.

- **Buyers pay first** on Instagram, WhatsApp and Jiji, and some sellers disappear. Pay-first is the norm and so is the scam that follows.
- **Sellers ship first** to foreign visitors and diaspora customers, who then reverse the card payment from home. The seller loses the goods and the money.
- Custom work (tailoring, furniture, freelance design) has a third problem: the seller needs money upfront to buy materials, but the buyer doesn't want to risk the full price.

Bank escrow is slow and paperwork-heavy. Marketplace escrow only works inside that marketplace. Most small sellers have nothing.

**Who it's for:** Nigerian small sellers and freelancers (fashion, gadgets, furniture, design work) and their buyers, at home and abroad. People who already pay by bank transfer and are used to account numbers, not crypto.

---

## What PayDuo does

A normal-looking fintech wallet: balance, **10-digit account number**, send, receive (account number, QR, payment link), add money, withdraw. Prices show in the user's own currency (NGN, USD, GBP, EUR, GHS, KES, ZAR, CAD, AED, INR) using live exchange rates; CKB is the settlement asset under the hood.

The difference is **deals**. Either side can start one:

| Way to pay | How it works | Good for |
| --- | --- | --- |
| **Deposit, then the rest** | Part goes to the seller now so work can start; the rest is locked until delivery | Tailoring, furniture, cakes |
| **Lock it all** | The full price is locked until the buyer confirms | Online orders, deliveries |
| **Pay in stages** | Milestones, each locked and released on its own | Freelance and building work |

Every deal is a **verifiable agreement**. Its terms (item, price, payment plan, deadlines, refund and dispute rules) get a SHA-256 fingerprint. The buyer ticks "I agree" against that fingerprint before paying, and every later step is sealed into a tamper-evident deal record:

- what was **submitted** (file fingerprints);
- what was **delivered**;
- what was **accepted**;
- who decided a dispute, and on what evidence;
- the exact Fiber call that moved the money.

Anyone with the deal link can re-check it. See [docs/DESIGN.md §8](docs/DESIGN.md).

Each deal page lists its **conditions**: every event that can move money, what happens to it, and whether software or a person decides. Software only acts on facts it can check, like a payment arriving or a deadline passing. Whether an item or a piece of work is good is always decided by a person. Milestone deals can use a 20 / 30 / 50 template (first draft, draft approved, final delivery), each part locked and released on its own.

**Seller profiles** (`/u/<handle>`) are counted from settled Fiber payments, not reviews:

- deals completed;
- amount paid out;
- payments confirmed by buyers versus released after a quiet check window;
- refunds for non-delivery;
- disputes won, lost or split;
- repeat buyers.

Every paid-out lock has a receipt your phone can check (`sha256(secret) = payment hash`).

Rules every deal follows:

- Locked money can't be taken by the seller **or** pulled back by the buyer on a whim.
- The buyer releases with their PIN, or it auto-releases after a quiet period once delivered.
- If the seller never ships, the lock times out and the buyer is refunded.
- A problem freezes the money; a reviewer (separate login + PIN, every action audited) decides release, refund or split.

---

## How Fiber is used (technical breakdown)

PayDuo is built on **Fiber hold invoices**. That is the whole trick, and it's why this needs Fiber rather than a bank or an on-chain contract.

```
Buyer's node ──pay──▶ Hub ──▶ Seller's node
                        hold invoice: payment arrives but the seller
                        can't claim it without the preimage (secret)
```

1. **Lock.** When a stage is requested, the seller's node creates a hold invoice: `new_invoice` with only a `payment_hash` (the preimage is generated and kept by PayDuo's deal engine, sealed at rest).
2. **Pay.** The buyer's node pays it with `send_payment`. The invoice goes to `Received`: the money has left the buyer, is held in the channels on its way, and the seller can see it's real.
3. **Release.** The buyer confirms → the engine calls `settle_invoice` with the preimage → seller paid in about a second.
4. **Refund.** Timeout, cancellation or a reviewer decision → `cancel_invoice` → the HTLC unwinds back to the buyer.
5. **Deposits** are plain invoices (paid straight through), because they're meant to be final.

Other Fiber/CKB pieces:

- **Every user wallet is its own `fnn` node.** Sign-up starts a node, funds it with starter test CKB on chain, and the hub (`connect_peer` + `open_channel`) opens a channel to it. The setup screen shows each step.
- **Hub ("PayDuo vault")** routes payments between wallets and acts as the bank-transfer desk.
- **Withdraw to a CKB address** closes out to chain; bank withdraw and top-up go through the hub at the live NGN rate.
- Server nodes: `fnn v0.10.1` on the CKB Pudge testnet (upgraded from 0.9.0 with Fiber's own store migration). Browser wallets: `fiber-js 0.10.1`, connecting to the hub over secure websockets. Why the hub model and these versions: [docs/DESIGN.md §5](docs/DESIGN.md).

Full design (state machine, money rules, failure handling, key custody): **[docs/DESIGN.md](docs/DESIGN.md)**.

Code map: `src/fiber.js` (JSON-RPC client), `src/engine.js` (deal state machine, hold invoices), `src/wallet-host.js` (starting nodes, channels, starter CKB), `src/wallets.js` (accounts, PINs, sessions), `server.js` (HTTP API, see `API.md`).

---

## What is real and what is simulated

| Part | Status |
| --- | --- |
| Fiber nodes (hub + one per user wallet) on CKB testnet | **Real**, `fnn v0.10.1` on our Azure server |
| Channels between hub and wallets | **Real**, funding transactions on the CKB testnet explorer (see /proof) |
| Hold-invoice locks, releases and refunds | **Real** `new_invoice` / `send_payment` / `settle_invoice` / `cancel_invoice` |
| Lock secrets made on the buyer's device, split 2-of-3 | **Real** (Shamir over GF(256), seller share encrypted with ECDH + AES-GCM) |
| Sign-up → node → starter CKB → channel | **Real**, takes 2–5 minutes on testnet |
| "Keep my own keys" wallet | **Real** Fiber node in the user's browser (fiber-js 0.10.1, WASM), keys never leave the device |
| Wallet sends, receives, account numbers, QR, payment links | **Real** Fiber payments |
| Channel balances before, during and after each lock | **Real**, read from each node with `list_channels` (shown on /proof) |
| Hub's public channel with a Fiber-team testnet node | **Real** once `scripts/join-public-network.js` has run (shown on /proof as "Outside node") |
| Exchange rates | **Real**, live from open.er-api.com, refreshed every 12 h |
| Bank transfer in / out, card top-up | **Simulated**: no bank partner yet; the hub pays/receives test CKB at the live rate |
| Money | **Testnet CKB**, no value |
| Reviewer for disputes | **Real** flow, but the reviewer is us |

**Who holds the keys (important).**

| | Hosted wallet (default) | Keep my own keys (Profile → Keep my own keys) |
| --- | --- | --- |
| Where the Fiber node runs | PayDuo's server | The user's browser (fiber-js / WASM) |
| Where the keys are | Our server, encrypted; master key in Azure Key Vault | Only that browser, locked by the user's password (+ backup file) |
| Can PayDuo spend the wallet's money? | **Yes, technically.** It's a hosted wallet, like most fintech apps | **No** |
| Can PayDuo settle or refund a deal lock? | Yes: that's the escrow role | Yes, for locks it holds the secret for. Same escrow role |

**Who holds the lock secret.** Fiber pays whoever reveals the secret behind a hold invoice, so that secret is the real control. When a buyer pays in the app, **their own device makes the secret** and splits it 2-of-3: one share stays with the buyer, one goes to PayDuo, and one is encrypted so only the seller's device can open it. PayDuo alone can refund but can't pay out. The buyer releases by revealing the secret. The seller's share plus PayDuo's releases after proven delivery and a quiet check window, or when a reviewer rules for the seller. The seller's share is checked against the payment before they ship. Details: [docs/DESIGN.md §10](docs/DESIGN.md).

**What you still trust PayDuo for (PayDuo is not trustless):**

- After the seller ships, PayDuo holds the full secret so it can apply the dispute and auto-release rules.
- Its reviewers decide disputes.
- It holds the node keys of hosted wallets.
- Payments made outside the app use a secret PayDuo makes.

The fingerprinted agreement, the sealed deal record and the public receipts let anyone check that PayDuo followed the rules. They don't stop PayDuo from breaking them.

The deal rules stop the buyer and seller from cheating each other. With hosted wallets, users still trust PayDuo itself; "Keep my own keys" removes that for the wallet. Details and the diagram: [docs/DESIGN.md §6](docs/DESIGN.md).

**Security work done:** password login (scrypt), 4-digit transaction PIN on every money action (easy PINs refused), lockouts, rate limits, expiring sessions, encrypted data store, per-user node passwords sealed, secrets in Azure Key Vault (VM managed identity), security headers / CSP, audit log, nightly backups.

---

## Market and go-to-market

- Social commerce (selling on Instagram, WhatsApp, TikTok and Jiji) is how a huge share of Nigerian small businesses sell, and "I paid and they blocked me" stories are everywhere. Sellers face the mirror problem: chargebacks from customers abroad.
- **Start where the pain is loudest:** Instagram and WhatsApp fashion and gadget sellers in Lagos, plus tailors and designers with diaspora customers. A seller shares a PayDuo payment link in their bio; buyers pay without installing anything new.
- **Money:** 1% on released deals (seller side), free wallet-to-wallet sends, a spread on bank in/out.
- **Trust flywheel:** completed deals build a public seller reputation (`/u/<handle>`), which sellers will want to show off.

## Roadmap

1. **Keep my own keys for everyone:** it's built (a browser node, below). Next is making it the default on phones, with a recovery phrase.
2. A real NGN bank partner for transfers in and out, and **stablecoin (RUSD) balances** so prices don't move with CKB.
3. Dispute evidence from delivery partners (GIG, Kwik) to auto-release.
4. Mainnet pilot with 20 Lagos sellers.

AI tools (Claude) were used for coding help, design and documentation, as the hackathon rules allow.

## Run it yourself

See [docs/RUN-LOCALLY.md](docs/RUN-LOCALLY.md) (pretend nodes in 5 minutes, or real testnet nodes), [DEPLOY.md](DEPLOY.md) (Azure + Vercel) and [API.md](API.md). `npm run selftest` runs 49 checks, including the live money rules and safe retries (summary in [docs/DESIGN.md §7](docs/DESIGN.md)).
