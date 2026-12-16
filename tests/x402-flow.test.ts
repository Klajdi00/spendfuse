import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GuardEngine, GuardError } from "../src/engine.ts";
import { readLedger, verifyLedger } from "../src/ledger.ts";
import { SimulationPayer } from "../src/payer.ts";
import { parsePolicy, type Policy } from "../src/policy.ts";
import { startMockX402, type MockConfig } from "./helpers/mock-x402.ts";

const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0x1111111111111111111111111111111111111111";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const NETWORK = "eip155:84532";
const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TX = `0x${"ab".repeat(32)}`;

const policy = (over: Record<string, unknown> = {}): Policy =>
  parsePolicy({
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

const baseMock = (over: Partial<MockConfig> = {}): MockConfig => ({
  price: "500000",
  payTo: PAYTO,
  asset: ASSET,
  network: NETWORK,
  ...over,
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  mockOver: Partial<MockConfig> = {},
  policyOver: Record<string, unknown> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-x402-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const mock = await startMockX402(baseMock(mockOver));
  cleanups.push(() => mock.close());
  const ledgerFile = join(dir, "ledger.jsonl");
  let clock = new Date("2026-12-15T10:00:00.000Z");
  const engine = new GuardEngine({
    ledgerFile,
    policy: policy(policyOver),
    payer: new SimulationPayer(),
    now: () => clock,
    allowPrivateNetwork: true,
  });
  return {
    engine,
    ledgerFile,
    mock,
    advance: (seconds: number) => {
      clock = new Date(clock.getTime() + seconds * 1000);
    },
  };
}

const fetchUrl = (
  engine: GuardEngine,
  url: string,
  over: Partial<{
    id: string;
    method: "GET" | "POST";
    body: unknown;
    reason: string;
    agent: string;
  }> = {},
) =>
  engine.requestX402({
    url,
    method: over.method ?? "GET",
    body: over.body,
    id: over.id,
    reason: over.reason,
    agent: over.agent ?? "agent",
  });

describe("x402: free resources and automatic payments", () => {
  it("returns a free resource untouched, with no payment and no ledger entry", async () => {
    const { engine, mock } = await setup({ free: true });
    const result = await fetchUrl(engine, mock.url);
    expect(result.payment).toBeNull();
    expect(result.http).toMatchObject({
      status: 200,
      contentType: "application/json",
      truncated: false,
    });
    expect(result.http?.body).toContain("free data");
    expect(mock.probes).toBe(0);
    expect(mock.paidAttempts).toHaveLength(0);
    expect((await engine.status()).ledger.entries).toBe(0);
  });

  it("auto-pays a small x402 call: probes, signs EIP-3009, retries with PAYMENT-SIGNATURE, records the tx", async () => {
    const { engine, ledgerFile, mock } = await setup(); // 0.50 USDC, under the 2 USDC approval line
    const result = await fetchUrl(engine, mock.url);

    expect(result.payment).toMatchObject({
      status: "settled",
      rail: "x402",
      url: mock.url,
      to: PAYTO,
      amount: "0.5",
      asset: "USDC",
      reason: "x402: Premium market data",
      agent: "agent",
      txHash: TX,
      simulated: true,
      denyReason: null,
    });
    expect(result.http?.body).toContain("premium market data");
    expect(result.http?.body).toContain('"paidWith":"500000"');

    expect(mock.probes).toBe(1);
    expect(mock.paidAttempts).toHaveLength(1);
    const sent = mock.paidAttempts[0];
    expect(sent.method).toBe("GET");
    expect(sent.payload.x402Version).toBe(2);
    expect(sent.payload.accepted).toMatchObject({
      scheme: "exact",
      network: NETWORK,
      amount: "500000",
      asset: ASSET,
      payTo: PAYTO,
    });
    expect(sent.payload.payload?.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(sent.payload.payload?.authorization).toMatchObject({
      to: PAYTO,
      value: "500000",
    });
    expect(sent.payload.payload?.authorization?.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Number(sent.payload.payload?.authorization?.validBefore)).toBeGreaterThan(
      Number(sent.payload.payload?.authorization?.validAfter),
    );

    // Paid once, recorded, stored for later collection, chain intact.
    const status = await engine.status();
    expect(status.spentToday).toBe("0.5");
    expect(status.remainingToday).toBe("19.5");
    expect(engine.getX402Response(result.payment!.id)).toEqual(result.http);
    expect(verifyLedger(readLedger(ledgerFile))).toEqual({ ok: true, entries: 2 });
    expect(readLedger(ledgerFile).map((e) => e.event.type)).toEqual([
      "payment_requested",
      "payment_settled",
    ]);
    expect(readLedger(ledgerFile)[0].event).toMatchObject({
      x402: { url: mock.url, method: "GET" },
    });
  });

  it("forwards a POST body and settles with a null tx hash when the server sends no settlement header", async () => {
    const { engine, mock } = await setup({ paidMode: "no_settlement_header" });
    const result = await fetchUrl(engine, mock.url, {
      method: "POST",
      body: { query: "latest market data" },
      reason: "Market data",
    });
    expect(result.payment).toMatchObject({
      status: "settled",
      txHash: null,
      simulated: true,
      reason: "Market data",
    });
    expect(mock.paidAttempts[0].method).toBe("POST");
    expect(mock.paidAttempts[0].body).toBe('{"query":"latest market data"}');
    expect(result.http?.body).toContain("latest market data");
  });

  it("answers a retry with the same id from the ledger, without touching the network again", async () => {
    const { engine, mock } = await setup();
    const first = await fetchUrl(engine, mock.url, { id: "price-1" });
    expect(first.payment?.status).toBe("settled");
    expect(mock.probes).toBe(1);
    expect(mock.paidAttempts).toHaveLength(1);

    const again = await fetchUrl(engine, mock.url, { id: "price-1", reason: "other words" });
    expect(again).toEqual(first);
    expect(mock.probes).toBe(1);
    expect(mock.paidAttempts).toHaveLength(1);
    expect((await engine.status()).spentToday).toBe("0.5");

    // Same id for another request is refused.
    await expect(
      fetchUrl(engine, mock.url, { id: "price-1", method: "POST", body: "{}" }),
    ).rejects.toMatchObject({ code: "id_reused", status: 409 });
    await expect(
      fetchUrl(engine, "http://127.0.0.1:1/other", { id: "price-1" }),
    ).rejects.toMatchObject({ code: "id_reused", status: 409 });
  });
});

describe("x402: human approval", () => {
  it("waits above the approval line, then completes the purchase when a person approves", async () => {
    const { engine, mock } = await setup({ price: "3000000" }); // 3 USDC
    const pending = await fetchUrl(engine, mock.url);
    expect(pending.payment).toMatchObject({
      status: "pending",
      rail: "x402",
      amount: "3",
      reason: "x402: Premium market data",
    });
    expect(pending.http).toBeNull();
    expect(mock.probes).toBe(1);
    expect(mock.paidAttempts).toHaveLength(0);

    let status = await engine.status();
    expect(status.pendingCount).toBe(1);
    expect(status.pendingToday).toBe("3");
    expect(status.remainingToday).toBe("17");
    expect(status.spentToday).toBe("0");

    // A retry with the same id while pending: no new probe, still pending.
    const again = await fetchUrl(engine, mock.url, { id: pending.payment!.id });
    expect(again.payment?.status).toBe("pending");
    expect(mock.probes).toBe(1);

    const approved = await engine.decide(pending.payment!.id, "approve");
    expect(approved).toMatchObject({
      status: "settled",
      txHash: TX,
      simulated: true,
    });
    expect(mock.probes).toBe(2);
    expect(mock.paidAttempts).toHaveLength(1);
    expect(mock.paidAttempts[0].payload.payload?.authorization?.value).toBe("3000000");

    const stored = engine.getX402Response(pending.payment!.id);
    expect(stored?.body).toContain("premium market data");
    status = await engine.status();
    expect(status.spentToday).toBe("3");
    expect(status.pendingCount).toBe(0);
    expect(status.remainingToday).toBe("17");
  });

  it("a denied x402 request is never paid and releases its budget", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const pending = await fetchUrl(engine, mock.url);
    const denied = await engine.decide(pending.payment!.id, "deny");
    expect(denied).toMatchObject({ status: "denied", denyReason: "approval_denied" });
    expect(mock.paidAttempts).toHaveLength(0);
    const status = await engine.status();
    expect(status.pendingToday).toBe("0");
    expect(status.remainingToday).toBe("20");
  });

  it("refuses to pay a higher price after approval, and pays nothing", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const pending = await fetchUrl(engine, mock.url);
    mock.setConfig({ price: "4000000" }); // the price went up while waiting
    const result = await engine.decide(pending.payment!.id, "approve");
    expect(result.status).toBe("failed");
    expect(result.denyReason).toBe("payment_failed");
    expect(result.denyMessage).toContain("price changed after approval");
    expect(result.denyMessage).toContain("now 4 USDC, approved up to 3 USDC");
    expect(result.denyMessage).toContain("Nothing was paid");
    expect(mock.paidAttempts).toHaveLength(0);
    expect(engine.getX402Response(pending.payment!.id)).toBeNull();
    const status = await engine.status();
    expect(status.spentToday).toBe("0");
    expect(status.pendingCount).toBe(0);
    expect(status.remainingToday).toBe("20");
  });

  it("pays the lower price when the price dropped after approval", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const pending = await fetchUrl(engine, mock.url);
    mock.setConfig({ price: "2500000" });
    const result = await engine.decide(pending.payment!.id, "approve");
    expect(result.status).toBe("settled");
    // The record and the budget show what was actually paid, not the old quote.
    expect(result.amount).toBe("2.5");
    expect(mock.paidAttempts).toHaveLength(1);
    expect(mock.paidAttempts[0].payload.payload?.authorization?.value).toBe("2500000");
    expect((await engine.status()).spentToday).toBe("2.5");
  });

  it("refuses when the payment address changed after approval", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const pending = await fetchUrl(engine, mock.url);
    mock.setConfig({ payTo: OTHER });
    const result = await engine.decide(pending.payment!.id, "approve");
    expect(result.status).toBe("failed");
    expect(result.denyMessage).toContain("payment address changed after approval");
    expect(result.denyMessage).toContain(OTHER);
    expect(mock.paidAttempts).toHaveLength(0);
  });

  it("fails cleanly when the resource is gone at approval time, and expires like any request", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const pending = await fetchUrl(engine, mock.url);
    await mock.close();
    const result = await engine.decide(pending.payment!.id, "approve");
    expect(result.status).toBe("failed");
    expect(result.denyMessage).toContain("could not be reached");
    expect((await engine.status()).spentToday).toBe("0");

    const { engine: engine2, mock: mock2, advance } = await setup({ price: "3000000" });
    const slow = await fetchUrl(engine2, mock2.url);
    advance(301);
    expect((await engine2.status()).pendingCount).toBe(0);
    expect(await engine2.getRequest(slow.payment!.id)).toMatchObject({
      status: "expired",
      denyReason: "approval_expired",
    });
    expect(mock2.paidAttempts).toHaveLength(0);
  });
});

