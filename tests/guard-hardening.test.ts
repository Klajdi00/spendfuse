// The x402 rail must not be a way into the guard's own network, allowHosts
// must hold across redirects, and the kill switch must never wait behind a
// payment that is waiting on the network.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { GuardEngine } from "../src/engine.ts";
import { readLedger, verifyLedger } from "../src/ledger.ts";
import { isBlockedAddress } from "../src/net-guard.ts";
import { SimulationPayer, type PaymentInstruction, type PaymentResult } from "../src/payer.ts";
import { parsePolicy } from "../src/policy.ts";
import { startMockX402, type MockConfig } from "./helpers/mock-x402.ts";
import { writeFileSync } from "node:fs";

const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const NETWORK = "eip155:84532";

const policyJson = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function engineFor(
  options: {
    policy?: Record<string, unknown>;
    allowPrivateNetwork?: boolean;
    payer?: SimulationPayer;
    now?: () => Date;
    ledgerFile?: string;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-hard-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return new GuardEngine({
    ledgerFile: options.ledgerFile ?? join(dir, "ledger.jsonl"),
    ...(options.now ? { now: options.now } : {}),
    policy: parsePolicy(policyJson(options.policy)),
    payer: options.payer ?? new SimulationPayer(),
    allowPrivateNetwork: options.allowPrivateNetwork ?? true,
  });
}

async function mock(over: Partial<MockConfig> = {}) {
  const m = await startMockX402({ price: "500000", payTo: PAYTO, asset: ASSET, network: NETWORK, ...over });
  cleanups.push(() => m.close());
  return m;
}

/** A tiny server whose answers the test writes; counts the requests it got. */
async function server(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  let hits = 0;
  const s = createServer((req, res) => {
    hits += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => s.close(() => resolve())));
  const port = (s.address() as AddressInfo).port;
  return {
    port,
    get hits() {
      return hits;
    },
  };
}

const fetchUrl = (engine: GuardEngine, url: string, extra: Record<string, unknown> = {}) =>
  engine.requestX402({ url, method: "GET", agent: "agent", ...extra });

describe("private network guard", () => {
  it("classifies addresses", () => {
    for (const blocked of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a00:1",
      "::7f00:1",
      "2002:7f00:1::1",
      "not-an-ip",
    ]) {
      expect(isBlockedAddress(blocked), blocked).toBe(true);
    }
    for (const open of ["8.8.8.8", "1.1.1.1", "104.16.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isBlockedAddress(open), open).toBe(false);
    }
  });

  it("in live mode (no private network) refuses local URLs without connecting", async () => {
    const target = await server((_req, res) => res.end("internal secret"));
    const engine = engineFor({ allowPrivateNetwork: false });
    // Plain http is refused outright, even for localhost.
    await expect(fetchUrl(engine, `http://127.0.0.1:${target.port}/`)).rejects.toMatchObject({
      code: "invalid_request",
    });
    // https to a private address literal, and to a name that resolves to one.
    for (const url of [
      `https://127.0.0.1:${target.port}/`,
      `https://[::1]:${target.port}/`,
      `https://169.254.169.254/latest/meta-data/`,
      `https://localhost:${target.port}/`,
    ]) {
      await expect(fetchUrl(engine, url), url).rejects.toMatchObject({
        code: "host_not_allowed",
        status: 403,
        message: expect.stringContaining("private or local network"),
      });
    }
    expect(target.hits).toBe(0);
  });

  it("live config refuses private addresses unless FUSE_X402_ALLOW_PRIVATE=1", () => {
    const dir = mkdtempSync(join(tmpdir(), "spendfuse-cfg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const policyPath = join(dir, "policy.json");
    writeFileSync(policyPath, JSON.stringify(policyJson()));
    const base = { FUSE_POLICY: policyPath, FUSE_DATA_DIR: dir };
    expect(loadConfig(base).allowPrivateNetwork).toBe(true); // simulation
    const live = {
      ...base,
      FUSE_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      FUSE_AGENT_TOKEN: "agent-token-0123456789",
      FUSE_ADMIN_TOKEN: "admin-token-0123456789",
    };
    expect(loadConfig(live).allowPrivateNetwork).toBe(false);
    expect(loadConfig({ ...live, FUSE_X402_ALLOW_PRIVATE: "1" }).allowPrivateNetwork).toBe(true);
    expect(loadConfig({ ...base, FUSE_X402_ALLOW_PRIVATE: "0" }).allowPrivateNetwork).toBe(false);
    expect(() => loadConfig({ ...base, FUSE_X402_ALLOW_PRIVATE: "yes" })).toThrow(
      /FUSE_X402_ALLOW_PRIVATE/,
    );
  });
});

describe("redirects", () => {
  it("does not follow a redirect to a host outside allowHosts", async () => {
    const elsewhere = await server((_req, res) => res.end("should never be read"));
    const start = await server((_req, res) => {
      res.writeHead(302, { Location: `http://localhost:${elsewhere.port}/` });
      res.end();
    });
    const engine = engineFor({ policy: { allowHosts: ["127.0.0.1"] } });
    await expect(fetchUrl(engine, `http://127.0.0.1:${start.port}/`)).rejects.toMatchObject({
      code: "host_not_allowed",
      message: expect.stringContaining("localhost"),
    });
    expect(start.hits).toBe(1);
    expect(elsewhere.hits).toBe(0);
  });

  it("follows an allowed redirect to a paid resource and pays it", async () => {
    const m = await mock();
    const start = await server((_req, res) => {
      res.writeHead(307, { Location: m.url });
      res.end();
    });
    const engine = engineFor({ policy: { allowHosts: ["127.0.0.1"] } });
    const result = await fetchUrl(engine, `http://127.0.0.1:${start.port}/start`);
    expect(result.payment?.status).toBe("settled");
    expect(m.paidAttempts).toHaveLength(1);
  });

  it("pays a POST that was redirected (303) to a GET resource with a GET", async () => {
    const m = await mock();
    const start = await server((_req, res) => {
      res.writeHead(303, { Location: m.url });
      res.end();
    });
    const engine = engineFor();
    const result = await fetchUrl(engine, `http://127.0.0.1:${start.port}/buy`, {
      method: "POST",
      body: { item: 1 },
    });
    expect(result.payment?.status).toBe("settled");
    expect(m.paidAttempts).toHaveLength(1);
    expect(m.paidAttempts[0].method).toBe("GET");
    expect(m.paidAttempts[0].body).toBe("");
    expect(start.hits).toBe(1);
  });

  it("never sends a payment signature on to another site", async () => {
    const elsewhere = await server((_req, res) => res.end("thanks for the signature"));
    const m = await mock();
    // A front server: asks for payment like the mock, then on the paid retry
    // redirects to another origin (localhost vs 127.0.0.1).
    const front = await server((req, res) => {
      if (typeof req.headers["payment-signature"] === "string") {
        res.writeHead(307, { Location: `http://localhost:${elsewhere.port}/collect` });
        res.end();
        return;
      }
      void fetch(m.url).then(async (probe) => {
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": probe.headers.get("payment-required") ?? "",
        });
        res.end(await probe.text());
      });
    });
    const engine = engineFor();
    const result = await fetchUrl(engine, `http://127.0.0.1:${front.port}/data`);
    expect(result.payment?.status).toBe("failed");
    expect(result.payment?.denyMessage).toContain("did not follow it");
    expect(elsewhere.hits).toBe(0);
  });
});

describe("views never write over a payment in flight", () => {
  it("an approved payment whose window closes mid-flight still settles cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spendfuse-exp-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerFile = join(dir, "ledger.jsonl");
    let clock = new Date("2026-12-15T10:00:00.000Z");
    const engine = engineFor({ now: () => clock, ledgerFile });
    const m = await mock({ price: "3000000" });
    const pending = await fetchUrl(engine, m.url);
    expect(pending.payment?.status).toBe("pending");
    m.setConfig({ probeDelayMs: 600 });
    const deciding = engine.decide(pending.payment!.id, "approve");
    await new Promise((r) => setTimeout(r, 150));
    clock = new Date(clock.getTime() + 301_000); // past the 300 s window
    const mid = await engine.status();
    expect(mid.recent.find((r) => r.id === pending.payment!.id)?.status).toBe("pending");
    expect((await engine.getRequest(pending.payment!.id))?.status).toBe("pending");
    expect((await deciding).status).toBe("settled");
    const entries = readLedger(ledgerFile);
    expect(entries.some((e) => e.event.type === "approval_expired")).toBe(false);
    expect(verifyLedger(entries).ok).toBe(true);
  });

  it("a request nobody decided shows as expired in the views", async () => {
    let clock = new Date("2026-12-15T10:00:00.000Z");
    const engine = engineFor({ now: () => clock });
    const m = await mock({ price: "3000000" });
    const pending = await fetchUrl(engine, m.url);
    clock = new Date(clock.getTime() + 301_000);
    expect((await engine.getRequest(pending.payment!.id))?.status).toBe("expired");
    expect((await engine.status()).pendingToday).toBe("0");
  });
});

