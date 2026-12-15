# PayDuo API reference (for the frontend)

Base URL: `http://localhost:3000` when running locally. All bodies are JSON.
Errors always look like `{ "error": "plain-English message" }` with a matching HTTP status:
400 bad input, 403 wrong key or wrong person, 404 not found, 409 not allowed at this step, 413 file too big.

## Who is who

| Person | How they prove it | Where they get it |
|---|---|---|
| Seller | `sellerKey` | returned when the order is created |
| Buyer | `buyerKey` | returned when the order is created; the seller sends the buyer a link with it |
| Reviewer | `reviewerKey` | set in `config.json` |
| Wallet owner | `walletKey` | `POST /api/login` with username and PIN |
| Seller (dashboard, older) | `sellerToken` | returned on the seller's first order |

Send an order key as header `x-payduo-key: <key>` (or `?key=<key>` in the URL).
Send the wallet key as header `x-payduo-wallet: <walletKey>` (or `?wallet=<walletKey>`).
Send the seller token as header `x-payduo-seller-token: <token>`.

Suggested frontend links: `/o/<orderId>?key=<sellerKey>` for the seller, `/o/<orderId>?key=<buyerKey>` for the buyer.

## Wallets

Every user's wallet is their own Fiber node. PayDuo shows its balance and moves money with it, but the money sits in that user's own channels.
Demo users and PINs are set in `config.json` (`wallets`).

