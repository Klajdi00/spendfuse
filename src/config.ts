// Configuration from the environment and policy.json. No secret is ever
// logged; in simulation mode (no wallet key) two predictable development
// tokens are used so the console works out of the box. Live mode refuses
// to start without real tokens.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import type { Payer } from "./payer.ts";
import { SimulationPayer, VaultPayer, ViemPayer } from "./payer.ts";
import { isAgentName, parsePolicy, type Policy } from "./policy.ts";
import { Notifier, type NotifyFormat } from "./notify.ts";

/** A named token: who is calling comes from the token, never from a request body. */
export interface NamedToken {
  name: string;
  token: string;
}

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
  /** Set in vault mode: the SpendVault contract enforcing the limits on-chain. */
  vaultAddress: string | null;
  /**
   * x402 rail: may the guard fetch private and local network addresses?
   * On in simulation mode; off in live mode unless FUSE_X402_ALLOW_PRIVATE=1.
   */
  allowPrivateNetwork: boolean;
  /** Extra named agent tokens (FUSE_AGENT_TOKENS). The single agentToken acts as "agent". */
  agents?: NamedToken[];
  /** Extra named admin tokens (FUSE_ADMIN_TOKENS). The single adminToken acts as "admin". */
  admins?: NamedToken[];
  /** Sends notifications to a webhook (FUSE_NOTIFY_URL), or null. */
  notifier?: Notifier | null;
}