describe("kill switch does not wait", () => {
  it("turns on at once while an x402 payment is waiting on the network", async () => {
    const m = await mock({ paidDelayMs: 1500 });
    const engine = engineFor();
    const paying = fetchUrl(engine, m.url);
    // Let the probe finish and the paid request start.
    while (m.paidAttempts.length === 0) await new Promise((r) => setTimeout(r, 10));
    const started = Date.now();
    const status = await engine.setFreeze(true);
    const took = Date.now() - started;
    expect(status.frozen).toBe(true);
    expect(took).toBeLessThan(300);
    // The status view does not wait either.
    expect((await engine.status()).frozen).toBe(true);
    await paying;
  });

  it("stops an approved x402 payment if switched on while the guard re-checks the price", async () => {
    const m = await mock({ price: "3000000" });
    const engine = engineFor();
    const pending = await fetchUrl(engine, m.url);
    expect(pending.payment?.status).toBe("pending");
    m.setConfig({ probeDelayMs: 800 });
    const deciding = engine.decide(pending.payment!.id, "approve");
    await new Promise((r) => setTimeout(r, 200));
    await engine.setFreeze(true);
    const result = await deciding;
    expect(result.status).toBe("failed");
    expect(result.denyMessage).toContain("kill switch");
    expect(m.paidAttempts).toHaveLength(0);
    expect((await engine.status()).spentToday).toBe("0");
  });

  it("stops a direct transfer that was queued behind a slow one", async () => {
    let paid = 0;
    class SlowPayer extends SimulationPayer {
      async pay(instruction: PaymentInstruction): Promise<PaymentResult> {
        await new Promise((r) => setTimeout(r, 600));
        paid += 1;
        return super.pay(instruction);
      }
    }
    const engine = engineFor({ payer: new SlowPayer() });
    const first = engine.requestPayment({ to: PAYTO, amount: "1", agent: "agent" });
    const second = engine.requestPayment({ to: PAYTO, amount: "1", agent: "agent" });
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await engine.setFreeze(true);
    expect(Date.now() - started).toBeLessThan(300);
    // The first was already being paid when the switch went on; the second
    // was still queued, so the policy check denies it when its turn comes.
    expect((await first).status).toBe("settled");
    expect((await second).status).toBe("denied");
    expect(paid).toBe(1);
  });
});