| Call | Body | Returns |
|---|---|---|
| `POST /api/login` | `{ "username": "@ada", "pin": "2222" }` | `{ walletKey, wallet: { id, name, handle } }` |
| `GET /api/signup` | – | `{ enabled }` |
| `POST /api/signup` | `{ "name", "username", "phone": "0803 123 4567", "pin": "4321", "agree": true }` | same as login. A brand-new wallet is then set up in the background |
| `POST /api/wallet/setup/activate` | – | the "Add CKB" button: when `setup.status` is `needs_funding`, finishes setting up the wallet and adds the first test CKB |
| `POST /api/wallet/test-ckb` | – | free test CKB from PayDuo's vault over Fiber, once a day: `{ amountCkb, paymentHash, status }` |
| `POST /api/wallet/setup/retry` | – | try setting up the wallet again after `setup.status` is `failed` |
| `GET /api/wallet` | – | `{ wallet, setup: { status: starting \| needs_funding \| funding \| connecting \| ready \| failed, error? }, balance }`. Wallet actions return 409 until `ready` |
| `GET /api/wallet/activity` | – | list of activity entries, newest first |
| `GET /api/wallet/orders` | – | every order this wallet sells or buys in; each has `viewerRole`, `myKey` (and `buyerKey` for the seller, to share) |
| `GET /api/users/:handle` | – | `{ id, name, handle }`, to check a username before sending |
| `POST /api/wallet/receive` | `{ "amountCkb": 40, "note": "Gele" }` | `{ invoiceAddress, paymentHash, amountCkb }`. Show `invoiceAddress` as text and a QR code |
| `POST /api/wallet/send` | `{ "to": "@tolucouture", "amountCkb": 25, "note": "..." }` or `{ "to": "fibt1..." }` | `{ to, amountCkb, paymentHash, status, feeCkb }` |
| `POST /api/wallet/withdraw/chain` | `{ "address": "ckt1q..." }` | `{ amountCkb, address, channelsClosed }`. Withdraws **everything** (it closes the wallet's channels); refused while money is locked in orders |
| `GET /api/bank` | – | `{ enabled, simulated, partnerName, ngnPerCkb, feePercent, banks: [{ code, name }], usdPerCkb, testCkb, starterCkb }` |
| `POST /api/bank/quote` | `{ "amountCkb": 100 }` or `{ "amountNgn": 5000 }` | `{ amountCkb, amountNgn, feePercent, ngnPerCkb }` |
| `POST /api/bank/resolve` | `{ "bankCode": "058", "accountNumber": "0123456789" }` | checks the 10-digit number; `accountName` is null in the demo (the user types it) |
| `POST /api/wallet/withdraw/bank` | `{ "amountCkb": 100, "bankCode": "058", "accountNumber": "0123456789", "accountName": "Tolu Adebayo" }` | `{ ref, amountCkb, amountNgn, bank, status: "naira_sent_simulated" }` |
| `POST /api/wallet/topup` | `{ "amountNgn": 5000 }` | `{ ref, amountCkb, amountNgn, payInto: { bank, accountNumber, accountName, reference }, status: "waiting_for_transfer" }` |
| `POST /api/wallet/topup/:ref/confirm` | – | the "I've sent the money" button: `status: "credited"` |

Bank transfers: the CKB really moves over Fiber between the user's wallet and the payout partner's node. The naira side (bank payout, name check, incoming transfer) is **simulated** and must be labelled so in the app.

Balance shape:

```text
{ currency, availableCkb        can be spent or withdrawn now
            lockedInDealsCkb    paid by this wallet, locked in orders until delivery
            incomingHeldCkb     buyers' money locked for this wallet as a seller
            canReceiveCkb       how much more can come in right now
            openChannels, channels[] }
```

Activity entry: `{ id, at, type, direction (in | out | none), amountCkb, amountNgn?, counterparty, note, status, orderId?, orderTitle?, reference? }`.
Types: receive, send, order_deposit, order_locked, order_released, order_refunded, order_split, withdraw_chain, withdraw_bank, topup_bank.
Status: done, waiting (payment request not paid yet), expired, locked, closing (on-chain withdrawal being confirmed).

## Creating an order (seller, logged in)

`POST /api/orders` with the seller's `x-payduo-wallet` header.

```json
{
  "type": "deposit_balance",          // "deposit_balance" | "escrow" | "milestones"
  "kind": "goods",                    // "goods" | "service" (milestones default to service)
  "title": "Custom emerald dress",
  "description": "Size 12, ankle length",
  "priceCkb": 400,                    // not needed for milestones
  "depositPercent": 50,               // deposit_balance only (default 50)
  "holdbackPercent": 20,              // 0–50, optional; allows a split if there is a dispute
  "buyerHandle": "@ada",               // if the buyer is on PayDuo, the order appears in their wallet
  "buyerName": "Ada",                  // for buyers not on PayDuo
  "stages": [ { "title": "Design", "amountCkb": 300, "description": "..." } ]   // milestones only, 1–20
}
```

Returns `{ order, sellerKey, buyerKey, sellerToken }`. The seller's name and handle come from their wallet.

## Reading

| Call | Who | Returns |
|---|---|---|
| `GET /api/orders/:id` | seller, buyer, reviewer | the order (see shape below) |
| `GET /api/my/orders` | seller token | all of this seller's orders, each with `sellerKey` and `buyerKey` |
| `GET /api/disputes` | reviewer | orders with an open dispute |
| `GET /api/reputation/:handleOrName` | anyone | reputation built from real payments |
| `GET /api/qr?text=...` | anyone | QR code (SVG) for a payment request or link |
| `GET /api/demo-accounts` | anyone | demo usernames and PINs for the login screen (turn off with `"showDemoLogins": false`) |
| `GET /api/health` | anyone | `{ ok, wallets: { id: { ok, name, handle } }, bankDesk, network, timings }` |

## Actions

Every action returns the updated order as the caller may see it. `:i` is the stage number, starting at 0.

| Call | Who | When it is allowed | Body |
|---|---|---|---|
| `POST /api/orders/:id/deposit/pay` | buyer (+ wallet header) | order `awaiting_deposit` | – |
| `POST /api/orders/:id/stages/:i/request` | seller | order `active`, stage `pending`, earlier stages finished | – |
| `POST /api/orders/:id/stages/:i/pay` | buyer (+ wallet header) | stage `awaiting_payment` | – |
| `POST /api/orders/:id/stages/:i/ship` | seller | goods, stage `locked` | `{ "proof": "DHL 123", "evidence": ["/uploads/..."] }` |
| `POST /api/orders/:id/stages/:i/delivered` | seller or reviewer | stage `shipped` | `{ "proof": "...", "evidence": [] }` |
| `POST /api/orders/:id/stages/:i/submit` | seller | service, stage `locked` | `{ "proof": "link to work", "evidence": [] }` |
| `POST /api/orders/:id/stages/:i/approve` | buyer | stage `shipped`, `delivered` or `submitted` | – |
| `POST /api/orders/:id/stages/:i/problem` | buyer | stage `shipped`, `delivered` or `submitted` | `{ "reason": "...", "evidence": ["..."] }` (at least one item) |
| `POST /api/orders/:id/stages/:i/respond` | seller | stage `disputed` | `{ "response": "...", "evidence": [] }` |
| `POST /api/orders/:id/stages/:i/resolve` | reviewer | stage `disputed` | `{ "outcome": "seller" \| "buyer" \| "split", "note": "..." }` |
| `POST /api/orders/:id/cancel` | seller or buyer | no stage has money locked | – |
| `POST /api/orders/:id/evidence` | seller or buyer | any time | `{ "filename": "photo.jpg", "dataUrl": "data:image/jpeg;base64,..." }` |

Evidence upload returns `{ url, type, bytes, uploadedBy }`. Put the `url` in the `evidence` array of ship / delivered / submit / problem / respond.
Allowed: JPG, PNG, WEBP, HEIC, MP4, MOV, WEBM, PDF, up to `maxUploadMb` (25 MB by default).

"pay" pays from the buyer's PayDuo wallet: the logged-in wallet (send `x-payduo-wallet`), or the wallet linked to the order. The first wallet to pay becomes the order's buyer wallet. A buyer who is not on PayDuo can instead pay the `invoiceAddress` shown on the deposit or stage lock from any Fiber wallet; PayDuo notices on its own.

## Order shape

```text
order
  id, type, kind, title, description
  sellerName, sellerHandle, sellerWalletId, buyerName, buyerHandle, buyerWalletId
  currency, priceCkb, holdbackPercent
  status            awaiting_deposit | active | completed | closed | cancelled
  viewerRole        seller | buyer | reviewer
  deposit           null, or { amountCkb, invoiceAddress, paymentHash, status, paidAt }
  stages[]
    index, title, description, amountCkb
    status          pending | awaiting_payment | locked | shipped | delivered | submitted
                    | disputed | released | refunded | split | cancelled
    locks[]         { role: main|holdback, amountCkb, invoiceAddress, paymentHash, status, preimage (only once Paid) }
    lockedAt, lockExpiresAt
    deliverBy       ship/deliver work by this time, or the buyer is refunded
    releaseAt       buyer must approve or complain by this time, or the seller is paid
    actBy           last moment PayDuo can still act on the lock
    shipping, delivery, submission   { proof, evidence[], at }
    dispute         { reason, evidence[], openedAt, response, responseEvidence[], outcome, note, resolvedAt }
    failedAttempts[]  payment requests that expired before being paid
    closedAt
  history[]         { at, event, note, stage }
```

All times are milliseconds since 1970 (use `new Date(value)`). Amounts are CKB.

## What each status means, in words for the screen

| Stage status | Buyer sees | Seller sees |
|---|---|---|
| pending | Waiting for the seller to request payment | Request payment when ready |
| awaiting_payment | Pay now. Your money is locked, not sent | Waiting for the buyer to pay |
| locked | Money safe. Waiting for the seller to ship / deliver | Money locked. Ship / deliver before `deliverBy` |
| shipped / delivered / submitted | Check it. Approve, or report a problem before `releaseAt` | Waiting for the buyer. Silence pays you |
| disputed | A reviewer is looking at it | Answer the problem with your evidence |
| released | Paid to the seller | Paid. Final |
| refunded | Your money came back | Refunded to the buyer |
| split | Part refunded to you | Part paid to you |

## Webhook (optional)

If `webhookUrl` is set in config, every event is POSTed there:
`{ orderId, event, note, stage, at, title, status }`.
Events: created, deposit_sent, deposit_paid, stage_requested, stage_sent, stage_locked, stage_payment_expired,
shipped, delivered, submitted, dispute_opened, seller_responded, released, refunded, split, cancelled.
Use it later to send WhatsApp, SMS or email messages.

## Reputation shape

```text
{ handle,
  asSeller: { orders, stagesReleased, ckbReleased, refundedForNoDelivery, disputes, disputesWon,
              disputesLost, splits, trustedSeller, disputeLossRate },
  asBuyer:  { orders, stagesPaid, disputesOpened, disputesLost, flagged },
  proofs:   [ { orderId, stage, amountCkb, paymentHash, preimage, at } ] }
```

Each proof is checkable by anyone: sha256(preimage) must equal paymentHash.
