# SpendFuse

**The seatbelt for AI agents with wallets.**

AI agents are starting to pay for things on their own (API calls with x402,
compute, data, subscriptions). Give an agent a wallet and a prompt, and one
bad instruction, prompt injection or SDK bug can empty it. A prompt can't
enforce a budget. **Code can.**

SpendFuse sits between any AI agent and the money:

- **Hard caps** — a fixed maximum per payment and per UTC day. Never
  overridable, not even by a human approval.
- **Allowlist / deny list** — who the agent may pay at all.
- **Human approval** — payments above a line wait for a person to click
  **Approve and pay** (or Deny) in the console; they expire on their own.
- **Kill switch** — one button freezes every payment instantly, including
  pending approvals.
- **Audit log** — every request, decision and outcome in an append-only
  hash-chained ledger; edit any line and verification says exactly where.
- **MCP server** — agents call `pay`, `payment_status`, `guard_status` as
  Model Context Protocol tools (Claude Code, Codex, any MCP client).
- **The agent never holds the key.** It only has an API token that can ask;
  the guard holds the wallet and enforces the policy before signing anything.

> **Status: early MVP.** Runs in **simulation mode** by default (no key, no
> real money moves). Live transfers work on Base and Base Sepolia with an
> ERC-20 (USDC) via the guard's own key. See [Roadmap](#roadmap).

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
npm test          # 49 tests: money, policy, ledger, engine, HTTP API, config
npm run typecheck
node scripts/mcp-smoke.mjs   # with the guard running: an MCP client end to end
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

# 4. Over a cap or above the daily limit: denied with the rule that said no
curl -s -X POST http://127.0.0.1:3300/api/payments \
  -H "Authorization: Bearer dev-agent-token" -H "Content-Type: application/json" \
  -d '{"to":"0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed","amount":"9"}'

# 5. Freeze everything / unfreeze
curl -s -X POST http://127.0.0.1:3300/api/admin/kill \
  -H "Authorization: Bearer dev-admin-token" -H "Content-Type: application/json" -d '{"on":true}'
