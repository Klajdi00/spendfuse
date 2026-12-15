// Smoke test of the MCP server: starts src/mcp.ts over stdio as a real MCP
// client would (Claude Code, Codex…), lists its tools, calls guard_status
// and asks for one small payment. Run with the guard already running:
//   node scripts/mcp-smoke.mjs
// Uses FUSE_URL (default http://127.0.0.1:3300) and FUSE_AGENT_TOKEN.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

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
    to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    amount: "0.50",
    reason: "MCP smoke test",
    request_id: "mcp-smoke-1",
  },
});
const paid = JSON.parse(payResult.content[0].text);
console.log("pay 0.50:", { id: paid.id, status: paid.status, txHash: paid.txHash?.slice(0, 18) + "…", simulated: paid.simulated });

const again = await client.callTool({
  name: "pay",
  arguments: {
    to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    amount: "0.50",
    reason: "MCP smoke test",
    request_id: "mcp-smoke-1",
  },
});
const replay = JSON.parse(again.content[0].text);
console.log("same request_id again:", replay.id, replay.status, replay.txHash === paid.txHash ? "(same tx, not paid twice)" : "(DIFFERENT TX!)");

const bigResult = await client.callTool({
  name: "pay",
  arguments: {
    to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    amount: "9",
    reason: "too big",
  },
});
const big = JSON.parse(bigResult.content[0].text);
console.log("pay 9:", { status: big.status, reason: big.denyReason, message: big.denyMessage });

await client.close();
