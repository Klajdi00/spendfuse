import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEV_ADMIN_TOKEN, DEV_AGENT_TOKEN, loadConfig } from "../src/config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): { dir: string; policyPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-config-"));
  dirs.push(dir);
  const policyPath = join(dir, "policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      asset: {
        symbol: "USDC",
        address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        decimals: 6,
        chainId: 84532,
        network: "base-sepolia",
        explorerTx: "https://sepolia.basescan.org/tx/",
      },
      perTransactionMax: "5",
      dailyMax: "20",
      approvalAbove: "2",
      allowRecipients: [],
      denyRecipients: [],
      approvalExpirySeconds: 300,
    }),
    "utf8",
  );
  return { dir, policyPath };
}

const KEY = "0x" + "a".repeat(64);

describe("loadConfig", () => {
  it("defaults to simulation with the built-in development tokens", () => {
    const { dir, policyPath } = fixture();
    const config = loadConfig({ FUSE_POLICY: policyPath, FUSE_DATA_DIR: dir });
    expect(config.live).toBe(false);
    expect(config.devTokens).toBe(true);
    expect(config.payer.mode).toBe("simulation");
    expect(config.agentToken).toBe(DEV_AGENT_TOKEN);
    expect(config.adminToken).toBe(DEV_ADMIN_TOKEN);
    expect(config.ledgerFile).toBe(join(dir, "ledger.jsonl"));
    expect(config.port).toBe(3300);
    expect(config.host).toBe("127.0.0.1");
  });

  it("uses tokens from the environment when both are given", () => {
    const { dir, policyPath } = fixture();
    const config = loadConfig({
      FUSE_POLICY: policyPath,
      FUSE_DATA_DIR: dir,
      FUSE_AGENT_TOKEN: "agent-token-1234567890",
      FUSE_ADMIN_TOKEN: "admin-token-1234567890",
      FUSE_PORT: "3400",
      FUSE_HOST: "0.0.0.0",
    });
    expect(config.devTokens).toBe(false);
    expect(config.agentToken).toBe("agent-token-1234567890");
    expect(config.port).toBe(3400);
    expect(config.host).toBe("0.0.0.0");
  });

  it("goes live with a wallet key, and then demands real tokens", () => {
    const { dir, policyPath } = fixture();
    const base = { FUSE_POLICY: policyPath, FUSE_DATA_DIR: dir, FUSE_PRIVATE_KEY: KEY };
    expect(() => loadConfig(base)).toThrow(/Live mode needs FUSE_AGENT_TOKEN and FUSE_ADMIN_TOKEN/);
    expect(() =>
      loadConfig({ ...base, FUSE_AGENT_TOKEN: "short", FUSE_ADMIN_TOKEN: "also-short" }),
    ).toThrow(/at least 16 characters/);
    const config = loadConfig({
      ...base,
      FUSE_AGENT_TOKEN: "agent-token-1234567890",
      FUSE_ADMIN_TOKEN: "admin-token-1234567890",
    });
    expect(config.live).toBe(true);
    expect(config.payer.mode).toBe("live");
    expect(config.payer.network).toBe("Base Sepolia");
    expect(config.devTokens).toBe(false);
  });

  it("refuses a missing policy, a bad key, equal tokens and a bad port", () => {
    const { dir, policyPath } = fixture();
    expect(() =>
      loadConfig({ FUSE_POLICY: join(dir, "nope.json"), FUSE_DATA_DIR: dir }),
    ).toThrow(/No policy file/);
    expect(() =>
      loadConfig({ FUSE_POLICY: policyPath, FUSE_DATA_DIR: dir, FUSE_PRIVATE_KEY: "not-a-key" }),
    ).toThrow(/32-byte hex private key/);
    expect(() =>
      loadConfig({
        FUSE_POLICY: policyPath,
        FUSE_DATA_DIR: dir,
        FUSE_AGENT_TOKEN: "same-token-1234567890",
        FUSE_ADMIN_TOKEN: "same-token-1234567890",
      }),
    ).toThrow(/must be different/);
    expect(() =>
      loadConfig({ FUSE_POLICY: policyPath, FUSE_DATA_DIR: dir, FUSE_PORT: "abc" }),
    ).toThrow(/FUSE_PORT/);
  });
});
