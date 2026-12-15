// Configuration from the environment and policy.json. No secret is ever
// logged; in simulation mode (no wallet key) two predictable development
// tokens are used so the console works out of the box. Live mode refuses
// to start without real tokens.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import type { Payer } from "./payer.ts";
import { SimulationPayer, ViemPayer } from "./payer.ts";
import { parsePolicy, type Policy } from "./policy.ts";

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  ledgerFile: string;
  policy: Policy;
  payer: Payer;
  agentToken: string;
  adminToken: string;
  /** True when a wallet key is configured: real money can move. */
  live: boolean;
  /** True when the tokens are the built-in development defaults. */
  devTokens: boolean;
}

export const DEV_AGENT_TOKEN = "dev-agent-token";
export const DEV_ADMIN_TOKEN = "dev-admin-token";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const policyPath = resolve(env.FUSE_POLICY ?? "policy.json");
  if (!existsSync(policyPath)) {
    throw new Error(
      `No policy file at ${policyPath}. Copy policy.example.json to policy.json and adjust it.`,
    );
  }
  const policy = parsePolicy(JSON.parse(readFileSync(policyPath, "utf8")));
  const dataDir = resolve(env.FUSE_DATA_DIR ?? "data");
  const ledgerFile = resolve(dataDir, "ledger.jsonl");

  const key = env.FUSE_PRIVATE_KEY?.trim();
  let payer: Payer;
  let live = false;
  if (key) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error(
        "FUSE_PRIVATE_KEY must be a 0x-prefixed 32-byte hex private key.",
      );
    }
    payer = new ViemPayer({
      privateKey: key as Hex,
      rpcUrl: env.FUSE_RPC_URL,
      assetAddress: policy.asset.address,
      chainId: policy.asset.chainId,
    });
    live = true;
  } else {
    payer = new SimulationPayer();
  }

  let agentToken = env.FUSE_AGENT_TOKEN?.trim() || "";
  let adminToken = env.FUSE_ADMIN_TOKEN?.trim() || "";
  if (live) {
    if (!agentToken || !adminToken) {
      throw new Error(
        "Live mode needs FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN set to strong random values (at least 16 characters).",
      );
    }
    if (agentToken.length < 16 || adminToken.length < 16) {
      throw new Error("Live mode tokens must be at least 16 characters long.");
    }
  }
  if (agentToken && adminToken && agentToken === adminToken) {
    throw new Error("FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN must be different.");
  }
  const devTokens = !agentToken || !adminToken;
  if (!agentToken) agentToken = DEV_AGENT_TOKEN;
  if (!adminToken) adminToken = DEV_ADMIN_TOKEN;
  if (agentToken === adminToken) {
    throw new Error("FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN must be different.");
  }

  const portRaw = env.FUSE_PORT ?? "3300";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`FUSE_PORT must be a port number; got ${JSON.stringify(portRaw)}.`);
  }
  const host = env.FUSE_HOST ?? "127.0.0.1";

  return {
    port,
    host,
    dataDir,
    ledgerFile,
    policy,
    payer,
    agentToken,
    adminToken,
    live,
    devTokens,
  };
}
