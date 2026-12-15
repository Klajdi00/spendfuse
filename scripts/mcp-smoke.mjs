// Smoke test of the MCP server: starts src/mcp.ts over stdio as a real MCP
// client would (Claude Code, Codex…), lists its tools, calls guard_status,
// pays a wallet address, checks the id is idempotent, sees a cap denied, and
// buys from a tiny local x402 resource server through fetch_paid_url.
// Run with the guard already running:
//   node scripts/mcp-smoke.mjs
// Uses FUSE_URL (default http://127.0.0.1:3300) and FUSE_AGENT_TOKEN.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// A tiny local x402 (v2) resource: 0.50 USDC per call, accepts any
// PAYMENT-SIGNATURE (simulation mode signs fake ones) and answers with a
// PAYMENT-RESPONSE settlement. It only exists for this smoke test.
const PAY_TO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
let mockUrl = "";
const mock = createServer((req, res) => {
  const signature = req.headers["payment-signature"];
  if (typeof signature !== "string") {
    const challenge = {
      x402Version: 2,
      resource: { url: mockUrl, description: "MCP smoke test resource", mimeType: "application/json" },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:84532",
          amount: "500000",
          asset: ASSET,
          payTo: PAY_TO,
          maxTimeoutSeconds: 60,
          extra: { name: "USDC", version: "2" },
        },
      ],
    };
    res.writeHead(402, {
      "Content-Type": "application/json",
      "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge), "utf8").toString("base64"),
    });
    res.end("{}");
    return;
  }
  const settlement = Buffer.from(
    JSON.stringify({ success: true, transaction: `0x${"cd".repeat(32)}`, network: "eip155:84532" }),
    "utf8",
  ).toString("base64");
  res.writeHead(200, { "Content-Type": "application/json", "PAYMENT-RESPONSE": settlement });
  res.end(JSON.stringify({ data: "paid data from the mock x402 resource" }));
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
mockUrl = `http://127.0.0.1:${mock.address().port}/data`;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "mcp.ts")],
  cwd: root,
  env: {
    ...process.env,
    FUSE_URL: process.env.FUSE_URL ?? "http://127.0.0.1:3300",
    FUSE_AGENT_TOKEN: process.env.FUSE_AGENT_TOKEN ?? "dev-agent-token",
  },
  stderr: "pipe",
});

const client = new Client({ name: "spendfuse-smoke", version: "0.1.0" });
await client.connect(transport);
// Fresh ids per run: an id already in the ledger is answered from it (and a
// different URL for the same id is refused), so a new run needs new ids.
const runId = Date.now().toString(36);

const tools = await client.listTools();
console.log("tools:", tools.tools.map((t) => t.name).join(", "));

const statusResult = await client.callTool({ name: "guard_status", arguments: {} });
const status = JSON.parse(statusResult.content[0].text);
console.log("guard_status:", {
  mode: status.mode,
  frozen: status.frozen,
  spentToday: status.spentToday,
  dailyMax: status.limits.dailyMax,
  pendingCount: status.pendingCount,
});

const payResult = await client.callTool({
  name: "pay",
  arguments: {
    to: PAY_TO,
    amount: "0.50",
    reason: "MCP smoke test",
    request_id: `mcp-smoke-${runId}`,
  },
});
const paid = JSON.parse(payResult.content[0].text);
console.log("pay 0.50:", {
  id: paid.id,
  status: paid.status,
  txHash: paid.txHash?.slice(0, 18) + "…",
  simulated: paid.simulated,
});

const again = await client.callTool({
  name: "pay",
  arguments: {
    to: PAY_TO,
    amount: "0.50",
    reason: "MCP smoke test",
    request_id: `mcp-smoke-${runId}`,
  },
});
const replay = JSON.parse(again.content[0].text);
console.log(
  "same request_id again:",
  replay.id,
  replay.status,
  replay.txHash === paid.txHash ? "(same tx, not paid twice)" : "(DIFFERENT TX!)",
);

const bigResult = await client.callTool({
  name: "pay",
  arguments: { to: PAY_TO, amount: "9", reason: "too big" },
});
const big = JSON.parse(bigResult.content[0].text);
console.log("pay 9:", { status: big.status, reason: big.denyReason, message: big.denyMessage });

// x402: fetch a URL that asks for 0.50 USDC; the guard pays it automatically.
const x402Result = await client.callTool({
  name: "fetch_paid_url",
  arguments: { url: mockUrl, reason: "MCP x402 smoke test", request_id: `mcp-x402-${runId}` },
});
const x402 = JSON.parse(x402Result.content[0].text);
console.log("fetch_paid_url:", {
  status: x402.payment?.status,
  rail: x402.payment?.rail,
  amount: x402.payment?.amount,
  httpStatus: x402.http?.status,
  body: x402.http?.body?.slice(0, 80),
  txHash: x402.payment?.txHash?.slice(0, 18) + "…",
});

const collectedResult = await client.callTool({
  name: "x402_result",
  arguments: { id: x402.payment.id },
});
const collected = JSON.parse(collectedResult.content[0].text);
console.log("x402_result:", {
  status: collected.payment.status,
  httpStatus: collected.http?.status,
  body: collected.http?.body?.slice(0, 80),
});

await client.close();
await new Promise((resolve) => mock.close(resolve));
