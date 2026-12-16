import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.ts";
import { createGuardServer } from "../src/http.ts";
import { type Payer, SimulationPayer } from "../src/payer.ts";
import { parsePolicy } from "../src/policy.ts";

const ME = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const AGENT = "agent-token-1234567890";
const ADMIN = "admin-token-1234567890";

interface Running {
  base: string;
  close: () => Promise<void>;
  call: (
    path: string,
    options?: { method?: string; token?: string; body?: unknown; raw?: string; contentType?: string },
  ) => Promise<{ status: number; body: any; text: string }>;
}

const running: Running[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.close();
});

async function start(over: Partial<Config> = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-http-"));
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    dataDir: dir,
    ledgerFile: join(dir, "ledger.jsonl"),
    policy: parsePolicy({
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
    payer: new SimulationPayer(),
    agentToken: AGENT,
    adminToken: ADMIN,
    live: false,
    devTokens: false,
    vaultAddress: null,
    allowPrivateNetwork: true,
    ...over,
  };
  const { server } = createGuardServer(config);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const handle: Running = {
    base,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
    call: async (path, options = {}) => {
      const headers: Record<string, string> = {};
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      let body: string | undefined;
      if (options.raw !== undefined) {
        body = options.raw;
        headers["Content-Type"] = options.contentType ?? "application/json";
      } else if (options.body !== undefined) {
        body = JSON.stringify(options.body);
        headers["Content-Type"] = options.contentType ?? "application/json";
      }
      const res = await fetch(base + path, {
        method: options.method ?? "GET",
        headers,
        body,
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      return { status: res.status, body: parsed, text };
    },
  };
  running.push(handle);
  return handle;
}

describe("console and health", () => {
  it("serves the console page and the health check without a token", async () => {
    const app = await start();
    const page = await app.call("/");
    expect(page.status).toBe(200);
    expect(page.text).toContain("SpendFuse");
    expect(page.text).toContain("Agent spending firewall");
    const health = await app.call("/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, mode: "simulation" });
  });

  it("answers 404 for an unknown route", async () => {
    const app = await start();
    const res = await app.call("/api/nope", { token: ADMIN });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("not_found");
  });
});

describe("tokens and roles", () => {
  it("refuses missing or wrong tokens", async () => {
    const app = await start();
    expect((await app.call("/api/status")).status).toBe(401);
    expect((await app.call("/api/status", { token: "wrong-token" })).status).toBe(401);
    expect(
      (
        await app.call("/api/payments", {
          method: "POST",
          token: "wrong",
          body: { to: ME, amount: "1" },
        })
      ).status,
    ).toBe(401);
  });

  it("an agent token can pay and read, but not approve, freeze or read the ledger", async () => {
    const app = await start();
    expect((await app.call("/api/status", { token: AGENT })).status).toBe(200);
    const pay = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "1", reason: "API call" },
    });
    expect(pay.status).toBe(200);
    expect(pay.body.status).toBe("settled");

    const pending = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "3" },
    });
    expect(pending.body.status).toBe("pending");

    expect(
      (
        await app.call(`/api/admin/approvals/${pending.body.id}`, {
          method: "POST",
          token: AGENT,
          body: { decision: "approve" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.call("/api/admin/kill", {
          method: "POST",
          token: AGENT,
          body: { on: true },
        })
      ).status,
    ).toBe(403);
    expect((await app.call("/api/admin/ledger", { token: AGENT })).status).toBe(403);
  });
});

describe("payment flow over HTTP", () => {
  it("auto-pays below the line, holds above it, and pays once the admin approves", async () => {
    const app = await start();
    const small = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "1.5", reason: "search API", id: "search-1" },
    });
    expect(small.status).toBe(200);
    expect(small.body).toMatchObject({
      id: "search-1",
      status: "settled",
      amount: "1.5",
      agent: "agent",
      simulated: true,
    });

    // Same id again: same answer, no second payment.
    const replay = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "1.5", reason: "search API", id: "search-1" },
    });
    expect(replay.body).toEqual(small.body);

    const big = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "3", reason: "GPU rental" },
    });
    expect(big.body.status).toBe("pending");
    const id = big.body.id;

    const waiting = await app.call(`/api/payments/${id}`, { token: AGENT });
    expect(waiting.body.status).toBe("pending");

    let status = await app.call("/api/status", { token: ADMIN });
    expect(status.body.spentToday).toBe("1.5");
    expect(status.body.pendingToday).toBe("3");
    expect(status.body.pendingCount).toBe(1);
    expect(status.body.pending[0]).toEqual(big.body);

    const approved = await app.call(`/api/admin/approvals/${id}`, {
      method: "POST",
      token: ADMIN,
      body: { decision: "approve" },
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("settled");

    status = await app.call("/api/status", { token: ADMIN });
    expect(status.body.spentToday).toBe("4.5");
    expect(status.body.pendingCount).toBe(0);
    expect(status.body.remainingToday).toBe("15.5");
  });

  it("denies over the caps with the rule in plain words", async () => {
    const app = await start();
    const overTx = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "10" },
    });
    expect(overTx.body).toMatchObject({
      status: "denied",
      denyReason: "over_per_transaction_cap",
    });
    expect(overTx.body.denyMessage).toContain("per-transaction limit of 5 USDC");
  });

  it("the kill switch freezes payments and approvals until turned off", async () => {
    const app = await start();
    const pending = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "3" },
    });
    const frozen = await app.call("/api/admin/kill", {
      method: "POST",
      token: ADMIN,
      body: { on: true },
    });
    expect(frozen.status).toBe(200);
    expect(frozen.body.frozen).toBe(true);

    const denied = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "0.5" },
    });
    expect(denied.body).toMatchObject({ status: "denied", denyReason: "kill_switch" });

    const blocked = await app.call(`/api/admin/approvals/${pending.body.id}`, {
      method: "POST",
      token: ADMIN,
      body: { decision: "approve" },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe("frozen");

    await app.call("/api/admin/kill", {
      method: "POST",
      token: ADMIN,
      body: { on: false },
    });
    const paid = await app.call(`/api/admin/approvals/${pending.body.id}`, {
      method: "POST",
      token: ADMIN,
      body: { decision: "approve" },
    });
    expect(paid.body.status).toBe("settled");
  });

  it("the admin can act as an agent from the console's test form", async () => {
    const app = await start();
    const res = await app.call("/api/payments", {
      method: "POST",
      token: ADMIN,
      body: { to: ME, amount: "1", reason: "console test" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "settled", agent: "console" });
  });

  it("accepts a wallet-signed approval when the payer verifies the transaction", async () => {
    const GOOD_TX = `0x${"ab".repeat(32)}`;
    const seen: string[] = [];
    const vaultPayer: Payer = {
      mode: "live",
      rail: "vault",
      network: "Base Sepolia",
      vaultAddress: "0x9999999999999999999999999999999999999999",
      ownerConfigured: false,
      pay: async () => ({ txHash: `0x${"cd".repeat(32)}`, simulated: false }),
      signX402: async () => {
        throw new Error("x402 is not available in vault mode");
      },
      verifyApprovedTx: async (_instruction, txHash) => {
        seen.push(txHash);
        return txHash === GOOD_TX
          ? { ok: true }
          : { ok: false, reason: "That transaction does not contain the owner's payment for this request." };
      },
    };
    const app = await start({ payer: vaultPayer, live: true });

    const pending = await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "3", reason: "needs the owner's wallet" },
    });
    expect(pending.body.status).toBe("pending");
    expect(pending.body.ownerPayData).toMatch(/^0x[0-9a-f]+$/);
    const status = await app.call("/api/status", { token: AGENT });
    expect(status.body.vaultOwnerKey).toBe(false);
    expect(status.body.vaultAddress).toBe("0x9999999999999999999999999999999999999999");

    const bad = await app.call(`/api/admin/approvals/${pending.body.id}`, {
      method: "POST",
      token: ADMIN,
      body: { decision: "approve", txHash: `0x${"ef".repeat(32)}` },
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error).toBe("tx_not_verified");
    expect((await app.call(`/api/payments/${pending.body.id}`, { token: AGENT })).body.status).toBe("pending");

    const good = await app.call(`/api/admin/approvals/${pending.body.id}`, {
      method: "POST",
      token: ADMIN,
      body: { decision: "approve", txHash: GOOD_TX },
    });
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ status: "settled", txHash: GOOD_TX, simulated: false });
    expect(seen).toEqual([`0x${"ef".repeat(32)}`, GOOD_TX]);
    expect((await app.call("/api/status", { token: ADMIN })).body.spentToday).toBe("3");
  });

  it("the ledger endpoint returns the verifiable chain", async () => {
    const app = await start();
    await app.call("/api/payments", {
      method: "POST",
      token: AGENT,
      body: { to: ME, amount: "1" },
    });
    const ledger = await app.call("/api/admin/ledger", { token: ADMIN });
    expect(ledger.status).toBe(200);
    expect(ledger.body.verify).toEqual({ ok: true, entries: 2 });
    expect(ledger.body.entries[0].event).toMatchObject({
      type: "payment_requested",
      amount: "1000000",
    });
  });
});

