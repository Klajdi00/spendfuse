# SpendFuse

**The seatbelt for AI agents with wallets.**

AI agents are starting to pay for things on their own — mostly **x402**
("HTTP 402 Payment Required": a URL answers 402 with a price in USDC and the
caller pays per request). Give an agent a wallet and a prompt, and one bad
instruction, prompt injection or SDK bug can empty it. A prompt can't enforce
a budget. **Code can.**

SpendFuse sits between any AI agent and the money:

- **Hard caps** — a fixed maximum per payment and per UTC day. Never
  overridable, not even by a human approval.
- **Allowlist / deny list** — which wallet addresses the agent may pay, and
  (for x402) which web hosts it may buy from.
- **Human approval** — payments above a line wait for a person to click
  **Approve and pay** (or Deny) in the console; they expire on their own.
- **Kill switch** — one button freezes every payment instantly, including
  pending approvals. It never waits behind a payment in progress: it is
  written at once, and every payment checks it again right before money
  moves.
- **Audit log** — every request, decision and outcome in an append-only
  hash-chained ledger; edit any line and verification says exactly where.
- **MCP server** — agents call the guard as Model Context Protocol tools
  (Claude Code, Codex, any MCP client).
- **The agent never holds the key.** It only has an API token that can ask;
  the guard holds the wallet and enforces the policy before signing anything.
- **Two rails, one policy:** direct ERC-20 transfers to an address, and
  **x402 payments** (exact scheme, EIP-3009 `transferWithAuthorization`) to
  any paid URL.
- **On-chain enforced limits (SpendVault contract):** in vault mode the money
  sits in a contract, not in a hot wallet. The contract itself refuses a
  payment above the per-payment cap, above the daily cap, to a denied or
  unlisted address, or while paused — even if the guard's operator key is
  used directly and the guard is bypassed. Approvals above the line are
  **signed by the owner's own wallet** (`ownerPay`) and verified on-chain;
  the guard never holds the owner key. Verified on a real EVM in
  `node scripts/vault-live-test.mjs` (40 checks).

