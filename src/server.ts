// Entry point: npm start (or npm run dev). Reads the policy from
// ./policy.json (FUSE_POLICY) and the environment, then serves the API and
// the console. Prints no secret except the built-in development tokens of
// simulation mode, which move no money.

import type { AddressInfo } from "node:net";
import { DEV_ADMIN_TOKEN, DEV_AGENT_TOKEN, loadConfig } from "./config.ts";
import { createGuardServer } from "./http.ts";

const config = loadConfig();
const { server } = createGuardServer(config);

server.listen(config.port, config.host, () => {
  const address = server.address() as AddressInfo;
  const host = config.host === "0.0.0.0" ? "localhost" : config.host;
  const limits = config.policy.text;
  console.log(
    `SpendFuse guard — ${config.live ? `LIVE on ${config.payer.network}` : "SIMULATION (no real money moves)"}`,
  );
  console.log(`  console:  http://${host}:${address.port}/`);
  console.log(
    `  policy:   ${config.policy.asset.symbol} on ${config.policy.asset.network} · per payment ≤ ${limits.perTransactionMax} · per day ≤ ${limits.dailyMax} · approval above ${limits.approvalAbove ?? "never"}`,
  );
  console.log(`  ledger:   ${config.ledgerFile}`);
  if (config.vaultAddress) {
    console.log(
      `  vault:    ${config.vaultAddress} — on-chain limits enforced by the SpendVault contract`,
    );
    console.log(
      `  owner key for approvals: ${config.payer.mode === "live" && "ownerConfigured" in config.payer && config.payer.ownerConfigured ? "configured" : "NOT configured (approvals above the line will fail)"}`,
    );
  }
  if (config.devTokens) {
    console.log(
      `  dev tokens (simulation only): admin=${DEV_ADMIN_TOKEN} agent=${DEV_AGENT_TOKEN}`,
    );
    console.log(
      "  Set FUSE_ADMIN_TOKEN and FUSE_AGENT_TOKEN to replace them. Data is kept in ./data.",
    );
  } else {
    const named = (list: Array<{ name: string }> | undefined) =>
      list && list.length ? list.map((t) => t.name).join(", ") : "";
    console.log(
      `  agents:   ${[config.agentToken ? "agent" : "", named(config.agents)].filter(Boolean).join(", ")}`,
    );
    console.log(
      `  people:   ${[config.adminToken ? "admin" : "", named(config.admins)].filter(Boolean).join(", ")}`,
    );
  }
  if (config.notifier) console.log("  notify:   webhook configured (FUSE_NOTIFY_URL)");
});

function stop() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