/** "name=token,name2=token2" → named tokens, checked. */
export function parseNamedTokens(raw: string | undefined, variable: string): NamedToken[] {
  const text = raw?.trim() ?? "";
  if (!text) return [];
  const out: NamedToken[] = [];
  for (const part of text.split(",")) {
    const eq = part.indexOf("=");
    const name = eq > 0 ? part.slice(0, eq).trim() : "";
    const token = eq > 0 ? part.slice(eq + 1).trim() : "";
    if (!isAgentName(name) || !token) {
      throw new Error(
        `${variable} must look like name=token,name2=token2 (names: 1 to 32 letters, digits, - or _; "console" is reserved).`,
      );
    }
    // Names differing only by case would look like two people: refuse them.
    if (out.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`${variable} names ${name} twice (names are compared without case).`);
    }
    out.push({ name, token });
  }
  return out;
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
  const vaultRaw = env.FUSE_VAULT_ADDRESS?.trim();
  const ownerKey = env.FUSE_VAULT_OWNER_KEY?.trim();
  const KEY_SHAPE = /^0x[0-9a-fA-F]{64}$/;
  let payer: Payer;
  let live = false;
  let vaultAddress: string | null = null;
  if (vaultRaw) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(vaultRaw)) {
      throw new Error(
        "FUSE_VAULT_ADDRESS must be the SpendVault contract address (0x and 40 hex characters).",
      );
    }
    if (!key) {
      throw new Error(
        "Vault mode needs FUSE_PRIVATE_KEY: the guard's operator key for SpendVault.pay.",
      );
    }
    if (!KEY_SHAPE.test(key)) {
      throw new Error(
        "FUSE_PRIVATE_KEY must be a 0x-prefixed 32-byte hex private key.",
      );
    }
    if (ownerKey && !KEY_SHAPE.test(ownerKey)) {
      throw new Error(
        "FUSE_VAULT_OWNER_KEY must be a 0x-prefixed 32-byte hex private key.",
      );
    }
    payer = new VaultPayer({
      operatorKey: key as Hex,
      ownerKey: ownerKey ? (ownerKey as Hex) : undefined,
      rpcUrl: env.FUSE_RPC_URL,
      chainId: policy.asset.chainId,
      vaultAddress: vaultRaw as `0x${string}`,
      symbol: policy.asset.symbol,
      decimals: policy.asset.decimals,
    });
    live = true;
    vaultAddress = vaultRaw;
  } else if (key) {
    if (ownerKey) {
      throw new Error(
        "FUSE_VAULT_OWNER_KEY is only used together with FUSE_VAULT_ADDRESS.",
      );
    }
    if (!KEY_SHAPE.test(key)) {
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
    if (ownerKey) {
      throw new Error(
        "FUSE_VAULT_OWNER_KEY is only used together with FUSE_VAULT_ADDRESS.",
      );
    }
    payer = new SimulationPayer();
  }

  let agentToken = env.FUSE_AGENT_TOKEN?.trim() || "";
  let adminToken = env.FUSE_ADMIN_TOKEN?.trim() || "";
  const agents = parseNamedTokens(env.FUSE_AGENT_TOKENS, "FUSE_AGENT_TOKENS");
  const admins = parseNamedTokens(env.FUSE_ADMIN_TOKENS, "FUSE_ADMIN_TOKENS");
  if (agents.some((a) => a.name.toLowerCase() === "agent") && agentToken) {
    throw new Error('FUSE_AGENT_TOKENS cannot name an agent "agent" while FUSE_AGENT_TOKEN is set: that name is taken by it.');
  }
  if (admins.some((a) => a.name.toLowerCase() === "admin") && adminToken) {
    throw new Error('FUSE_ADMIN_TOKENS cannot name a person "admin" while FUSE_ADMIN_TOKEN is set: that name is taken by it.');
  }
  if (live) {
    if ((!agentToken && agents.length === 0) || (!adminToken && admins.length === 0)) {
      throw new Error(
        "Live mode needs FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN (or FUSE_AGENT_TOKENS and FUSE_ADMIN_TOKENS) set to strong random values (at least 16 characters).",
      );
    }
    const all = [agentToken, adminToken, ...agents.map((a) => a.token), ...admins.map((a) => a.token)].filter(Boolean);
    if (all.some((t) => t.length < 16)) {
      throw new Error("Live mode tokens must be at least 16 characters long.");
    }
  }
  const everyToken = [agentToken, adminToken, ...agents.map((a) => a.token), ...admins.map((a) => a.token)].filter(Boolean);
  if (new Set(everyToken).size !== everyToken.length) {
    throw new Error("Every agent and admin token must be different from the others.");
  }
  if (agentToken && adminToken && agentToken === adminToken) {
    throw new Error("FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN must be different.");
  }
  const devTokens = (!agentToken && agents.length === 0) || (!adminToken && admins.length === 0);
  // Simulation without any token for a role: the built-in development token.
  if (!agentToken && agents.length === 0) agentToken = DEV_AGENT_TOKEN;
  if (!adminToken && admins.length === 0) adminToken = DEV_ADMIN_TOKEN;
  const adminNames = new Set([...(adminToken ? ["admin"] : []), ...admins.map((a) => a.name)]);
  if (policy.twoApproversAbove !== null && adminNames.size < 2) {
    throw new Error(
      "policy.twoApproversAbove needs at least two named people: set FUSE_ADMIN_TOKENS, e.g. alice=…,bob=….",
    );
  }
  if (agentToken && agentToken === adminToken) {
    throw new Error("FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN must be different.");
  }

  const portRaw = env.FUSE_PORT ?? "3300";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`FUSE_PORT must be a port number; got ${JSON.stringify(portRaw)}.`);
  }
  const host = env.FUSE_HOST ?? "127.0.0.1";
  const allowPrivateRaw = env.FUSE_X402_ALLOW_PRIVATE?.trim() ?? "";
  if (allowPrivateRaw !== "" && allowPrivateRaw !== "0" && allowPrivateRaw !== "1") {
    throw new Error("FUSE_X402_ALLOW_PRIVATE must be 1 (allow) or 0 (refuse).");
  }
  const allowPrivateNetwork =
    allowPrivateRaw === "1" || (allowPrivateRaw === "" && !live);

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
    vaultAddress,
    allowPrivateNetwork,
    agents,
    admins,
    notifier: loadNotifier(env, live),
  };
}

function loadNotifier(env: NodeJS.ProcessEnv, live: boolean): Notifier | null {
  const url = env.FUSE_NOTIFY_URL?.trim();
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("FUSE_NOTIFY_URL must be a full https:// webhook address.");
  }
  const localHttp =
    parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(localHttp && !live)) {
    throw new Error("FUSE_NOTIFY_URL must use https:// (http://localhost only in simulation mode).");
  }
  const formatRaw = (env.FUSE_NOTIFY_FORMAT?.trim() || "slack").toLowerCase();
  if (formatRaw !== "slack" && formatRaw !== "teams" && formatRaw !== "json") {
    throw new Error("FUSE_NOTIFY_FORMAT must be slack, teams or json.");
  }
  const consoleUrl = env.FUSE_PUBLIC_URL?.trim() || null;
  if (consoleUrl && !/^https?:\/\//.test(consoleUrl)) {
    throw new Error("FUSE_PUBLIC_URL must start with https:// (or http://).");
  }
  return new Notifier({ url, format: formatRaw as NotifyFormat, consoleUrl });
}