> **Status: early MVP.** Runs in **simulation mode** by default (no key, no
> real money moves: transfers and x402 signatures are simulated). **Live
> mode** (one env key) sends real USDC transfers and signs real EIP-3009
> x402 payments on Base and Base Sepolia. **Vault mode**
> (`FUSE_VAULT_ADDRESS`) puts the money in the `SpendVault` contract with the
> hard limits enforced on-chain. See [Roadmap](#roadmap).

## Quick start

Requires Node.js 20+ (developed on Node 26).

```bash
npm install
cp policy.example.json policy.json     # adjust the limits to taste
npm start                              # http://127.0.0.1:3300
```

No wallet key or token is needed for the demo. In simulation mode the server
prints two built-in development tokens:

```
dev tokens (simulation only): admin=dev-admin-token agent=dev-agent-token
```

Open **http://127.0.0.1:3300/**, paste the admin token, and you are in the
console.

```bash
npm test          # 128 Vitest tests: money, policy, ledger, engine, x402, HTTP API, config, network guard, teams, rules, finance, notifications
npm run typecheck
node scripts/mcp-smoke.mjs        # with the guard running: a real MCP client end to end

# On-chain limits (needs Foundry: forge + anvil):
cd contracts && forge test        # 17 Solidity tests of the SpendVault contract
cd .. && node scripts/vault-live-test.mjs   # live test: Anvil + real guard + real transactions
```

## Try it without an agent

```bash
# 1. Small payment, below the approval line: paid automatically (simulated)
curl -s -X POST http://127.0.0.1:3300/api/payments \
  -H "Authorization: Bearer dev-agent-token" -H "Content-Type: application/json" \
  -d '{"to":"0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed","amount":"1.25","reason":"Search API credits","id":"search-1"}'

# 2. Bigger payment, above the approval line: stays pending until a person decides
curl -s -X POST http://127.0.0.1:3300/api/payments \
  -H "Authorization: Bearer dev-agent-token" -H "Content-Type: application/json" \
  -d '{"to":"0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed","amount":"3.50","reason":"GPU rental — 2 hours"}'

# 3. See it in the console (http://127.0.0.1:3300/), click "Approve and pay"
#    or approve it over the API with the admin token:
curl -s -X POST http://127.0.0.1:3300/api/admin/approvals/<id> \
  -H "Authorization: Bearer dev-admin-token" -H "Content-Type: application/json" \
  -d '{"decision":"approve"}'

# 4. Over a cap: denied with the rule that said no
curl -s -X POST http://127.0.0.1:3300/api/payments \
  -H "Authorization: Bearer dev-agent-token" -H "Content-Type: application/json" \
  -d '{"to":"0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed","amount":"9"}'

# 5. x402: fetch a URL that asks for payment (HTTP 402). Free URLs come back
#    untouched; paid ones go through the same policy, caps and approvals.
curl -s -X POST http://127.0.0.1:3300/api/x402/fetch \
  -H "Authorization: Bearer dev-agent-token" -H "Content-Type: application/json" \
  -d '{"url":"https://api.example.com/premium-data","reason":"Market data"}'
# -> { payment: { status: "settled" | "pending" | "denied" | "failed", ... }, http: { status, body, ... } | null }
# Once settled (immediately or after an approval), collect the answer:
curl -s http://127.0.0.1:3300/api/x402/result/<id> -H "Authorization: Bearer dev-agent-token"

# 6. Freeze everything / unfreeze
curl -s -X POST http://127.0.0.1:3300/api/admin/kill \
  -H "Authorization: Bearer dev-admin-token" -H "Content-Type: application/json" -d '{"on":true}'
```

Note: in **simulation mode** the x402 signature is fake, so a real x402
server will refuse it (recorded as `failed`, nothing spent); the flow is
exercised against the local mock x402 server in the tests and the MCP smoke
script. Real x402 purchases need live mode (a funded key).

## The x402 rail (HTTP 402 payments)

`POST /api/x402/fetch` with `{ "url": "https://…", "method"?: "GET"|"POST", "body"?: …, "reason"?: "…", "id"?: "…" }`:

1. The guard asks the URL once **without paying**. If the answer is not 402,
   it returns the answer untouched (`payment: null`) — no payment, no ledger
   entry. Before any contact: a host outside a non-empty `allowHosts` is
   refused (`403 host_not_allowed`, nothing fetched). In live mode, addresses
   on a private or local network (localhost, 10.x, 192.168.x, cloud metadata
   169.254.169.254, IPv6 private ranges…) are refused too, checked on the
   address actually connected to, so a DNS name that points there is caught.
   Redirects are followed one hop at a time (5 at most), each hop checked
   again the same way.
2. On 402, the guard reads the **x402 v2** `PAYMENT-REQUIRED` header (or a
   v2 JSON body) and picks the first option it can pay: scheme `exact`,
   network `eip155:<your chain>`, your token address, EIP-3009 transfer
   (default; Permit2/ERC-7710/upfront flows are skipped), a valid `payTo`
   and amount, and the token's EIP-712 domain in `extra.name` /
   `extra.version`. If there is none, it answers `422` and pays nothing.
3. The **same policy** applies: kill switch, `allowHosts`, recipient
   allow/deny lists, per-payment cap, daily cap (settled + pending), then
   the approval line. Everything goes in the ledger like any payment.
4. Within the limits: the guard signs an **EIP-3009
   `TransferWithAuthorization`** for exactly the quoted amount and `payTo`
   (valid for `maxTimeoutSeconds`, capped at one hour), retries the request
   with `PAYMENT-SIGNATURE` (base64 JSON `{ x402Version: 2, resource,
   accepted, payload: { signature, authorization } }`), and reads
   `PAYMENT-RESPONSE` for the settlement transaction.
5. On success the resource's answer is returned and stored (body up to
   200 KB, in `data/x402-responses/<id>.json`, gitignored). `GET
   /api/x402/result/<id>` returns the payment view plus the stored answer
   once settled.
6. Above the approval line: `status: "pending"`, no signature is made yet.
   When a person approves, the guard **asks the URL again** for a fresh
   challenge and only pays if the `payTo` is still the same and the price
   is **no higher** than what was approved (a lower price is paid at the
   lower price; a higher price or another address fails with a plain
   message and pays nothing). Pending requests expire like any other.
7. Failures are recorded with a plain explanation. If the request fails
   **after** the signed authorization was sent (network error, timeout), the
   payment may still settle, so that failed request **counts against the
   daily cap** to be safe; a refusal or a server error does not.

