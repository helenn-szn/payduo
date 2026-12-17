# PayDuo

**Protect the buyer, protect the seller.** Safe payments for online sellers and freelancers, built on Fiber Network.

Three ways to pay:

- **Deposit + locked balance**: custom goods (a dress made to order).
- **Full escrow**: ready-made goods (sneakers in stock).
- **Milestones**: services and freelance work (a website paid in stages).

- The **deposit** goes to the seller at once, so work can start. It is final.
- The **balance** is **locked** before the seller ships. The seller can see it is real money, not a fake receipt.
- When the buyer taps **"I got it"**, or stays silent after delivery, the balance is released to the seller. Final: nobody can reverse it.
- If the seller never ships, the balance goes **back to the buyer** automatically.
- If there is a real problem, the buyer reports it **with evidence**, the money stays locked, and a reviewer decides.

Every user has a **PayDuo wallet**: send and receive money, see what is locked in orders, withdraw to a CKB address, or withdraw to a bank and add money from a bank (the bank side is simulated for the hackathon).
Each wallet is the user's **own Fiber node**. PayDuo runs the app and the deal rules. Hosted wallets' node keys are on PayDuo's server (encrypted), so PayDuo can technically move that money; see the custody table in the README.

Demo accounts (change the PINs in `config.json`):

| User | Username | PIN | Node |
| --- | --- | --- | --- |
| Tolu's Couture (seller) | `@tolucouture` | 1111 | port 8227 |
| Ada Obi (buyer) | `@ada` | 2222 | port 8237 |
| Payout partner / hub | – | – | port 8247 |

The app (screens) and the backend are both in this folder. Every API endpoint is described in **API.md**.

---

## 1. Try it in 5 minutes with pretend Fiber nodes (no crypto needed)

