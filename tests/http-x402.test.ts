import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.ts";
import { createGuardServer } from "../src/http.ts";
import { SimulationPayer } from "../src/payer.ts";
import { parsePolicy } from "../src/policy.ts";
import { startMockX402, type MockConfig, type MockX402 } from "./helpers/mock-x402.ts";

const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NETWORK = "eip155:84532";
const AGENT = "agent-token-1234567890";
const ADMIN = "admin-token-1234567890";

interface Running {
  base: string;
  mock: MockX402;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(mockOver: Partial<MockConfig> = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-http-x402-"));
  const mock = await startMockX402({
    price: "500000",
    payTo: PAYTO,
    asset: ASSET,
    network: NETWORK,
    ...mockOver,
  });
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    dataDir: dir,
    ledgerFile: join(dir, "ledger.jsonl"),
    policy: parsePolicy({
      asset: {
        symbol: "USDC",
        address: ASSET,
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
    payer: new SimulationPayer(),
    agentToken: AGENT,
    adminToken: ADMIN,
    live: false,
    devTokens: false,
    vaultAddress: null,
    allowPrivateNetwork: true,
  };
  const { server } = createGuardServer(config);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    await mock.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}`, mock };
}

async function call(
  base: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(base + path, {
    method: options.method ?? "GET",
    headers,
    body,
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as any) : null,
  };
}

describe("x402 over HTTP", () => {
  it("requires a token and validates the URL", async () => {
    const { base } = await start();
    expect(
      (await call(base, "/api/x402/fetch", { method: "POST", body: { url: "https://example.com" } })).status,
    ).toBe(401);
    const badUrl = await call(base, "/api/x402/fetch", {
      method: "POST",
      token: AGENT,
      body: { url: "http://example.com/not-https" },
    });
    expect(badUrl.status).toBe(400);
    expect(badUrl.body.error).toBe("invalid_request");
  });

  it("returns a free resource untouched", async () => {
    const { base, mock } = await start({ free: true });
    const res = await call(base, "/api/x402/fetch", {
      method: "POST",
      token: AGENT,
      body: { url: mock.url },
    });
    expect(res.status).toBe(200);
    expect(res.body.payment).toBeNull();
    expect(res.body.http.body).toContain("free data");
    expect(mock.paidAttempts).toHaveLength(0);
  });

  it("auto-pays a small x402 call and serves the stored answer from /api/x402/result", async () => {
    const { base, mock } = await start();
    const res = await call(base, "/api/x402/fetch", {
      method: "POST",
      token: AGENT,
      body: { url: mock.url, reason: "Market data" },
    });
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({
      status: "settled",
      rail: "x402",
      amount: "0.5",
      url: mock.url,
      reason: "Market data",
      simulated: true,
      txHash: `0x${"ab".repeat(32)}`,
    });
    expect(res.body.http.body).toContain("premium market data");

    const id = res.body.payment.id as string;
    const result = await call(base, `/api/x402/result/${id}`, { token: AGENT });
    expect(result.status).toBe(200);
    expect(result.body.payment.status).toBe("settled");
    expect(result.body.http.body).toContain("premium market data");

    const status = await call(base, "/api/status", { token: AGENT });
    expect(status.body.spentToday).toBe("0.5");
    expect(status.body.recent[0]).toMatchObject({ id, rail: "x402", url: mock.url });
  });

  it("holds a large x402 call as pending, completes it when the admin approves, then serves the answer", async () => {
    const { base, mock } = await start({ price: "3000000" });
    const res = await call(base, "/api/x402/fetch", {
      method: "POST",
      token: AGENT,
      body: { url: mock.url },
    });
    expect(res.status).toBe(200);
    expect(res.body.payment.status).toBe("pending");
    expect(res.body.payment.reason).toBe("x402: Premium market data");
    expect(res.body.http).toBeNull();
    const id = res.body.payment.id as string;
    expect(mock.paidAttempts).toHaveLength(0);

    const waiting = await call(base, `/api/x402/result/${id}`, { token: AGENT });
    expect(waiting.body.payment.status).toBe("pending");
    expect(waiting.body.http).toBeNull();

    // The agent token cannot approve it.
    const forbidden = await call(base, `/api/admin/approvals/${id}`, {
      method: "POST",
      token: AGENT,
      body: { decision: "approve" },
    });
    expect(forbidden.status).toBe(403);

    const approved = await call(base, `/api/admin/approvals/${id}`, {
      method: "POST",
      token: ADMIN,
      body: { decision: "approve" },
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("settled");

    const result = await call(base, `/api/x402/result/${id}`, { token: AGENT });
    expect(result.body.payment.status).toBe("settled");
    expect(result.body.http.body).toContain("premium market data");

    const status = await call(base, "/api/status", { token: ADMIN });
    expect(status.body.spentToday).toBe("3");
    expect(status.body.pendingCount).toBe(0);
  });

  it("answers 404 for an unknown x402 result and 422 for a challenge this guard cannot pay", async () => {
    const { base } = await start();
    const missing = await call(base, "/api/x402/result/pay_missing", { token: AGENT });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("not_found");

    const unsupported = await start({ asset: MAINNET_USDC });
    const res = await call(unsupported.base, "/api/x402/fetch", {
      method: "POST",
      token: AGENT,
      body: { url: unsupported.mock.url },
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("unsupported_payment_required");
    expect(res.body.message).toContain("0x833589");
  });

  it("refuses a POST body on a GET and other malformed inputs without paying", async () => {
    const { base, mock } = await start();
    const res = await call(base, "/api/x402/fetch", {
      method: "POST",
      token: AGENT,
      body: { url: mock.url, method: "GET", body: "{}" },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_request");
    expect(mock.paidAttempts).toHaveLength(0);
  });
});
