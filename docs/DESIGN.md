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

When the buyer pays in the app, the preimage (the secret) is made **on the buyer's device** and split 2-of-3 (see §10). For payments made from outside the app, the engine makes it with `crypto.randomBytes(32)` when the lock is created, kept in PayDuo's data file (the whole file is encrypted with AES-256-GCM), and never returned by the API until its lock is settled. After that it becomes the receipt: anyone can check `sha256(preimage) == payment_hash`.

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

Timers (testnet config): seller ships within 4 days (5 for work), buyer checks within 2 days, a lock lives 7 days, and PayDuo acts 2 hours before a lock would expire on its own, so Fiber never decides by timeout. A background tick (every 5 seconds) applies the timer rules.

Why 7 days: Fiber 0.10 refuses any route whose held time, meaning the invoice's final expiry plus each hop's margin, exceeds its 14-day `tlc_expiry_limit`. We found this when 14-day locks stopped routing after the upgrade. Plain payments were unaffected.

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

## 5. Why a hub, and Fiber versions

**Hub.** Every wallet opens one channel to the PayDuo hub, and payments route wallet → hub → wallet. This gives every new user inbound and outbound liquidity at sign-up without them finding peers, and makes routes one hop long, so locks settle in about a second. The cost is that one operator (us) sits on every route between PayDuo wallets.