Only one payment option is used per call, and only the guard's own token on
its own chain. The agent never sees the challenge's signing key or the
wallet key: it just gets the answer or a clear no.

## On-chain enforced limits: the SpendVault contract

In EOA mode the off-chain guard enforces the policy before signing; someone
with the guard host or its key could bypass it. **Vault mode** moves the
enforcement itself on-chain:

- The USDC sits in **`SpendVault`** (`contracts/src/SpendVault.sol`), not in
  a hot wallet. Two keys:
  - **operator** — the guard's key. It can call `pay(to, amount, ref)` only
    inside every rule; above the approval line the contract refuses it.
  - **owner** — a person / treasury / multisig. It sets the policy, pauses
    everything (on-chain kill switch), manages both lists, can sweep the
    funds, and is the only one who can call `ownerPay(to, amount, ref)`
    (the human approval) — still inside the per-payment and daily caps.
- The contract refuses, in order: paused · bad recipient · zero amount ·
  denylisted · not on a non-empty allowlist · above the per-payment cap ·
  above the daily cap (settled today by UTC day, UTC = `block.timestamp / 86400`) ·
  above the approval line for the operator. Custom errors name the rule
  (`VaultPaused`, `RecipientDenied`, `RecipientNotAllowed`,
  `OverPerTransactionCap`, `OverDailyCap`, `ApprovalRequired`,
  `TransferFailed`, …).
- `ref` in every payment is `keccak256(requestId)`, so each on-chain `Paid`
  event matches one ledger entry.
- `today()` gives the day and the amount spent that day on-chain, in case the
  guard's own ledger and the chain ever need comparing.

**Guard in vault mode** (`FUSE_VAULT_ADDRESS` + `FUSE_PRIVATE_KEY` as the
operator key; no owner key needed):

- Automatic payments (within the approval line): the guard's operator key
  calls `SpendVault.pay(...)`.
- Above the line: the request waits as pending. Its view carries
  `ownerPayData`, the exact calldata of `SpendVault.ownerPay(to, amount,
  ref)`. In the console, **Approve & sign in wallet** asks the owner's own
  wallet (MetaMask, Rabby…) to send that transaction; the wallet returns the
  transaction hash, and the guard is told `{ "decision": "approve",
  "txHash": "0x…" }`. The guard then checks the chain before recording it:
  the receipt succeeded, it called the vault, and it contains a `Paid` event
  from the vault with `byOwner=true`, this recipient, this amount and
  `ref = keccak256(request id)`. Anything else is refused (`422
  tx_not_verified`) and the request stays pending. **The owner's key never
  touches the guard.**
- `FUSE_VAULT_OWNER_KEY` is optional and only a demo convenience for
  headless setups: with it, an admin can also approve without a wallet
  (`{ "decision": "approve" }`) and the guard calls `ownerPay` itself with
  that owner key. Without it, that path fails with a clear message and pays
  nothing; the console only shows the guard-key button when it is set.
