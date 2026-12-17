# PayDuo technical design

How the deal engine moves money with Fiber hold invoices, which rules must always hold, and what happens when something fails. Code: `src/engine.js` (deal engine), `src/fiber.js` (Fiber JSON-RPC client), `src/wallet-host.js` (nodes and channels), `server.js` (HTTP API, see `API.md`).

## 1. The only ways money moves

| Money | Fiber call | When | Reversible? |
| --- | --- | --- | --- |
| Deposit | `new_invoice` with a preimage (plain invoice), paid by `send_payment` | Buyer pays the deposit | No. It's meant to be final, and the buyer sees this before paying. |
| Lock | `new_invoice` with **only** a `payment_hash` (hold invoice) | Seller asks for a stage | n/a: nothing has moved yet |
| Pay into lock | Buyer's node `send_payment` → invoice status `Received` | Buyer pays a stage | Yes, until settled or cancelled |
| Release | `settle_invoice(payment_hash, preimage)` | Buyer releases, check window passes, or reviewer releases | No |
| Refund | `cancel_invoice(payment_hash)` | Deadline missed, deal cancelled, reviewer refunds | No |
| Split | settle the main lock, cancel the holdback lock | Reviewer splits (needs a holdback) | No |

The preimage (the secret) is made by the engine with `crypto.randomBytes(32)` when the lock is created, kept in PayDuo's data file (the whole file is encrypted with AES-256-GCM), and never returned by the API until its lock is settled. After that it becomes the receipt: anyone can check `sha256(preimage) == payment_hash`.

`settleLock` and `cancelLock` in `src/engine.js` are the only functions that call `settle_invoice` or `cancel_invoice`.

## 2. Deal and stage states

```
order:  proposed ─accept─▶ awaiting_deposit ─deposit paid─▶ active ─all stages final─▶ completed
            └─decline─▶ cancelled        └─deposit expired─▶ cancelled     └─cancel─▶ closed

stage:  pending ─request─▶ awaiting_payment ─buyer pays (Received)─▶ locked
          ▲                     │ unpaid request expires                │
          └─────────────────────┘                                       ▼
                       goods:    locked ─ship─▶ shipped ─delivered─▶ delivered
                       service:  locked ─submit work─▶ submitted
        delivered / submitted ─buyer releases or check window ends─▶ released
        locked (no proof by the deadline) ─────────────────────────▶ refunded
        shipped, lock about to expire, no problem raised ──────────▶ released
        any money-locked state ─problem─▶ disputed ─reviewer─▶ released | refunded | split
        disputed, lock about to expire, no decision ───────────────▶ refunded
```

Timers (testnet config): seller ships within 5 days, buyer checks within 3 days, a lock lives 14 days, and PayDuo acts 2 hours before a lock would expire on its own, so Fiber never decides by timeout. A background tick (every 5 seconds) applies the timer rules.

## 3. Money rules (invariants)

These are recomputed over every deal by `checkInvariants()` and shown live at `/proof`. The self-test fails if any of them breaks.

1. **Locked means held.** A stage in `locked`, `shipped`, `delivered`, `submitted` or `disputed` has every hold invoice in `Received`.
2. **Released means settled.** A `released` stage has every invoice `Paid`. Nothing is marked released without `settle_invoice` succeeding.
3. **Refunded means cancelled.** A `refunded` stage has every invoice `Cancelled`.
4. **A split adds up.** The main lock is `Paid` and the holdback lock is `Cancelled`, nothing else.
5. **Amounts add up.** Locks add up to their stage, and deposit plus stages add up to the price.
6. **No secret misuse.** No lock is settled without its preimage, and no payment hash is used twice.
7. **No stuck decisions.** No decided release or refund has waited on the node for more than 10 minutes.

Other guarantees enforced in code and tests: only the buyer can release (wallet login + PIN), only the seller can ship, a reviewer needs their own login + PIN and every decision is written to `data/audit.log`, and a wallet can't withdraw on-chain while it has money locked in deals.

## 4. What happens when something fails