describe("x402: policy, failures and limits", () => {
  it("denies above the per-payment cap without ever signing a payment", async () => {
    const { engine, ledgerFile, mock } = await setup({ price: "7000000" });
    const result = await fetchUrl(engine, mock.url);
    expect(result.payment).toMatchObject({
      status: "denied",
      denyReason: "over_per_transaction_cap",
      rail: "x402",
    });
    expect(result.payment?.denyMessage).toContain("per-transaction limit of 5 USDC");
    expect(result.http).toBeNull();
    expect(mock.probes).toBe(1);
    expect(mock.paidAttempts).toHaveLength(0);
    expect((await engine.status()).spentToday).toBe("0");
    expect(verifyLedger(readLedger(ledgerFile)).ok).toBe(true);
  });

  it("counts pending and settled x402 payments against the daily cap", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const first = await fetchUrl(engine, mock.url); // pending 3
    expect(first.payment?.status).toBe("pending");
    // 3 pending + 4 requested = 7 <= 20, 4 > approval line: pending too.
    mock.setConfig({ price: "4000000" });
    const second = await fetchUrl(engine, mock.url);
    expect(second.payment?.status).toBe("pending");
    // 7 committed + 5 = 12 <= 20: still allowed... but another 5 twice over: daily is 20.
    mock.setConfig({ price: "5000000" });
    expect((await fetchUrl(engine, mock.url)).payment?.status).toBe("pending"); // committed 12
    expect((await fetchUrl(engine, mock.url)).payment?.status).toBe("pending"); // committed 17
    // 17 + 4 > 20: denied by the daily cap, never signed.
    mock.setConfig({ price: "4000000" });
    const over = await fetchUrl(engine, mock.url);
    expect(over.payment).toMatchObject({ status: "denied", denyReason: "over_daily_cap" });
    expect(over.payment?.denyMessage).toContain("daily limit of 20 USDC");
    const status = await engine.status();
    expect(status.pendingToday).toBe("17");
    expect(status.remainingToday).toBe("3");
    expect(mock.paidAttempts).toHaveLength(0);
  });

  it("the kill switch denies x402 payments and blocks approving them", async () => {
    const { engine, mock } = await setup({ price: "3000000" });
    const pending = await fetchUrl(engine, mock.url);
    await engine.setFreeze(true);
    const denied = await fetchUrl(engine, mock.url);
    expect(denied.payment).toMatchObject({ status: "denied", denyReason: "kill_switch" });
    await expect(engine.decide(pending.payment!.id, "approve")).rejects.toMatchObject({
      code: "frozen",
      status: 409,
    });
    expect(mock.paidAttempts).toHaveLength(0);
    await engine.setFreeze(false);
    expect((await engine.decide(pending.payment!.id, "approve")).status).toBe("settled");
  });

  it("honours allowHosts: other hosts are never contacted; listed hosts pass", async () => {
    const { engine, mock } = await setup({}, { allowHosts: ["api.example.com"] });
    await expect(fetchUrl(engine, mock.url)).rejects.toMatchObject({
      code: "host_not_allowed",
      status: 403,
      message: expect.stringContaining("127.0.0.1"),
    });
    expect(mock.probes).toBe(0);
    expect(mock.paidAttempts).toHaveLength(0);

    const { engine: allowedEngine, mock: allowedMock } = await setup(
      {},
      { allowHosts: ["127.0.0.1"] },
    );
    const paid = await fetchUrl(allowedEngine, allowedMock.url);
    expect(paid.payment?.status).toBe("settled");
  });

  it("honours the recipient deny list and a non-empty allowlist on the x402 payTo", async () => {
    const denied = await setup({}, { denyRecipients: [PAYTO] });
    expect((await fetchUrl(denied.engine, denied.mock.url)).payment).toMatchObject({
      status: "denied",
      denyReason: "recipient_denied",
    });
    const notAllowed = await setup({}, { allowRecipients: [OTHER] });
    expect((await fetchUrl(notAllowed.engine, notAllowed.mock.url)).payment).toMatchObject({
      status: "denied",
      denyReason: "recipient_not_allowed",
    });
  });

  it("refuses a challenge in a token or chain this guard cannot pay, before any ledger entry", async () => {
    const { engine, mock } = await setup({ asset: MAINNET_USDC });
    await expect(fetchUrl(engine, mock.url)).rejects.toMatchObject({
      code: "unsupported_payment_required",
      status: 422,
    });
    await expect(fetchUrl(engine, mock.url)).rejects.toBeInstanceOf(GuardError);
    await expect(fetchUrl(engine, mock.url)).rejects.toThrow(/eip155:84532/);
    expect(mock.paidAttempts).toHaveLength(0);
    expect((await engine.status()).ledger.entries).toBe(0);
  });

  it("records failures without counting them when the server refuses or errors after the payment was sent", async () => {
    const askAgain = await setup({ paidMode: "ask_again" });
    const first = await fetchUrl(askAgain.engine, askAgain.mock.url);
    expect(first.payment).toMatchObject({ status: "failed", denyReason: "payment_failed" });
    expect(first.payment?.denyMessage).toContain("asked for payment again");
    expect(first.http).toBeNull();
    expect(askAgain.engine.getX402Response(first.payment!.id)).toBeNull();
    expect((await askAgain.engine.status()).spentToday).toBe("0");

    const refused = await setup({ paidMode: "settlement_failed" });
    const second = await fetchUrl(refused.engine, refused.mock.url);
    expect(second.payment?.status).toBe("failed");
    expect(second.payment?.denyMessage).toContain("insufficient_funds");
    expect(second.payment?.denyMessage).toContain("Nothing was paid");
    expect((await refused.engine.status()).spentToday).toBe("0");

    const errored = await setup({ paidMode: "error500" });
    const third = await fetchUrl(errored.engine, errored.mock.url);
    expect(third.payment?.status).toBe("failed");
    expect(third.payment?.denyMessage).toContain("HTTP 500");
    expect(third.payment?.denyMessage).toContain("nothing was charged");
    expect((await errored.engine.status()).spentToday).toBe("0");
    expect(verifyLedger(readLedger(errored.ledgerFile)).ok).toBe(true);
  });

  it("refuses bad URLs and bad input before any network call", async () => {
    const { engine, mock } = await setup();
    const bad = [
      { url: "http://example.com/x" },
      { url: "ftp://example.com/x" },
      { url: "not a url" },
      { url: "https://user:pass@example.com/x" },
      { url: `https://example.com/${"a".repeat(2100)}` },
      { url: mock.url, method: "DELETE" },
      { url: mock.url, method: "GET", body: "{}" },
      { url: mock.url, method: "POST", body: "x".repeat(64_001) },
      { url: mock.url, id: "bad id!" },
    ];
    for (const input of bad) {
      await expect(
        engine.requestX402({ ...input, agent: "agent" }),
        JSON.stringify(input).slice(0, 80),
      ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
    }
    expect(mock.probes).toBe(0);
    expect(mock.paidAttempts).toHaveLength(0);
  });

  it("reports a resource that cannot be reached as a 502 GuardError with no ledger entry", async () => {
    const { engine } = await setup();
    await expect(
      fetchUrl(engine, "http://127.0.0.1:9/nothing-listens-here"),
    ).rejects.toMatchObject({ code: "resource_unreachable", status: 502 });
    expect((await engine.status()).ledger.entries).toBe(0);
  });
});
