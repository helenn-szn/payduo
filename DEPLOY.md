# Putting PayDuo online

- **Fly.io** runs the backend: PayDuo, the hub node, Tolu's demo wallet node, and a new Fiber node for every person who signs up. Everything is saved on a Fly volume (`/data`).
- **Vercel** shows the screens (the `public` folder) and talks to the Fly.io backend.

## 1. Fly.io (backend)

You need the Fly command-line tool (`fly`) and a Fly.io account. In PowerShell, in the `payduo` folder:

```powershell
fly auth login
fly launch --no-deploy --copy-config --name payduo-helen
fly volumes create payduo_data --size 3 --region lhr
fly secrets set HUB_PASSWORD="..." TOLU_PASSWORD="..." WALLET_PASSWORD="..."
fly deploy
```

- Use any app name. If you change it, put the same name in `public/config.js` (the `https://...fly.dev` address).
- The four secrets are new passwords you choose and keep safe:
  - `HUB_PASSWORD` locks the hub node's key.
  - `TOLU_PASSWORD` locks Tolu's demo wallet node's key.
  - `WALLET_PASSWORD` locks the keys of wallets made at sign-up.
  - Reviewers have their own accounts: `node scripts/add-reviewer.js <username> "<Full name>"` prints a password and PIN once.
- The server stays on all the time (`auto_stop_machines = "off"`), because PayDuo checks deal deadlines every few seconds.

## 2. Fund the nodes

Log in at `/review` as a reviewer, then open `/api/admin/host` with that reviewer login. It lists:

- `nodes`: the hub and Tolu, each with its CKB `address` and `onChainCkb`.
- `funderAddress`: PayDuo's starter account, which pays 200 CKB to each new sign-up.

Claim test CKB from https://faucet.nervos.org/ for the **hub**, **Tolu** and the **starter account**. Then connect Tolu to the hub:

```powershell
fly ssh console -C "node /app/scripts/connect-nodes.js 5000 5000"
```

Wait until both channels say `ChannelReady`.

## 3. Vercel (screens)

Import the GitHub repo in Vercel. No build step is needed: `vercel.json` serves the `public` folder. The screens call the Fly.io backend set in `public/config.js`.

## Updating

Push to GitHub. Vercel updates the screens by itself. For the backend, run `fly deploy` again; the nodes and data on the volume are kept.

## Costs

Fly.io's free plan includes $5 of usage a month. A 2 GB server running all month costs more than that, so the rest is pay-as-you-go. Stop it after judging with `fly scale count 0`.

## Azure (current host)

1. In Azure Cloud Shell, create a Key Vault and let the VM read it (see the security review for the exact commands).
2. Copy the package to the VM and run: `sudo KEYVAULT_URL=https://<vault>.vault.azure.net DOMAIN=<name>.cloudapp.azure.com bash payduo/deploy/azure-setup.sh`
   It moves every secret into Key Vault, leaves none on disk, encrypts the data file and wallet keys, and sets up nightly backups.
3. Make a reviewer: `sudo docker exec payduo node scripts/add-reviewer.js <username> "<Full name>"`.