To reach beyond PayDuo, `scripts/join-public-network.js` connects the hub to the public Fiber testnet nodes run by the Fiber team (the bootnodes in fnn's own testnet config) and opens a **public channel** with one of them. After that:

- a PayDuo wallet can pay any Fiber invoice, routed wallet → hub → outside node → …;
- outside wallets can route to PayDuo.

`/proof` marks each hub channel as "PayDuo wallet" or "Outside node", and shows how many nodes the hub sees in the public graph.

**Versions.** The server nodes started on fnn 0.9.0 and were upgraded to **0.10.1**, the version the browser wallet (fiber-js 0.10.1) and the public testnet nodes run.

Version 0.10 only opens or accepts channels in its newer format (`CHANNEL_V2`), so a 0.10 browser node or public node can't open a channel with a 0.9 node. We found this by testing.

- **Upgrade:** fnn migrates its own store on first start (one non-breaking migration). Existing channels carry over in the older format and keep working, and new channels use the new format.
- **Backup:** `deploy/start.sh` backs up every node store before the first 0.10.1 start and answers fnn's one-time migration question.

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

`npm run selftest` runs 49 checks against mock Fiber nodes that follow the hold-invoice rules (`scripts/mock-fiber.js`). They cover:

- **Money flow:** the deposit is final; the balance leaves the buyer but doesn't reach the seller until release; full escrow; milestones paid stage by stage.
- **Timers:** auto-release after proven delivery; auto-refund when the seller never ships; acting before a lock expires; unpaid requests and deposits expiring.
- **Disputes:** refund, release and split; evidence required; reviewer login and PIN.
- **Permissions:** wrong keys, the wrong side acting, cancelling while money is locked.
- **Wallets:** login, PIN, sign-up, send, receive, bank in and out (simulated), on-chain withdraw.
- **Integrity:** the invariants above hold across every test deal, and settle/cancel retries are safe after lost replies.
- **Agreement and record:** paying against a changed fingerprint is refused; the record is sealed; a released entry's secret matches its payment hash; editing one word is detected.

## 8. Deal agreement and tamper-evident record

**The agreement.** When a deal is created, the engine writes its terms as one JSON object and stores its SHA-256 as the deal's **agreement fingerprint**. The terms include:

- the parties;
- the item and description;
- the price in CKB and the currency it was shown in;
- the payment plan (deposit and stages, with what happens to each);
- the holdback;
- the shipping and checking deadlines;
- the acceptance, refund and dispute rules.

The keys are sorted, so the same terms always give the same fingerprint.

- The side that creates the deal agrees by creating it.
- The other side must tick **"I agree to these terms"**, and the app sends the fingerprint it showed them. If the stored terms no longer match that fingerprint, payment is refused (HTTP 409), so a buyer can't be charged against terms they didn't see.
- A buyer who pays from outside the app (for example, their own Fiber node) is recorded as having agreed by paying (`explicit: false`).

**The record.** Every history entry is sealed to the one before it:

```
entry.hash = sha256(prev + stableJSON({ at, event, note, stage, data }))      first prev = 0x00…00
```

Changing, removing or reordering any entry breaks every seal after it. `GET /api/orders/:id/audit` returns the agreement, the full record and the result of re-checking both, and the deal page shows it under **Deal record**. Entries carry structured `data`:

| Entry | What it records |
| --- | --- |
| created / agreed | the agreement fingerprint, who agreed, and whether they ticked the box |
| deposit_paid, stage_locked | the Fiber `send_payment`: payment hash, amount, invoice type |
| shipped / submitted | **Submitted**: the seller's proof plus a SHA-256 of each uploaded file. It shows something was sent, not that it arrived or is right |
| delivered | **Delivered**: delivery proof and its file fingerprints; the check window starts |
| released | **Accepted**: the `settle_invoice` call, payment hash, the revealed secret (anyone can check sha256(secret) = payment hash) and the time it took |
| dispute_opened / seller_responded | the reason, each side's answer, and the fingerprints of their evidence |
| decision | the reviewer's name, the outcome, the reason, every piece of evidence considered, and the agreement fingerprint the decision was made under |
| refunded / split | the `cancel_invoice` / `settle_invoice` calls that carried out the decision |

Uploaded evidence is fingerprinted with SHA-256 on upload, so a file can't be swapped later without the record showing it.

**What this does and doesn't prove.** The record shows what was agreed, what each side submitted, who decided, and which Fiber call moved the money. Anyone holding the deal link can re-check it. It doesn't prove the quality of a delivery: a file fingerprint shows a file existed, not that it was good. And because PayDuo writes the record, a full rewrite of every entry by PayDuo itself would still verify. The next step is to publish each record's latest seal on CKB, so that even PayDuo can't rewrite it.

## 9. Conditions, reputation and the public proof

**Conditions.** Each deal page lists every rule that can move money, with the action and who decides it:

| Condition | Action | Decided by |
| --- | --- | --- |
| Buyer pays a requested stage | Lock that stage | Buyer, then automatic |
| Buyer accepts | Release the stage | A person (the buyer) |
| Delivery proven, quiet check window | Release the stage | Automatic timer |
| Not shipped or delivered by the deadline | Refund the stage | Automatic timer |
| Problem reported with evidence | Freeze only that stage | Buyer reports, then automatic |
| Reviewer decides | Release, refund or split | A person (reviewer) |

The engine never judges quality.

**Reputation.** Seller and buyer counts come from settled deals, with every paid-out lock listed as a receipt that can be checked in the browser (`/u/<handle>`).

**Public proof.** `/proof?deal=<id>` shows one deal end to end: the agreement fingerprint (re-checked against the stored terms), who agreed, each invoice's payment hash with a check of the revealed secret, any reviewer decisions, and whether every seal in the deal record checks out.

**Channel evidence.** For every hold invoice, the engine reads the buyer's and seller's channels with `list_channels` at three moments: before paying, while locked, and after release or refund. `/proof?deal=<id>` shows them as a table. While locked, the amount has left the buyer's spendable balance and sits as *offered* (in flight). On the seller's side it shows as *received* but not spendable. Release moves it into the seller's spendable balance; a refund returns it to the buyer. Other deals on the same channels can move these numbers too, so the table shows the changes. A self-test checks the exact changes.

**Not yet covered:** a deal paid end to end by an outside wallet through the public graph (the channel exists once the script runs, but routing into a seller's private channel needs route hints we haven't added), and independent reviewers.

## 10. Who holds the lock secret (split custody)

Fiber settles a hold invoice for whoever reveals the preimage behind its payment hash, and Fiber doesn't judge delivery. So **whoever controls the preimage controls release**. PayDuo splits that control.

**How a lock is made (when the buyer pays in the app):**

1. The buyer's device makes a random 32-byte secret P. It sends only `sha256(P)` to PayDuo, which creates the seller's hold invoice from that hash (`new_invoice` with `payment_hash`).
2. The device splits P with 2-of-3 Shamir sharing over GF(256) (`public/shamir.js`):
   - **s1** stays on the buyer's device, together with P;
   - **s2** goes to PayDuo;
   - **s3** is encrypted on the buyer's device to each of the seller's registered device keys (ECDH P-256, then AES-GCM), so PayDuo stores only ciphertext.
3. Any two shares rebuild P. One share says nothing about it.

**Who can move locked money:**

| Who | Can they release (settle) to the seller? | Can they refund (cancel)? |
| --- | --- | --- |
| PayDuo alone (s2) | **No** | Yes. Cancel needs no secret and only ever returns money to the buyer |
| Seller alone (s3) | **No** | No |
| Buyer (P on their device) | Yes: **Release** sends P | No (asks for a refund through a dispute) |
| Seller's device + PayDuo (s3 + s2) | Yes: after proven delivery and a quiet check window, or when a reviewer rules for the seller | n/a |

**Checking before the seller ships.** When the seller marks the item shipped (or delivers the work), their device opens s3 and sends it. PayDuo combines it with s2 and checks `sha256(P) == payment_hash`. If it doesn't match, shipping is refused with "Don't ship", so a buyer who tampered with their app can't trick a seller into sending goods against a lock nobody can open. After this check PayDuo holds P, which it needs to run the auto-release and dispute rules. The seller has already committed by shipping at that point.

**If nobody can open the lock in time** (the buyer never releases, and the seller never adds a share), the engine refunds the buyer before the lock expires.

**What's still trusted:**

- After the seller adds their share, PayDuo holds the full secret, so buyers rely on PayDuo to follow the dispute rules from shipping onward, as with any escrow. The deal record and `/proof` make any deviation visible.
- Hosted seller wallets' nodes run on PayDuo's server, so settled money lands in a node PayDuo hosts. "Keep my own keys" removes that for the wallet.
- Payments made outside the app (another Fiber wallet, the browser-wallet page) still use a secret PayDuo makes (`custody: server`). `/proof` shows which model each lock used.

Tests cover each rule:

- the lock uses the buyer's hash, and PayDuo's share is never returned;
- PayDuo alone can't release;
- a wrong seller share is caught;
- the buyer releases with P;
- s3 + s2 releases after a quiet check window;
- an unopenable lock refunds.