describe("bad requests", () => {
  it("explains invalid bodies, decisions and ids", async () => {
    const app = await start();
    const bad = async (
      path: string,
      options: Parameters<Running["call"]>[1],
      status: number,
      code: string,
    ) => {
      const res = await app.call(path, options);
      expect(res.status).toBe(status);
      expect(res.body.error).toBe(code);
    };

    await bad("/api/payments", { method: "POST", token: AGENT, raw: "{not json" }, 400, "invalid_request");
    await bad(
      "/api/payments",
      { method: "POST", token: AGENT, body: { to: "0x123", amount: "1" } },
      400,
      "invalid_request",
    );
    await bad(
      "/api/payments",
      { method: "POST", token: AGENT, body: { to: ME, amount: "0" } },
      400,
      "invalid_request",
    );
    await bad("/api/payments/missing", { token: AGENT }, 404, "not_found");
    await bad(
      "/api/admin/approvals/missing",
      { method: "POST", token: ADMIN, body: { decision: "approve" } },
      404,
      "not_found",
    );
    await bad(
      "/api/admin/approvals/missing",
      { method: "POST", token: ADMIN, body: { decision: "maybe" } },
      400,
      "invalid_request",
    );
    await bad(
      "/api/admin/kill",
      { method: "POST", token: ADMIN, body: { on: "yes" } },
      400,
      "invalid_request",
    );
    await bad(
      "/api/payments",
      {
        method: "POST",
        token: AGENT,
        raw: JSON.stringify({ to: ME, amount: "1" }),
        contentType: "text/plain",
      },
      400,
      "invalid_request",
    );
  });
});