```

## Connect an agent over MCP

The MCP server (`src/mcp.ts`) is a thin stdio bridge to the running guard.

**Claude Code** (`.mcp.json` in the project or `claude mcp add`):

```json
{
  "mcpServers": {
    "spendfuse": {
      "command": "npx",
      "args": ["tsx", "C:/Users/klajd/projets/spendfuse/src/mcp.ts"],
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
args = ["tsx", "C:/Users/klajd/projets/spendfuse/src/mcp.ts"]
env = { FUSE_URL = "http://127.0.0.1:3300", FUSE_AGENT_TOKEN = "dev-agent-token" }
```

Tools exposed to the agent:

| Tool | What it does |
| --- | --- |
| `pay(to, amount, reason?, request_id?)` | Ask the guard to pay `amount` USDC as text (`"1.50"`). Answer: `settled`, `pending` (waiting for a person), `denied` (with the rule and a plain message) or `failed`. |
| `payment_status(id)` | Check a payment later (e.g. after a human approved it). |
| `guard_status()` | Freeze state, today's budget, limits, pending count. |

`request_id` makes retries safe: the same id with the same details returns
the same request and **never pays twice**. Reusing an id for a different
payment is refused (409).

## How the guard decides

For every request, in this order:

1. **Kill switch on** → denied (`kill_switch`).
2. **Recipient on the deny list** → denied (`recipient_denied`).
3. **Allowlist non-empty and recipient not on it** → denied (`recipient_not_allowed`).
4. **Amount > `perTransactionMax`** → denied (`over_per_transaction_cap`).
5. **Settled today + waiting today + amount > `dailyMax`** → denied (`over_daily_cap`).
   Pending approvals reserve their share of the day until approved, denied or expired.
6. **Amount > `approvalAbove`** → waits for a person (`pending`).
7. Otherwise → paid (`settled`).

Hard caps (1–5) are never overridable. A human approval only resolves
step 6. A request without an `id` gets a generated one (`pay_…`).
"Today" is the UTC day of the request.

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
  "approvalExpirySeconds": 300
}
```

- Amounts are text with at most `decimals` decimal places, handled as exact
  integer base units (no floating point).
- `allowRecipients: []` means anyone not denied may be paid; once non-empty,
  only those addresses may be paid. `denyRecipients` always wins.
- `approvalAbove: null` disables human approval (not recommended).
- The example uses Base Sepolia USDC (testnet). For Base mainnet USDC use
  `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, chainId `8453`, network
  `base`, explorer `https://basescan.org/tx/`.

## Simulation vs live

- **Simulation (default):** no `FUSE_PRIVATE_KEY` set → payments are
  simulated, with deterministic fake transaction hashes. Nothing real moves.
  The console shows a SIMULATION badge and strip.
- **Live:** set `FUSE_PRIVATE_KEY` (the guard's own wallet, 0x + 64 hex) and
  real tokens `FUSE_AGENT_TOKEN` and `FUSE_ADMIN_TOKEN` (≥ 16 characters,
  different, both required). The guard sends `transfer(recipient, amount)` on
  the policy's chain with its own key and waits for confirmation. A revert or
  RPC error is recorded as `failed` and does **not** count as spent.
  Optional `FUSE_RPC_URL` picks a private RPC.

**Never put a key with more money than you are willing to lose in the guard
wallet.** It is a hot wallet with hard limits, not a vault. Keep only a small
float in it.

## Env variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `FUSE_POLICY` | `policy.json` | Policy file path |
| `FUSE_DATA_DIR` | `data` | Where `ledger.jsonl` is kept |
| `FUSE_PORT` | `3300` | HTTP port |
| `FUSE_HOST` | `127.0.0.1` | Bind address |
| `FUSE_PRIVATE_KEY` | unset | Wallet key; set = live mode |
| `FUSE_RPC_URL` | chain default | Optional RPC in live mode |
| `FUSE_AGENT_TOKEN` | dev default in simulation | Token the agent gets |
| `FUSE_ADMIN_TOKEN` | dev default in simulation | Token for the console / approvals |
| `FUSE_URL` (MCP) | `http://127.0.0.1:3300` | Guard address for `src/mcp.ts` |

## HTTP API

All bodies are JSON. Send `Authorization: Bearer <token>`. Agent endpoints
accept the agent token or the admin token; admin endpoints accept the admin
token only.

| Method & path | Who | Does |
| --- | --- | --- |
| `GET /` | anyone | The console page (needs the admin token to show data) |
| `GET /api/health` | anyone | `{ ok, mode }` |
| `GET /api/status` | agent/admin | Freeze state, limits, spent/pending/remaining today, pending and recent requests |
| `POST /api/payments` | agent/admin | `{ id?, to, amount, reason? }` → a request view |
| `GET /api/payments/:id` | agent/admin | One request |
| `POST /api/admin/approvals/:id` | admin | `{ decision: "approve" \| "deny" }` |
| `POST /api/admin/kill` | admin | `{ on: true \| false }` |
| `GET /api/admin/ledger` | admin | `{ verify, entries }`: the full hash-chained log |

Errors are `{ error, message }`: `400` invalid request, `401` missing/wrong
token, `403` wrong role, `404` unknown id/route, `409` not pending / id
reused / frozen.

## Security model (what it protects against, and what it doesn't)

**Protects against:** an agent overspending, a prompt-injected agent draining
the wallet, a buggy agent SDK with no spending limit, paying an unknown
recipient, runaway loops (daily cap), a compromised agent process (it only
has an agent token, never the key), a late charge while you are asleep
(approval expiry). Tampering with the audit log is detectable by hash chain.

**Does not protect against:** someone who has the guard's private key or the
env file, someone with write access to the ledger file (they can delete
lines; the remaining chain still verifies, so keep backups/anchor the latest
hash), the admin token being stolen (it can freeze/unfreeze and approve),
a compromised guard host, or a hacked/upgraded token contract.

**On-chain enforcement is the next step:** today the caps are enforced by
the guard process before it signs. A smart-account (ERC-4337) version where
the limit is enforced by a contract the agent can't talk around is on the
roadmap.

## Roadmap

- [ ] **On-chain session keys / smart account module** so limits hold even if the guard is down
- [ ] **x402 rail**: pay an HTTP 402 API call directly (EIP-3009 `transferWithAuthorization` for USDC), same policy
- [ ] Telegram approval buttons (Approve / Deny on the phone)
- [ ] Per-agent budgets and several agents, each with its own token and limits
- [ ] Human approval for new recipients (not a hard deny)
- [ ] Ledger anchoring (latest hash posted on-chain or notarised) and export to SIEM
- [ ] Hosted version with a team console (paid plan)

## Stack

Node.js + TypeScript, no web framework (Node's `http`), viem for the live
wallet, `@modelcontextprotocol/sdk` for MCP, Zod for tool schemas, Vitest.
State = one hash-chained JSONL ledger; no database.

## Licence

MIT — see [LICENSE](LICENSE).