You need **Node.js** (the free "LTS" version from https://nodejs.org). Install it, then restart your computer.

1. Unzip the PayDuo folder somewhere easy, e.g. `C:\payduo`.
2. Open **PowerShell** (press the Windows key, type *PowerShell*, press Enter) and run:

   ```powershell
   cd C:\payduo
   npm install
   npm run selftest
   ```

   You should see `36 passed, 0 failed`. This checks every money rule for all three payment types and the wallet.

3. Start the pretend Fiber nodes (leave this window open):

   ```powershell
   npm run mock
   ```

4. Open a **second** PowerShell window and start PayDuo with short demo timers:

   ```powershell
   cd C:\payduo
   $env:PAYDUO_CONFIG = "config.demo.json"
   npm start
   ```

5. Open **http://localhost:3000** in your browser and tap a demo account to log in. To see both sides of a deal, open a second browser window (or a private window) and log in as the other account. The reviewer screen is at **http://localhost:3000/review** (key: `demo-reviewer-key`).

6. Optional: in a **third** PowerShell window, run a full order story through the API without the screens:

   ```powershell
   cd C:\payduo
   $env:PAYDUO_CONFIG = "config.demo.json"
   npm run demo-flow                  # deposit + locked balance, happy ending
   npm run demo-flow -- escrow        # full escrow, dispute, reviewer splits the money
   npm run demo-flow -- milestones    # 3-stage freelance job
   npm run demo-flow -- wallet        # send, receive, bank withdrawal, bank top-up
   ```

   Each step is printed in plain words. **http://localhost:3000/api/health** shows whether PayDuo can see the nodes.

Demo timers in `config.demo.json`: the seller has **2 minutes** to ship (3 for services), and the buyer has **1 minute** to check before silence releases the money. Before showing anyone, change `reviewerKey` in your config to your own secret. Real orders use days (see `config.example.json`).

---

## 2. Run it with real Fiber nodes on the CKB testnet

PayDuo needs three Fiber nodes on your laptop:

| Node | Folder | Ports to set in its `config.yml` (fiber / rpc) |
| --- | --- | --- |
| Tolu's wallet (seller) | `C:\fiber-seller` | 8228 / 8227 (the defaults, no change) |
| Ada's wallet (buyer) | `C:\fiber-buyer` | 8238 / 8237 |
| Hub / payout partner | `C:\fiber-hub` | 8248 / 8247 |

The hub connects the wallets to each other: payments go wallet → hub → wallet. It only passes payments on; it cannot keep them. In the demo, the hub also plays the bank payout partner.

### a. Get set up for the hackathon

- Do the **Registration quest** on CKBoost.
- Join the **Build on CKB** Telegram group (ask the Fiber team there if anything gets stuck).

### b. Install the seller node

In PowerShell:

```powershell
$env:NETWORK = "testnet"
$env:INSTALL_DIR = "C:\fiber-seller"
irm https://raw.githubusercontent.com/nervosnetwork/fiber/main/tools/install/install.ps1 | iex
```

Follow the installer. It creates a wallet and asks you for passwords. **Write the passwords down**; they can't be recovered. At the end it shows your **testnet address** (starts with `ckt1`). Copy it.

### c. Install the buyer node and the hub node

Same again for the buyer, with a different folder:

```powershell
$env:NETWORK = "testnet"
$env:INSTALL_DIR = "C:\fiber-buyer"
irm https://raw.githubusercontent.com/nervosnetwork/fiber/main/tools/install/install.ps1 | iex
```

Then open `C:\fiber-buyer\config.yml` in Notepad and change the two port numbers, so the buyer node doesn't clash with the seller node:

| Find | Change to |
| --- | --- |
| `listening_addr: "/ip4/0.0.0.0/tcp/8228"` (under `fiber:`) | `listening_addr: "/ip4/0.0.0.0/tcp/8238"` |
| `listening_addr: "127.0.0.1:8227"` (under `rpc:`) | `listening_addr: "127.0.0.1:8237"` |

Then once more with `$env:INSTALL_DIR = "C:\fiber-hub"`, and in `C:\fiber-hub\config.yml` use **8248** and **8247** instead.

### d. Get free testnet CKB

Go to the faucet at **https://faucet.nervos.org/** and send testnet CKB to **all three** addresses: each needs at least about 700 CKB (500 for its channel plus fees), and the hub about 1,300 (it opens a channel to each wallet). The faucet may limit how much you can claim at once; claim again later if needed.

### e. Start the three nodes

Open a PowerShell window for each node and leave them running (and the same for `C:\fiber-hub`):

```powershell
cd C:\fiber-seller
.\start-node.ps1
```

```powershell
cd C:\fiber-buyer
.\start-node.ps1
```

If Windows blocks the script, use `start-node.bat` instead.

### f. Connect PayDuo to the nodes

```powershell
cd C:\payduo
copy config.demo.json config.json
npm run check-nodes
```

All three should say **Running**. Now connect each wallet to the hub:

```powershell
npm run connect-nodes -- 500 500
```

The first number is what each wallet can **send** (it puts that much in its channel to the hub), the second what it can **receive** (the hub puts that much in a channel to the wallet). Each channel waits for the CKB testnet to confirm it, usually a few minutes. If the hub's receiving channel fails, tell me the message: Fiber's rules on two channels between the same pair of nodes are the one part I could not test.

### g. Start PayDuo

```powershell
npm start
```

Then, in another window, `npm run demo-flow` (and `-- escrow`, `-- milestones`, `-- wallet`). Every deposit, lock, release, split and refund is now a real Fiber payment on testnet. The amounts in the demo are small (20–30 CKB) so your channel lasts.

---

## 3. Record the demo video (what to show the judges)

(Do this once the new screens are ready.)

1. Seller creates an order: "Custom dress, 400 CKB, 50% deposit".
2. Buyer pays the deposit. Show it arrive with the seller as **final**.
3. Seller taps "Item is ready". Buyer pays the balance and it shows **🔒 Locked**.
4. Seller ships with a tracking number, then marks delivered.
5. **The strongest moment:** the buyer says nothing, the countdown hits zero, and the balance is **released automatically**. Explain that the buyer can't reverse it.
6. Run a second order where the seller never ships: the balance **returns to the buyer** on its own.
7. Run a third order with a problem: buyer uploads a photo, seller answers, the reviewer decides. With a 20% holdback the reviewer can **split** the money.
8. Show a **freelance milestone** job: each stage locked, delivered and paid on its own.
9. Show the seller's **reputation**, and that each paid order has a receipt anyone can check.

---

## 4. What is real and what is simplified (say this in the submission)

| Part | Status |
| --- | --- |
| Deposit payment, balance lock, release and refund | **Real Fiber payments** when running with real nodes (`new_invoice`, hold invoice, `send_payment`, `get_invoice`, `settle_invoice`, `cancel_invoice`) |
| Automatic release after silence, automatic refund if not shipped | **Real**: PayDuo's timer calls Fiber |
| Wallets | **Real**: each user's wallet is their own Fiber node; balance comes from its channels; send, receive and order payments are real Fiber payments. **Simplified**: PayDuo runs the nodes for the demo users and logs in with a PIN. Later: a wallet that runs on the user's phone |
| Withdraw to a CKB address | **Real**: closes the wallet's channels and pays its share to the address on the CKB chain |
| Bank withdrawal and bank top-up | **CKB side real** (Fiber payment between the wallet and the payout partner's node). **Naira side simulated** (no bank money moves, account-name check not done). Later: a licensed payout partner, and stablecoins (RUSD) so the naira value doesn't swing |
| Delivery confirmation | **Simplified**: the seller enters the courier's proof. Later: dispatch partners confirm in the app |
| Evidence | **Real uploads** (photos, videos, PDFs), stored on the PayDuo server |
| Split decisions | **Real**: two Fiber locks per stage (main + holdback); a split releases one and refunds the other |
| Reputation | **Real**: counted only from completed Fiber payments, each with a checkable receipt (secret + fingerprint) |
| Reviewer | **Simplified**: one shared reviewer key instead of reviewer accounts |
| Notifications | **Hook only**: PayDuo sends each event to a webhook; connecting it to WhatsApp/SMS is later |
| Prices | Testnet CKB. Later: stablecoins (RUSD is already listed in the Fiber testnet config) and naira through a partner |

---

## 5. How it works inside

- `server.js`: the API (see API.md). Who can do what is checked with the wallet login, and the seller, buyer or reviewer key.
- `src/wallets.js`: wallets: balance, send, receive, withdrawals, bank (simulated naira side).
- `src/ckb-address.js`: reads a CKB address for on-chain withdrawals.
- `src/engine.js`: all the order rules. The balance is a Fiber **hold invoice** created on the seller's node with only the **fingerprint** of a secret. PayDuo keeps the secret. Releasing (`settle_invoice` with the secret) can only pay the seller; refunding (`cancel_invoice`) can only return money to the buyer. **PayDuo can never keep the money.**
- `src/fiber.js`: talks to a Fiber node (numbers are sent as hex, 1 CKB = 100,000,000 shannons).
- `scripts/mock-fiber.js`: pretend nodes for testing without crypto.
- `scripts/selftest.js`: checks every rule and where the money ends up.
- `scripts/demo-flow.js`: runs a full order story against a running PayDuo.
- `data/`: orders (`orders.json`) and uploaded evidence (`uploads/`).

**Timing rules** (`config.json`, in seconds):

| Setting | Meaning |
| --- | --- |
| `shipDeadlineSeconds` | How long the seller has to ship after the balance is locked, before the buyer is refunded |
| `workDeadlineSeconds` | Same, for services: how long the freelancer has to deliver a stage |
| `checkWindowSeconds` | How long the buyer has to check the item or the work, before silence pays the seller |
| `lockSeconds` | How long Fiber holds the balance. Must be between 57,600 (16 hours) and 1,209,600 (14 days) |
| `safetyMarginSeconds` | PayDuo acts this long before the lock runs out, because an expired lock always refunds the buyer |

---

## 6. If something goes wrong

- **"Cannot reach the seller/buyer Fiber node"**: that node's PowerShell window isn't running, or the port in `config.json` doesn't match its `config.yml`.
- **The balance never shows Locked**: run `npm run check-nodes` and check the channel says `ChannelReady` and the buyer has enough balance.
- **Wrong password when starting a node**: use the exact password from the installer.
- **Still stuck**: ask in the Build on CKB Telegram group, and include the error message.


## Sign-up: a brand-new wallet for every user

When someone signs up, PayDuo creates their own Fiber wallet from scratch (`src/wallet-host.js`):

After sign-up the user taps **Add 1,000 CKB** to activate the wallet; steps 2 and 3 run then, and the vault (the hub) pays them their first test CKB over Fiber. They can get more test CKB from **Add money** once a day.

1. **Creating your wallet:** a new CKB key, a node config with free ports (from `walletHost.firstPort`, 10 apart), and a new Fiber node started in `walletHost.baseDir`.
2. **Adding starter CKB:** a new Fiber wallet needs about 100 CKB of its own before it can join a payment channel, so PayDuo sends it `starterCkb` (200) test CKB on the CKB chain from PayDuo's own funding account, using ckb-cli.
3. **Connecting:** the hub connects to the new wallet and opens a `channelCkb` (300) CKB channel to it.

With the pretend nodes (`"mode": "mock"`) this takes a few seconds. With real nodes, set in `config.json`:

```json
"walletHost": {
  "mode": "fnn",
  "fnnPath": "C:\\fiber-hub\\fnn.exe",
  "configTemplate": "C:\\fiber-hub\\config.yml",
  "ckbCliPath": "C:\\fiber-hub\\ckb-cli.exe",
  "ckbRpcUrl": "https://testnet.ckb.dev/",
  "baseDir": "C:\\payduo-wallets",
  "password": "a strong password for the new wallets' keys",
  "firstPort": 8300, "starterCkb": 200, "channelCkb": 300
}
```

On start, PayDuo prints its funding account's address. Fund it from https://faucet.nervos.org/ (about 200 CKB per sign-up). The hub also needs about 300 CKB on chain per sign-up for the channel. `GET /api/admin/host` (reviewer key) shows the funding account and how many sign-ups it can pay for. When PayDuo restarts, it starts every user's wallet node again. In the real setup, each user's node runs on the PayDuo computer; in a real product, the wallet would run on the user's phone.

## Dollar amounts

Balances show a dollar value using `usdPerCkb` in `config.json` (default 0.0008, close to the CKB market price in December 2026). Test CKB has no real value; the dollar figure only shows what the same amount of real CKB would be worth.