- A refusal by the contract (e.g. the owner paused it on-chain) is simulated
  first, so it costs no gas, and is recorded in the ledger as `failed` with
  the contract's reason in plain words (`on-chain: the SpendVault is
  paused…`), counted as **not** spent.
- x402 payments are not available in vault mode yet (EIP-3009 needs a wallet
  that can sign for its own USDC balance; a contract vault would need
  ERC-1271/smart-account support). Use EOA mode for x402.

**Proof: `node scripts/vault-live-test.mjs`** starts Anvil (a real EVM, chain
id 84532), deploys `MockUSDC` + `SpendVault`, funds the vault, and runs 40
checks with throwaway test keys: with the operator key alone (guard
bypassed), a payment over the per-payment cap, over the approval line, over
the daily cap, to an unlisted address or while paused is refused by the
contract; then the real guard in vault mode — holding **no owner key** —
pays 1 USDC automatically, holds 3 USDC for approval, refuses a guard-key
approval, completes the payment when the owner's wallet signs `ownerPay` and
the guard verifies the transaction on-chain, refuses a transaction that is
not this request's payment, gets a guard-allowed payment stopped by the
owner's on-chain pause, reaches the 8 USDC daily cap, stops the next one,
and every ledger settlement matches a real on-chain transaction and a `Paid`
event. All 40 pass.

**Live testnet run on Base Sepolia** (chain id 84532, testnet USDC
`0x036CbD53842c5426634e7929541eC2318f3dCF7e`; needs a little Base Sepolia ETH
and testnet USDC from a faucet — test tokens, no real money):

```bash
node scripts/new-base-sepolia-keys.mjs   # once: writes .env.base-sepolia (gitignored), prints two addresses
# send about 0.01 Base Sepolia ETH and 8.6+ testnet USDC to the OWNER address it prints
node scripts/base-sepolia-live-test.mjs  # deploys SpendVault, starts the guard, runs the checks
```

The script sends a little ETH to the operator for gas from the owner,
deploys `SpendVault` (5 / 8 / 2 USDC limits), funds it with 8.5 testnet
USDC, starts the real guard in vault mode with only the operator key, pays
1 USDC automatically, holds 3 USDC for approval and completes it with the
owner's wallet (`ownerPay`, verified from its transaction hash), pays 2 + 2
USDC automatically to the 8 USDC daily cap, sees the next one denied, checks
the kill switch, the ledger and the chain's `Paid` events, and prints
Basescan links. Keys are never printed.

Manual deploy without the script:

```bash
cd contracts
forge create src/SpendVault.sol:SpendVault \
  --rpc-url https://sepolia.base.org \
  --private-key "$DEPLOYER_KEY" \
  --broadcast \
  --constructor-args 0x036CbD53842c5426634e7929541eC2318f3dCF7e \
    "$OWNER_ADDRESS" "$OPERATOR_ADDRESS" 5000000 8000000 2000000
# amounts are base units: 5 / 8 / 2 USDC (6 decimals)
```

Then send testnet USDC to the vault address and start the guard with
`FUSE_VAULT_ADDRESS`, `FUSE_PRIVATE_KEY` (operator) and `FUSE_AGENT_TOKEN` /
`FUSE_ADMIN_TOKEN`. Base mainnet works the same way with chain id 8453 and
real USDC — start with a small float.

> The vault contract is small and covered by tests, but it has **not been
> audited**. In production the owner should be a hardware wallet or multisig
> calling `setPolicy`, `setPaused` and `ownerPay` directly; the optional
> `FUSE_VAULT_OWNER_KEY` is only for demos and headless setups.

## Connect an agent over MCP

The MCP server (`src/mcp.ts`) is a thin stdio bridge to the running guard.
It runs from your SpendFuse checkout (run `npm install` there once), so use
the **full path** to `src/mcp.ts` where you cloned the repository: MCP
clients start the server from their own working directory, so a relative
path won't do. On Windows use forward slashes or doubled backslashes (for
example `C:\\tools\\spendfuse\\src\\mcp.ts`).

**Claude Code** (`.mcp.json` in the project or `claude mcp add`):

```json
{
  "mcpServers": {
    "spendfuse": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/spendfuse/src/mcp.ts"],
      "env": {
        "FUSE_URL": "http://127.0.0.1:3300",
        "FUSE_AGENT_TOKEN": "dev-agent-token"
      }
    }
  }
}
```

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.spendfuse]
command = "npx"
args = ["tsx", "/absolute/path/to/spendfuse/src/mcp.ts"]
env = { FUSE_URL = "http://127.0.0.1:3300", FUSE_AGENT_TOKEN = "dev-agent-token" }
```

Tools exposed to the agent:

| Tool | What it does |
| --- | --- |
| `pay(to, amount, reason?, request_id?)` | Ask the guard to pay `amount` USDC as text (`"1.50"`) to a wallet address. Answer: `settled`, `pending` (waiting for a person), `denied` (with the rule and a plain message) or `failed`. |
| `payment_status(id)` | Check a payment later (e.g. after a human approved it). |
| `fetch_paid_url(url, method?, body?, reason?, request_id?)` | Ask the guard to fetch a URL that may require an x402 payment. Free URL → answer with `payment: null`. Paid → same policy; when settled the answer is in `http.status` / `http.body`; when pending, wait for a person then call `x402_result`. |
| `x402_result(id)` | A payment request and, once settled, the stored answer of the x402 resource. |
| `guard_status()` | Freeze state, today's budget, limits, pending count. |

`request_id` makes retries safe: the same id with the same details returns
the same request and **never pays twice**. Reusing an id for a different
payment or URL is refused (409).

## How the guard decides

For every request (direct transfer, or the quote of an x402 call), in this
order:

1. **Kill switch on** → denied (`kill_switch`).
2. **Recipient on the deny list** → denied (`recipient_denied`).
3. **Allowlist non-empty and recipient not on it** → denied (`recipient_not_allowed`).
4. **Amount > `perTransactionMax`** → denied (`over_per_transaction_cap`); then
   the agent's own and the vendor's per-payment limits, if set
   (`over_agent_per_transaction_cap`, `over_vendor_per_transaction_cap`).
5. **Settled today + waiting today + amount > `dailyMax`** → denied (`over_daily_cap`);
   then the agent's and the vendor's daily limits, if set (`over_agent_daily_cap`,
   `over_vendor_daily_cap`). Pending approvals reserve their share of the day
   until approved, denied or expired.
6. **Last 60 minutes + amount > `hourlyMax`**, then the agent's `hourlyMax`, if
   set → denied (`over_hourly_cap`, `over_agent_hourly_cap`).
7. **Amount > `approvalAbove`** (or the agent's own `approvalAbove`) → waits
   for a person (`pending`). Above `twoApproversAbove`, two different
   people must approve.
8. **`newRecipientApproval` on and this address was never paid** → waits for
   a person (`pending`, `pendingWhy: "new_recipient"`).
9. Otherwise → paid (`settled`).

Hard caps (1–6) are never overridable. A human approval only resolves
steps 7–8. "Today" is the UTC day of the request. Every optional rule
(agents, vendors, hourly, new recipients, two people) is off unless the
policy sets it, so an older policy file decides exactly as before.

For x402, a host outside a non-empty `allowHosts`, or on a private network
in live mode, never reaches these steps: it is refused before any contact
(`403 host_not_allowed`). No payment was quoted, so nothing is written to
the ledger.

## Policy (`policy.json`)

```json
{
  "asset": {
    "symbol": "USDC",
    "address": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "decimals": 6,
    "chainId": 84532,
    "network": "base-sepolia",
    "explorerTx": "https://sepolia.basescan.org/tx/"
  },
  "perTransactionMax": "5",
  "dailyMax": "20",
  "approvalAbove": "2",
  "allowRecipients": [],
  "denyRecipients": [],
  "allowHosts": [],
  "approvalExpirySeconds": 300
}
```

- Amounts are text with at most `decimals` decimal places, handled as exact
  integer base units (no floating point).
- `allowRecipients: []` means anyone not denied may be paid; once non-empty,
  only those addresses may be paid. `denyRecipients` always wins.
- `allowHosts: []` means any public https host may be fetched for x402; once
  non-empty (e.g. `["api.example.com"]`), only those hosts are ever
  contacted, redirects included. Recommended for live use.
- `approvalAbove: null` disables human approval (not recommended).
- The example uses Base Sepolia USDC (testnet). For Base mainnet USDC use
  `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, chainId `8453`, network
  `base`, explorer `https://basescan.org/tx/`.

## Teams, rules and finance (optional)

Everything in this section is off until you set it. An older `policy.json`
and an older ledger keep working unchanged.

### Several agents and several people

Give each agent and each person their own token, so the ledger says who
asked and who approved:

```bash
FUSE_AGENT_TOKENS="research=<long random token>,buyer=<another one>"
FUSE_ADMIN_TOKENS="alice=<long random token>,bob=<another one>"
```

- Who is calling comes from the token, never from the request.
- An agent only sees its own requests (`/api/status`, `/api/payments/:id`,
  `/api/x402/result/:id`), plus its own limits and totals in `status.agent`.
- Approvals, denials and the kill switch record the person's name (`by`).
- The single `FUSE_AGENT_TOKEN` / `FUSE_ADMIN_TOKEN` still work: they act as
  `agent` and `admin`.

### More rules in `policy.json`

```json
{
  "hourlyMax": "10",
  "newRecipientApproval": true,
  "twoApproversAbove": "4",
  "agents": {
    "research": { "perTransactionMax": "1", "dailyMax": "5", "hourlyMax": "2", "approvalAbove": "0.5" }
  },
  "vendors": {
    "api.example.com": { "name": "Example data", "dailyMax": "3" },
    "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed": { "name": "GPU rental", "perTransactionMax": "4" }
  },
  "alerts": { "dailyPercent": [50, 80, 100], "hourlyAbove": "5" }
}
```

(Add these next to the settings shown above.)

- `agents`: limits for one agent, by the name in `FUSE_AGENT_TOKENS`. They
  can only be stricter than the global limits; an agent without an entry
  gets the global limits.
- `vendors`: limits per vendor. A vendor is a wallet address (the recipient
  of a transfer, or the `payTo` of an x402 payment) or a web host (the site
  an x402 payment buys from). `name` is shown in messages, receipts and
  reports.
- `hourlyMax`: most that may leave in any 60 minutes (settled + waiting).
- `newRecipientApproval`: the first payment to an address that was never
  paid waits for a person.
- `twoApproversAbove`: above this amount two different people must approve
  (it needs at least two named people in `FUSE_ADMIN_TOKENS`). The first
  approval is recorded as an `approval_vote`; one person can deny alone.
- `alerts`: send a notification when today's spending reaches these
  percentages of `dailyMax`, or when the last hour goes above `hourlyAbove`.

**Vault mode:** these extra rules are enforced by the guard, not by the
`SpendVault` contract, which still enforces only the global caps, lists and
pause. With two-person approval, the console only offers the owner's wallet
signature after a first person approved, and that signature counts as the
second approval. The owner can still call `ownerPay` directly with their own
key, so for a guarantee on-chain make the vault owner a multisig.

### Notifications (Slack, Teams, any webhook)

```bash
FUSE_NOTIFY_URL="https://hooks.slack.com/services/…"   # your incoming webhook
FUSE_NOTIFY_FORMAT=slack                               # slack | teams | json
FUSE_PUBLIC_URL="https://spendfuse.example.com/"       # optional: link to the console
```

The guard posts a message when a payment waits for approval (and after a
first approval of two), when a payment is denied, when an approved payment
fails, on the daily and hourly alerts, and when the kill switch changes.
Messages tell; they never approve: deciding happens in the console with an
admin token, so it works from a phone browser too. Sending never delays or
fails a payment. The agent's own words are shown as such and escaped, and
no token is ever included. Slack's incoming webhooks take this format; for
Teams, the `teams` format sends the same `{ "text": … }` body, which classic
incoming webhooks accept (Teams Workflows webhooks may need the `json`
format and a flow that reads it; not tested against a real Teams tenant).

### Receipts, exports and the monthly report

- **Task tag:** an agent can add `task` (80 characters at most, e.g. a ticket
  number) to a payment or an x402 fetch. It is shown to approvers and in
  exports, labelled as agent-claimed.
- **Receipt:** `GET /api/admin/receipts/:id` for a settled payment (the
  console's *Receipt* link opens a printable page).
- **CSV export:** `GET /api/admin/export?style=generic|xero|quickbooks&from=YYYY-MM-DD&to=YYYY-MM-DD`.
  `generic` lists every request with its status; `xero` (Date, Amount,
  Payee, Description, Reference) and `quickbooks` (Date, Description,
  Amount) list only real settled payments, as negative amounts, for a bank
  statement import. Dates are UTC days, written YYYY-MM-DD: pick that date
  format when importing. Cells are formula-safe (text an agent wrote cannot
  run as a spreadsheet formula). The column layouts follow the tools'
  published simple CSV formats but have not been tested against a live Xero
  or QuickBooks account.
- **Monthly report:** `GET /api/admin/report?month=YYYY-MM`: totals, by
  agent, by vendor, by day, and denials by rule. Simulated payments are
  counted apart.

## Simulation vs live

- **Simulation (default):** no `FUSE_PRIVATE_KEY` set → transfers, EIP-3009
  signatures and settlement hashes are simulated. Nothing real moves. The
  console shows a SIMULATION badge and strip.
- **Live:** set `FUSE_PRIVATE_KEY` (the guard's own wallet, 0x + 64 hex) and
  real tokens `FUSE_AGENT_TOKEN` and `FUSE_ADMIN_TOKEN`, or named ones in
  `FUSE_AGENT_TOKENS` and `FUSE_ADMIN_TOKENS` (≥ 16 characters, all
  different, at least one of each). Transfers: the guard sends
  `transfer(recipient, amount)` on the policy's chain with its own key and
  waits for confirmation. x402: it signs a real EIP-712
  `TransferWithAuthorization` from that same key (the facilitator pays the
  gas and settles it). A revert, RPC error or refused payment is recorded as
  `failed` and does not count as spent. Optional `FUSE_RPC_URL` picks a
  private RPC.

**Never put a key with more money than you are willing to lose in the guard
wallet.** It is a hot wallet with hard limits, not a vault. Keep only a small
float in it.

## Env variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `FUSE_POLICY` | `policy.json` | Policy file path |
| `FUSE_DATA_DIR` | `data` | Where `ledger.jsonl` and `x402-responses/` are kept |
| `FUSE_PORT` | `3300` | HTTP port |
| `FUSE_HOST` | `127.0.0.1` | Bind address |
| `FUSE_PRIVATE_KEY` | unset | Wallet key; set = live mode (in vault mode: the operator key) |
| `FUSE_RPC_URL` | chain default | Optional RPC in live mode |
| `FUSE_VAULT_ADDRESS` | unset | SpendVault contract address; set = vault mode (on-chain limits) |
| `FUSE_VAULT_OWNER_KEY` | unset | Vault mode, optional demo convenience: owner key so the guard itself can pay approvals above the line (`ownerPay`). Normally approvals are signed by the owner's wallet in the console and the guard holds no owner key |
| `FUSE_AGENT_TOKEN` | dev default in simulation | Token the agent gets (acts as agent `agent`) |
| `FUSE_ADMIN_TOKEN` | dev default in simulation | Token for the console / approvals (acts as person `admin`) |
| `FUSE_AGENT_TOKENS` | unset | Several named agents: `research=token,buyer=token` |
| `FUSE_ADMIN_TOKENS` | unset | Several named people: `alice=token,bob=token` (two needed for `twoApproversAbove`) |
| `FUSE_X402_ALLOW_PRIVATE` | `1` in simulation, `0` live | x402: may the guard fetch private and local network addresses |
| `FUSE_NOTIFY_URL` | unset | Webhook for notifications (https; `http://localhost` in simulation only) |
| `FUSE_NOTIFY_FORMAT` | `slack` | `slack`, `teams` or `json` |
| `FUSE_PUBLIC_URL` | unset | The console's address, linked in notifications |
| `FUSE_URL` (MCP) | `http://127.0.0.1:3300` | Guard address for `src/mcp.ts` |

## HTTP API

All bodies are JSON. Send `Authorization: Bearer <token>`. Agent endpoints
accept the agent token or the admin token; admin endpoints accept the admin
token only.

| Method & path | Who | Does |
| --- | --- | --- |
| `GET /` | anyone | The console page (needs the admin token to show data) |
| `GET /api/health` | anyone | `{ ok, mode }` |
| `GET /api/status` | agent/admin | Freeze state, limits, spent/pending/remaining today, pending and recent requests; in vault mode `vaultAddress` and `vaultOwnerKey` (pending views carry `ownerPayData`). For an agent: only its own requests, and `agent` with its own limits and totals |
| `POST /api/payments` | agent/admin | `{ id?, to, amount, reason?, task? }` → a request view |
| `GET /api/payments/:id` | agent/admin | One request (an agent sees only its own) |
| `POST /api/x402/fetch` | agent/admin | `{ url, method?, body?, reason?, task?, id? }` → `{ payment, http }` (see the x402 rail) |
| `GET /api/x402/result/:id` | agent/admin | `{ payment, http }`: a settled x402 request and its stored answer (an agent sees only its own) |
| `POST /api/admin/approvals/:id` | admin | `{ decision: "deny" }`, `{ decision: "approve" }` (guard's owner key or x402 completion) or, in vault mode, `{ decision: "approve", txHash }`: the owner's wallet already sent `SpendVault.ownerPay`, the guard verifies that transaction on-chain and records it (`422 tx_not_verified` if it is not this request's payment) |
| `POST /api/admin/kill` | admin | `{ on: true \| false }` |
| `GET /api/admin/ledger` | admin | `{ verify, entries }`: the full hash-chained log |
| `GET /api/admin/receipts/:id` | admin | A receipt for a settled payment (`409 not_settled` otherwise) |
| `GET /api/admin/export` | admin | CSV: `?style=generic\|xero\|quickbooks&from=YYYY-MM-DD&to=YYYY-MM-DD` |
| `GET /api/admin/report` | admin | `?month=YYYY-MM`: totals by agent, vendor, day and denial rule |

Errors are `{ error, message }`: `400` invalid request, `401` missing/wrong
token, `403` wrong role or an x402 host that is not allowed
(`host_not_allowed`), `404` unknown id/route (or another agent's request),
`409` not pending / id reused / frozen / already approved by you / no
receipt yet, `422` x402 payment option this guard cannot pay, `502` the
resource could not be reached.

## Security model (what it protects against, and what it doesn't)

**Protects against:** an agent overspending, a prompt-injected agent draining
the wallet, a buggy agent SDK with no spending limit, paying an unknown
recipient or an unlisted host, runaway loops (daily cap), a compromised agent
process (it only has an agent token, never the key), a late charge while you
are asleep (approval expiry), a price or address changed after approval (the
guard re-checks the fresh x402 challenge). Tampering with the audit log is
detectable by hash chain.

**Does not protect against:** someone who has the guard's private key or the
env file, someone with write access to the ledger or stored responses
(deleting lines cannot be detected from the remaining chain alone — keep
backups or anchor the latest hash), the admin token being stolen (it can
freeze/unfreeze and approve), a compromised guard host, or a hacked/upgraded
token contract. The x402 URL is fetched by the guard: use `allowHosts` to
limit where an agent can send it. In live mode private and local network
addresses are refused (set `FUSE_X402_ALLOW_PRIVATE=1` only to test against
a local x402 server); in simulation mode they are allowed for local tests.
A signed x402 payment is only sent to the server that asked for it: a
redirect to another site after signing is not followed. An x402
authorization is a bearer cheque for the exact amount, payTo and time window
signed; if the network fails after it was sent, the payment may still settle
(recorded as failed and counted against the daily cap).

**Team rules are enforced by the guard:** per-agent and per-vendor limits,
the hourly limit, new-recipient approval and two-person approval live in the
guard, not on-chain. Each admin token is a full approver: protect them like
keys. Notifications only inform; they never approve.

**On-chain enforcement (vault mode):** set `FUSE_VAULT_ADDRESS` and the hard
limits are enforced by the `SpendVault` contract itself, so a compromised
guard process or a leaked operator key cannot exceed them, pause the vault
or pay unlisted recipients. In that mode the owner key (in the guard's env
for the demo, ideally a hardware wallet/multisig in production) is the
trusted root; the operator key alone is not.

## Roadmap

- [x] **x402 rail**: pay an HTTP 402 API call directly (EIP-3009 `transferWithAuthorization`), same policy, approvals and ledger
- [x] **On-chain enforced limits**: the `SpendVault` contract (per-payment cap, daily cap, lists, pause, owner approvals) used by the guard in vault mode, with owner approvals signed by the owner's wallet
- [x] **Owner approvals signed by the human's own wallet in the console**: the guard prepares `ownerPay` calldata, the wallet sends it, the guard verifies the transaction on-chain; no owner key in the guard
- [ ] x402 paid from a smart account / vault (ERC-1271 / ERC-4337 session keys), so x402 works in vault mode too
- [x] Several named agents and people, each with its own token; per-agent and per-vendor limits; hourly limit
- [x] Human approval for new recipients; two-person approval above a line
- [x] Notifications to Slack / Teams / any webhook; receipts, CSV export (generic, Xero, QuickBooks layouts) and a monthly report
- [ ] Approve / Deny buttons inside Slack or Teams (needs a Slack/Teams app and a public address), company login (SSO)
- [ ] Card payments (Stripe Issuing virtual cards) under the same policy: see [docs/ROADMAP.md](docs/ROADMAP.md)
- [ ] x402 v1 servers, `upto` scheme, Permit2 options (today: v2 exact EIP-3009 only)
- [ ] Ledger anchoring (latest hash posted on-chain or notarised) and export to SIEM
- [ ] Hosted version with a team console (paid plan)

## Stack

Node.js + TypeScript, no web framework (Node's `http`), viem for the live
wallet, EIP-712 signatures and the on-chain vault calls,
`@modelcontextprotocol/sdk` for MCP, Zod for tool schemas, Vitest; the
`SpendVault` contract in Solidity 0.8.24 with Foundry (Forge) tests. State
= one hash-chained JSONL ledger, plus one JSON file per stored x402 answer;
no database. On-chain: the funds live in the vault contract, not in a
database or a hot wallet.

## Licence

MIT — see [LICENSE](LICENSE).