| Failure | What PayDuo does |
| --- | --- |
| Node unreachable when a lock is **created** | The request fails and the stage stays `pending`. Nothing has moved; the seller can ask again. |
| Buyer pays but the engine misses it | The tick re-reads every `awaiting_payment` invoice with `get_invoice` and moves the stage to `locked` when all are `Received`. A payment made from another wallet (for example a "Keep my own keys" browser node) is picked up the same way. |
| Node unreachable during **settle / cancel** | The decision is saved first as `stage.pending = { action, why, since }`. The tick retries it every 5 seconds until it succeeds, then clears it. Rule 7 flags it on `/proof` if it takes over 10 minutes. |
| The call reached the node but the reply was lost | `settleLock` / `cancelLock` ask the node with `get_invoice`. If the invoice is already `Paid` / `Cancelled` they record that and don't call again, so a retry never double-acts. |
| Engine down while money is locked | Locks live in the Fiber nodes, not in PayDuo. On restart the engine reads them back. If PayDuo were gone for good, every hold invoice would expire and **refund the buyer**: the safe default. |
| Two actions on one deal at once | `withOrder` queues all changes to one deal, so they apply one after the other. |
| Unpaid request or deposit expires | The stage goes back to `pending`, or the order is cancelled. Nobody pays anything. |

## 5. Why a hub, and why fnn 0.9.0

**Hub.** Every wallet opens one channel to the PayDuo hub, and payments route wallet → hub → wallet. This gives every new user inbound and outbound liquidity at sign-up without them finding peers, and makes routes one hop long, so locks settle in about a second. The cost is that one operator (us) sits on every route. Fiber itself supports multi-hop routing; opening the hub to public channels is on the roadmap.

**Versions.** The server nodes run fnn 0.9.0, which was current when the build started. The browser wallet uses fiber-js 0.10.1. In 0.10.1 a channel uses the newer format only when both peers support it and otherwise falls back to the older one (`ChannelOpenRecord`/`OpenChannel`). The P2P protocol ids are the same in both versions. Moving the server nodes to 0.10.1 needs a store migration and fresh channels, so it's planned after judging rather than done a day before the deadline.

## 6. Who holds the keys

**Hosted wallet (default):**

- **What PayDuo can do:** start and stop the node, sign Fiber payments, and settle or cancel locks.
- **What PayDuo can't do:** see the user's password (scrypt hash only) or move money without the node key. That key is encrypted with a master key held in Azure Key Vault, which only the server's identity can read.

**Keep my own keys (browser):**

- **What PayDuo can do:** see the node's public ID, route payments through the hub, and, for deals the user pays *into*, settle or cancel the lock it holds the secret for. That's the escrow role.
- **What PayDuo can't do:** spend the wallet's money, open or close its channels, or read its keys. The keys are made in the browser with WebCrypto, encrypted with the user's password (PBKDF2, 250,000 rounds, plus AES-GCM) and stored only in that browser, with a backup file.

```
 Buyer's browser                                Azure server
 ┌──────────────────────────┐     wss:443      ┌───────────────────────────┐
 │ PayDuo page (/own)        │  ─────────────▶  │ Caddy (TLS)               │
 │ fiber-js 0.10.1 (WASM)    │                  │   └▶ hub fnn :8248 (ws)   │
 │ keys: IndexedDB, locked   │                  │ hub ─channel─▶ seller node│
 │   by the user's password  │                  │ deal engine (holds the    │
 └──────────┬───────────────┘                  │   lock secrets)           │
            │ https (CORS)                     └───────────────────────────┘
            ▼
   CKB testnet RPC (chain sync, channel funding)
```

The browser node pays a seller's hold invoice like any other Fiber node. The engine sees the invoice reach `Received` and locks the stage. Release and refund then work exactly as for hosted wallets.

## 7. What the tests cover

`npm run selftest` runs 41 checks against mock Fiber nodes that follow the hold-invoice rules (`scripts/mock-fiber.js`). They cover:

- **Money flow:** the deposit is final; the balance leaves the buyer but doesn't reach the seller until release; full escrow; milestones paid stage by stage.
- **Timers:** auto-release after proven delivery; auto-refund when the seller never ships; acting before a lock expires; unpaid requests and deposits expiring.
- **Disputes:** refund, release and split; evidence required; reviewer login and PIN.
- **Permissions:** wrong keys, the wrong side acting, cancelling while money is locked.
- **Wallets:** login, PIN, sign-up, send, receive, bank in and out (simulated), on-chain withdraw.
- **Integrity:** the invariants above hold across every test deal, and settle/cancel retries are safe after lost replies.
