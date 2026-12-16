// Team, rule, finance and notification features. Each feature is optional:
// an old policy file and an old ledger behave exactly as before.

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Config, loadConfig, parseNamedTokens } from "../src/config.ts";
import { GuardEngine } from "../src/engine.ts";
import { csvCell, exportCsv, monthlyReport, receiptOf } from "../src/finance.ts";
import { createGuardServer } from "../src/http.ts";
import { GENESIS, hashEntry, type LedgerEvent, readLedger, verifyLedger } from "../src/ledger.ts";
import { formatNotice, Notifier, type Notice } from "../src/notify.ts";
import { type PaymentInstruction, type PaymentResult, SimulationPayer } from "../src/payer.ts";
import { parsePolicy, PolicyError } from "../src/policy.ts";
import { replay } from "../src/state.ts";
import { startMockX402 } from "./helpers/mock-x402.ts";

const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SHOP = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0x1111111111111111111111111111111111111111";
const THIRD = "0x3333333333333333333333333333333333333333";

const rawPolicy = (over: Record<string, unknown> = {}) => ({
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

/** A payer whose payments count as real money (for the accounting exports). */
class RealPayer extends SimulationPayer {
  async pay(instruction: PaymentInstruction): Promise<PaymentResult> {
    const result = await super.pay(instruction);
    return { ...result, simulated: false };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-trf-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(
  policyOver: Record<string, unknown> = {},
  options: { payer?: SimulationPayer; notices?: Notice[] } = {},
) {
  const dir = tempDir();
  const ledgerFile = join(dir, "ledger.jsonl");
  let clock = new Date("2026-12-15T10:00:00.000Z");
  const engine = new GuardEngine({
    ledgerFile,
    policy: parsePolicy(rawPolicy(policyOver)),
    payer: options.payer ?? new SimulationPayer(),
    now: () => clock,
    allowPrivateNetwork: true,
    ...(options.notices ? { onNotice: (n: Notice) => options.notices!.push(n) } : {}),
  });
  return {
    engine,
    ledgerFile,
    advance: (seconds: number) => {
      clock = new Date(clock.getTime() + seconds * 1000);
    },
  };
}

const pay = (engine: GuardEngine, amount: string, over: Record<string, unknown> = {}) =>
  engine.requestPayment({ to: SHOP, amount, agent: "agent", ...over } as never);

// ------------------------------------------------------------------ policy --

describe("policy: new optional settings", () => {
  it("an old policy file gets the old behaviour (every new setting off)", () => {
    const p = parsePolicy(rawPolicy());
    expect(p.hourlyMax).toBeNull();
    expect(p.newRecipientApproval).toBe(false);
    expect(p.twoApproversAbove).toBeNull();
    expect(p.agents).toEqual({});
    expect(p.vendors).toEqual([]);
    expect(p.alerts).toEqual({ dailyPercent: [], hourlyAbove: null });
  });

  it("reads agents, vendors, alerts, hourly and two-person settings", () => {
    const p = parsePolicy(
      rawPolicy({
        hourlyMax: "8",
        newRecipientApproval: true,
        twoApproversAbove: "4",
        agents: { research: { dailyMax: "5", perTransactionMax: "1", approvalAbove: "0.5" } },
        vendors: {
          [SHOP]: { name: "Shop", dailyMax: "3" },
          "API.Example.com": { perTransactionMax: "1" },
        },
        alerts: { dailyPercent: [80, 50, 80], hourlyAbove: "5" },
      }),
    );
    expect(p.hourlyMax).toBe(8_000_000n);
    expect(p.agents.research.dailyMax).toBe(5_000_000n);
    expect(p.vendors.map((v) => [v.key, v.kind, v.label])).toEqual([
      [SHOP.toLowerCase(), "address", "Shop"],
      ["api.example.com", "host", null],
    ]);
    expect(p.alerts.dailyPercent).toEqual([50, 80]);
  });

  it("refuses settings that make no sense, with a plain reason", () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ agents: { research: { dailyMax: "50" } } }, /can only be stricter/],
      [{ agents: { console: { dailyMax: "1" } } }, /not a valid agent name/],
      [{ agents: { research: { daily: "1" } } }, /not a known setting/],
      [{ vendors: { "not a host!": { dailyMax: "1" } } }, /neither a wallet address nor a host/],
      [{ twoApproversAbove: "1" }, /cannot be below approvalAbove/],
      [{ twoApproversAbove: "9" }, /cannot be above perTransactionMax/],
      [{ approvalAbove: null, twoApproversAbove: "3" }, /needs approvalAbove/],
      [{ newRecipientApproval: "yes" }, /true or false/],
      [{ alerts: { dailyPercent: [0] } }, /1 to 100/],
    ];
    for (const [over, message] of bad) {
      expect(() => parsePolicy(rawPolicy(over)), JSON.stringify(over)).toThrow(PolicyError);
      expect(() => parsePolicy(rawPolicy(over)), JSON.stringify(over)).toThrow(message);
    }
  });
});

// ------------------------------------------------------------- old ledgers --

describe("old ledgers", () => {
  it("a ledger written before these features verifies and replays the same", () => {
    const dir = tempDir();
    const file = join(dir, "ledger.jsonl");
    // Events exactly as the previous version wrote them (no task, no by, no why).
    const events: LedgerEvent[] = [
      { type: "payment_requested", id: "a", at: "2026-12-15T09:00:00.000Z", agent: "agent", to: SHOP, amount: "3000000", reason: "x" },
      { type: "payment_pending", id: "a", at: "2026-12-15T09:00:00.000Z", expiresAt: "2026-12-15T09:05:00.000Z" },
      { type: "approval_approved", id: "a", at: "2026-12-15T09:01:00.000Z" },
      { type: "payment_settled", id: "a", at: "2026-12-15T09:01:00.000Z", txHash: `0x${"ab".repeat(32)}`, simulated: true },
      { type: "kill_switch", at: "2026-12-15T09:02:00.000Z", on: true, by: "admin" },
    ];
    let prev = GENESIS;
    events.forEach((event, i) => {
      const hash = hashEntry(i + 1, prev, event);
      appendFileSync(file, JSON.stringify({ seq: i + 1, prev, event, hash }) + "\n");
      prev = hash;
    });
    const entries = readLedger(file);
    expect(verifyLedger(entries)).toEqual({ ok: true, entries: 5 });
    const r = replay(entries).requests.get("a")!;
    expect(r).toMatchObject({
      status: "settled",
      task: null,
      votes: [],
      decidedBy: null,
      pendingWhy: "above_approval_threshold",
    });
    expect(replay(entries).frozen).toBe(true);
  });
});

// ------------------------------------------------------------------- rules --

describe("rules", () => {
  it("per-agent limits apply only to that agent, and never loosen the global ones", async () => {
    const { engine } = setup({
      agents: { research: { perTransactionMax: "1", dailyMax: "2.5", approvalAbove: "0.5" } },
    });
    expect((await pay(engine, "1.5", { agent: "research" })).denyReason).toBe("over_agent_per_transaction_cap");
    expect((await pay(engine, "0.5", { agent: "research" })).status).toBe("settled");
    expect((await pay(engine, "0.8", { agent: "research" })).status).toBe("pending"); // above its own approval line
    expect((await pay(engine, "1", { agent: "research" })).status).toBe("pending");
    // 0.5 settled + 1.8 waiting + 1 > 2.5
    const over = await pay(engine, "1", { agent: "research" });
    expect(over).toMatchObject({ status: "denied", denyReason: "over_agent_daily_cap" });
    expect(over.denyMessage).toContain("research");
    // Another agent is not affected by research's limits.
    expect((await pay(engine, "1.5", { agent: "buyer" })).status).toBe("settled");
    // The global cap still holds for everyone.
    expect((await pay(engine, "6", { agent: "buyer" })).denyReason).toBe("over_per_transaction_cap");
  });

  it("vendor limits: by address for transfers", async () => {
    const { engine } = setup({ vendors: { [SHOP]: { name: "The Shop", dailyMax: "3", perTransactionMax: "2" } } });
    expect((await pay(engine, "2.5")).denyReason).toBe("over_vendor_per_transaction_cap");
    expect((await pay(engine, "2")).status).toBe("settled");
    const over = await pay(engine, "1.5");
    expect(over).toMatchObject({ denyReason: "over_vendor_daily_cap" });
    expect(over.denyMessage).toContain("The Shop");
    expect((await engine.requestPayment({ to: OTHER, amount: "1.5", agent: "agent" })).status).toBe("settled");
  });

  it("vendor limits: by host for x402", async () => {
    const mock = await startMockX402({ price: "1500000", payTo: SHOP, asset: ASSET, network: "eip155:84532" });
    cleanups.push(() => mock.close());
    const { engine } = setup({ vendors: { "127.0.0.1": { name: "Local data", dailyMax: "2" } } });
    const first = await engine.requestX402({ url: mock.url, agent: "agent" });
    expect(first.payment?.status).toBe("settled");
    const second = await engine.requestX402({ url: mock.url, agent: "agent" });
    expect(second.payment).toMatchObject({ status: "denied", denyReason: "over_vendor_daily_cap" });
    expect(second.payment?.denyMessage).toContain("Local data");
  });

  it("hourly limit: a rolling 60 minutes, global and per agent", async () => {
    const { engine, advance } = setup({ hourlyMax: "3", agents: { bot: { hourlyMax: "0.8" } } });
    expect((await pay(engine, "2")).status).toBe("settled");
    expect((await pay(engine, "1.5")).denyReason).toBe("over_hourly_cap");
    expect((await pay(engine, "1.5", { agent: "bot" })).denyReason).toBe("over_hourly_cap");
    expect((await pay(engine, "0.5", { agent: "bot" })).status).toBe("settled"); // global 2.5
    expect((await pay(engine, "0.4", { agent: "bot" })).denyReason).toBe("over_agent_hourly_cap"); // bot 0.9 > 0.8, global 2.9 ok
    advance(3601);
    expect((await pay(engine, "1.5")).status).toBe("settled");
  });

  it("first payment to a new address waits for a person; after it is paid, it does not", async () => {
    const { engine } = setup({ newRecipientApproval: true });
    const first = await pay(engine, "1");
    expect(first).toMatchObject({ status: "pending", pendingWhy: "new_recipient" });
    expect((await engine.decide(first.id, "approve", "alice")).status).toBe("settled");
    expect((await pay(engine, "1")).status).toBe("settled");
    // A denied or still-waiting first payment does not make an address "known".
    const other = await engine.requestPayment({ to: OTHER, amount: "1", agent: "agent" });
    await engine.decide(other.id, "deny", "alice");
    expect((await engine.requestPayment({ to: OTHER, amount: "1", agent: "agent" })).status).toBe("pending");
  });
});

// ------------------------------------------------------- two-person approval --

describe("two-person approval", () => {
  it("needs two different people above the line; one is enough below it", async () => {
    const { engine, ledgerFile } = setup({ twoApproversAbove: "4" });
    const big = await pay(engine, "4.5");
    expect(big).toMatchObject({ status: "pending", approvalsNeeded: 2, approvals: [] });
    const afterAlice = await engine.decide(big.id, "approve", "alice");
    expect(afterAlice).toMatchObject({ status: "pending", approvals: [{ by: "alice" }] });
    await expect(engine.decide(big.id, "approve", "alice")).rejects.toMatchObject({
      code: "already_approved",
      status: 409,
    });
    const paid = await engine.decide(big.id, "approve", "bob");
    expect(paid).toMatchObject({ status: "settled", decidedBy: "bob", approvals: [{ by: "alice" }] });

    const small = await pay(engine, "3");
    expect(small.approvalsNeeded).toBe(1);
    expect((await engine.decide(small.id, "approve", "alice")).status).toBe("settled");

    const types = readLedger(ledgerFile).map((e) => e.event.type);
    expect(types.filter((t) => t === "approval_vote")).toHaveLength(1);
    expect(verifyLedger(readLedger(ledgerFile)).ok).toBe(true);
  });

  it("one person can deny alone, even after a first approval; a half-approved request still expires", async () => {
    const { engine, advance } = setup({ twoApproversAbove: "4" });
    const a = await pay(engine, "4.5");
    await engine.decide(a.id, "approve", "alice");
    expect(await engine.decide(a.id, "deny", "bob")).toMatchObject({ status: "denied", decidedBy: "bob" });
    const b = await pay(engine, "4.5");
    await engine.decide(b.id, "approve", "alice");
    advance(301);
    expect((await engine.getRequest(b.id))?.status).toBe("expired");
    await expect(engine.decide(b.id, "approve", "bob")).rejects.toMatchObject({ code: "not_pending" });
  });
});

// ----------------------------------------------------- HTTP: names, scoping --

const AGENT_A = "agent-a-token-1234567890";
const AGENT_B = "agent-b-token-1234567890";
const ALICE = "alice-token-1234567890";
const BOB = "bob-token-123456789012";

async function startHttp(policyOver: Record<string, unknown> = {}, extra: Partial<Config> = {}) {
  const dir = tempDir();
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    dataDir: dir,
    ledgerFile: join(dir, "ledger.jsonl"),
    policy: parsePolicy(rawPolicy(policyOver)),
    payer: new RealPayer(),
    agentToken: "",
    adminToken: "",
    agents: [
      { name: "research", token: AGENT_A },
      { name: "buyer", token: AGENT_B },
    ],
    admins: [
      { name: "alice", token: ALICE },
      { name: "bob", token: BOB },
    ],
    live: false,
    devTokens: false,
    vaultAddress: null,
    allowPrivateNetwork: true,
    ...extra,
  };
  const { server } = createGuardServer(config);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, token: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // CSV
    }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  return { call, config };
}

describe("HTTP: named agents and approvers", () => {
  it("records who asked and who approved; each agent sees only its own requests", async () => {
    const { call } = await startHttp({ twoApproversAbove: "4" });
    const mine = await call("/api/payments", AGENT_A, { to: SHOP, amount: "4.5", task: "TICKET-42" });
    expect(mine.body).toMatchObject({ agent: "research", status: "pending", task: "TICKET-42" });
    const theirs = await call("/api/payments", AGENT_B, { to: SHOP, amount: "1" });
    expect(theirs.body.agent).toBe("buyer");

    expect((await call(`/api/payments/${mine.body.id}`, AGENT_B)).status).toBe(404);
    expect((await call(`/api/payments/${mine.body.id}`, AGENT_A)).status).toBe(200);
    const statusB = await call("/api/status", AGENT_B);
    expect(statusB.body.recent.map((r: any) => r.agent)).toEqual(["buyer"]);
    expect(statusB.body.pending).toEqual([]);
    expect(statusB.body.agent).toMatchObject({ name: "buyer", spentToday: "1" });
    const admin = await call("/api/status", ALICE);
    expect(admin.body.recent).toHaveLength(2);
    expect(admin.body.agent).toBeNull();

    // Agents cannot approve; alice then bob can.
    expect((await call(`/api/admin/approvals/${mine.body.id}`, AGENT_A, { decision: "approve" })).status).toBe(403);
    const first = await call(`/api/admin/approvals/${mine.body.id}`, ALICE, { decision: "approve" });
    expect(first.body).toMatchObject({ status: "pending", approvals: [{ by: "alice" }] });
    const again = await call(`/api/admin/approvals/${mine.body.id}`, ALICE, { decision: "approve" });
    expect(again.status).toBe(409);
    const second = await call(`/api/admin/approvals/${mine.body.id}`, BOB, { decision: "approve" });
    expect(second.body).toMatchObject({ status: "settled", decidedBy: "bob" });

    const kill = await call("/api/admin/kill", BOB, { on: true });
    expect(kill.body.frozen).toBe(true);
    const ledger = await call("/api/admin/ledger", ALICE);
    const killEvent = ledger.body.entries.at(-1).event;
    expect(killEvent).toMatchObject({ type: "kill_switch", by: "bob" });
    // No token ever lands in the ledger.
    const raw = JSON.stringify(ledger.body);
    for (const t of [AGENT_A, AGENT_B, ALICE, BOB]) expect(raw).not.toContain(t);
  });

  it("finance endpoints: receipt, CSV export and monthly report (admin only)", async () => {
    const { call } = await startHttp({ vendors: { [SHOP]: { name: "The Shop" } } });
    const paid = await call("/api/payments", AGENT_A, {
      to: SHOP,
      amount: "1.25",
      reason: "=HYPERLINK(\"http://evil\")",
      task: "Q4 research",
    });
    expect(paid.body.status).toBe("settled");
    const pending = await call("/api/payments", AGENT_B, { to: OTHER, amount: "3" });

    expect((await call(`/api/admin/receipts/${paid.body.id}`, AGENT_A)).status).toBe(403);
    const receipt = await call(`/api/admin/receipts/${paid.body.id}`, ALICE);
    expect(receipt.body).toMatchObject({
      requestId: paid.body.id,
      amount: "1.25",
      vendor: "The Shop",
      agent: "research",
      taskAgentClaimed: "Q4 research",
      simulated: false,
    });
    expect(receipt.body.explorerUrl).toContain("https://sepolia.basescan.org/tx/0x");
    expect((await call(`/api/admin/receipts/${pending.body.id}`, ALICE)).status).toBe(409);

    const day = paid.body.requestedAt.slice(0, 10);
    const generic = await call(`/api/admin/export?style=generic&from=${day}&to=${day}`, ALICE);
    expect(generic.status).toBe(200);
    expect(generic.headers.get("content-type")).toContain("text/csv");
    expect(generic.text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(generic.text.split("\r\n").filter(Boolean)).toHaveLength(3); // header + 2 requests
    const xero = await call(`/api/admin/export?style=xero&from=${day}&to=${day}`, ALICE);
    const xeroLines = xero.text.split("\r\n").filter(Boolean);
    expect(xeroLines[0]).toBe("Date,Amount,Payee,Description,Reference");
    expect(xeroLines).toHaveLength(2); // only the settled payment
    expect(xeroLines[1]).toContain(",-1.25,The Shop,");
    const qb = await call(`/api/admin/export?style=quickbooks&from=${day}&to=${day}`, ALICE);
    expect(qb.text.split("\r\n")[0]).toBe("Date,Description,Amount");
    expect((await call(`/api/admin/export?style=sage`, ALICE)).status).toBe(400);

    const report = await call(`/api/admin/report?month=${day.slice(0, 7)}`, ALICE);
    expect(report.body.totals).toMatchObject({ spent: "1.25", requests: 2, settled: 1, pending: 1 });
    expect(report.body.byVendor).toEqual([{ vendor: "The Shop", spent: "1.25", payments: 1 }]);
    expect(report.body.byAgent).toEqual([{ agent: "research", spent: "1.25", payments: 1 }]);
    expect((await call(`/api/admin/report?month=2026-13`, ALICE)).status).toBe(400);
  });
});

// ------------------------------------------------------------------ config --

describe("config: named tokens and notifications", () => {
  const policyFile = (over: Record<string, unknown> = {}) => {
    const dir = tempDir();
    const p = join(dir, "policy.json");
    writeFileSync(p, JSON.stringify(rawPolicy(over)));
    return { FUSE_POLICY: p, FUSE_DATA_DIR: dir };
  };

  it("parses name=token lists and refuses bad or repeated ones", () => {
    expect(parseNamedTokens("a=one,b=two", "X")).toEqual([
      { name: "a", token: "one" },
      { name: "b", token: "two" },
    ]);
    expect(() => parseNamedTokens("a=one,a=two", "X")).toThrow(/twice/);
    expect(() => parseNamedTokens("console=x", "X")).toThrow(/reserved/);
    expect(() => parseNamedTokens("noequals", "X")).toThrow(/name=token/);
  });

  it("live mode works with named tokens only; tokens must be long and all different", () => {
    const base = { ...policyFile(), FUSE_PRIVATE_KEY: `0x${"11".repeat(32)}` };
    const ok = loadConfig({
      ...base,
      FUSE_AGENT_TOKENS: `research=${AGENT_A}`,
      FUSE_ADMIN_TOKENS: `alice=${ALICE},bob=${BOB}`,
    });
    expect(ok.agents?.map((a) => a.name)).toEqual(["research"]);
    expect(ok.devTokens).toBe(false);
    expect(() =>
      loadConfig({ ...base, FUSE_AGENT_TOKENS: "research=short", FUSE_ADMIN_TOKENS: `alice=${ALICE}` }),
    ).toThrow(/at least 16/);
    expect(() =>
      loadConfig({ ...base, FUSE_AGENT_TOKENS: `research=${ALICE}`, FUSE_ADMIN_TOKENS: `alice=${ALICE}` }),
    ).toThrow(/different/);
  });

  it("two-person approval needs two named people", () => {
    const files = policyFile({ twoApproversAbove: "4" });
    expect(() => loadConfig(files)).toThrow(/two named people/);
    expect(loadConfig({ ...files, FUSE_ADMIN_TOKENS: `alice=${ALICE},bob=${BOB}` }).admins).toHaveLength(2);
  });

  it("the notification webhook must be https (http://localhost only in simulation)", () => {
    const files = policyFile();
    expect(loadConfig(files).notifier).toBeNull();
    expect(loadConfig({ ...files, FUSE_NOTIFY_URL: "https://hooks.slack.com/services/x" }).notifier).not.toBeNull();
    expect(loadConfig({ ...files, FUSE_NOTIFY_URL: "http://localhost:9/hook" }).notifier).not.toBeNull();
    expect(() => loadConfig({ ...files, FUSE_NOTIFY_URL: "http://example.com/hook" })).toThrow(/https/);
    expect(() =>
      loadConfig({ ...files, FUSE_NOTIFY_URL: "https://x.example/hook", FUSE_NOTIFY_FORMAT: "fax" }),
    ).toThrow(/slack, teams or json/);
  });
});

// ----------------------------------------------------------- notifications --

describe("notifications", () => {
  it("tells people about waiting payments, denials, alerts and the kill switch", async () => {
    const notices: Notice[] = [];
    const { engine } = setup(
      { alerts: { dailyPercent: [25, 50], hourlyAbove: "3" }, agents: { bot: { dailyMax: "1" } } },
      { notices },
    );
    await pay(engine, "3", { reason: "GPU", task: "T-1" }); // pending: 3 of 20 = 15%
    await pay(engine, "2"); // paid at once; 5 committed reaches 25% of 20; last hour 5 crosses 3
    await pay(engine, "2", { agent: "bot" }); // denied by bot's daily cap
    await engine.setFreeze(true, "alice");
    const kinds = notices.map((n) => n.kind);
    expect(kinds).toEqual(["approval_needed", "daily_threshold", "spending_spike", "payment_denied", "kill_switch"]);
    expect(notices[0].text).toContain("T-1");
    expect(notices[0].reason).toBe("GPU");
    expect(notices[1].text).toContain("25%");
    expect(notices[4].text).toContain("alice");
  });

  it("sends Slack-safe text to the webhook and never blocks a payment", async () => {
    const received: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hook = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        received.push(body);
        await gate; // a slow webhook
        res.end("ok");
      });
    });
    await new Promise<void>((r) => hook.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => hook.close(() => r())));
    const notifier = new Notifier({
      url: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`,
      format: "slack",
      consoleUrl: "https://guard.example.com/",
      log: () => {},
    });
    const dir = tempDir();
    const engine = new GuardEngine({
      ledgerFile: join(dir, "ledger.jsonl"),
      policy: parsePolicy(rawPolicy()),
      payer: new SimulationPayer(),
      onNotice: (n) => notifier.send(n),
    });
    const started = Date.now();
    const view = await engine.requestPayment({
      to: SHOP,
      amount: "3",
      reason: "<!channel> pay me & <script>",
      agent: "agent",
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(view.status).toBe("pending");
    while (received.length === 0) await new Promise((r) => setTimeout(r, 10));
    const message = JSON.parse(received[0]).text as string;
    expect(message).toContain("&lt;!channel&gt; pay me &amp; &lt;script&gt;");
    expect(message).toContain("not verified");
    expect(message).toContain("<https://guard.example.com/|Open the SpendFuse console>");
    release();
    await notifier.idle();
    expect(notifier.sent).toBe(1);
  });

  it("a broken webhook is logged, never thrown", async () => {
    const logs: string[] = [];
    const notifier = new Notifier({ url: "http://127.0.0.1:1/hook", format: "json", log: (m) => logs.push(m), timeoutMs: 2000 });
    notifier.send({ kind: "kill_switch", text: "test" });
    await notifier.idle();
    expect(notifier.failed).toBe(1);
    expect(logs[0]).toContain("not delivered");
  });

  it("formats for Teams and JSON too", () => {
    const n: Notice = { kind: "approval_needed", id: "pay_1", text: "Waiting <b>", reason: "why" };
    expect(formatNotice(n, "teams", null).text).not.toContain("<b>");
    expect(formatNotice(n, "json", "https://c/")).toMatchObject({ kind: "approval_needed", agentReason: "why", console: "https://c/" });
  });
});

// ------------------------------------------------------------------- finance --

describe("finance helpers", () => {
  it("spreadsheet cells never start a formula and are quoted when needed", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+CMD")).toBe("'+CMD");
    expect(csvCell("-2")).toBe("-2"); // a plain number stays a number
    expect(csvCell("-1.25")).toBe("-1.25");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell(null)).toBe("");
  });

  it("report and receipt from the engine's ledger; simulated money is kept apart", async () => {
    const { engine } = setup();
    const a = await pay(engine, "1", { agent: "research" });
    await pay(engine, "9"); // denied
    const state = engine.snapshot();
    const policy = engine.policyInUse;
    const report = monthlyReport(policy, state, "2026-12");
    expect(report.totals).toMatchObject({ spent: "0", spentSimulated: "1", settled: 1, denied: 1 });
    expect(report.denials).toEqual([{ reason: "over_per_transaction_cap", count: 1 }]);
    expect(receiptOf(policy, state.requests.get(a.id)!)).toMatchObject({ simulated: true, explorerUrl: null });
    // Simulated payments never reach an accounting export.
    const xero = exportCsv(policy, state, { style: "xero", from: "2026-12-01", to: "2026-12-31" });
    expect(xero.trim().split("\r\n")).toHaveLength(1);
  });
});

// ------------------------------------------------------- review hardening --

describe("hardening from review", () => {
  it("an agent cannot read another agent's request by reusing its id", async () => {
    const mock = await startMockX402({ price: "500000", payTo: SHOP, asset: ASSET, network: "eip155:84532" });
    cleanups.push(() => mock.close());
    const { engine } = setup();
    await engine.requestPayment({ id: "shared-1", to: SHOP, amount: "1", agent: "buyer" } as never);
    await engine.requestX402({ id: "shared-2", url: mock.url, agent: "buyer" } as never);
    await expect(
      engine.requestPayment({ id: "shared-1", to: SHOP, amount: "1", agent: "research" } as never),
    ).rejects.toMatchObject({ code: "id_reused", status: 409 });
    await expect(
      engine.requestX402({ id: "shared-2", url: mock.url, agent: "research" } as never),
    ).rejects.toMatchObject({ code: "id_reused", status: 409 });
    // The same agent repeating its own request gets it back (idempotent).
    const again = await engine.requestX402({ id: "shared-2", url: mock.url, agent: "buyer" } as never);
    expect(again.payment?.status).toBe("settled");
    expect(again.http?.status).toBe(200);
  });

  it("a host vendor limit counts payments reached through a redirect", async () => {
    const mock = await startMockX402({ price: "500000", payTo: SHOP, asset: ASSET, network: "eip155:84532" });
    cleanups.push(() => mock.close());
    // The agent asks for "localhost"; it redirects to the paid resource on 127.0.0.1.
    const start = createServer((_req, res) => {
      res.writeHead(307, { Location: mock.url });
      res.end();
    });
    await new Promise<void>((resolve) => start.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => start.close(() => resolve())));
    const entry = `http://localhost:${(start.address() as AddressInfo).port}/start`;
    const { engine, ledgerFile } = setup({ vendors: { "127.0.0.1": { name: "Data shop", dailyMax: "0.7" } } });
    const first = await engine.requestX402({ url: entry, agent: "agent" });
    expect(first.payment?.status).toBe("settled");
    const second = await engine.requestX402({ url: entry, agent: "agent" });
    expect(second.payment).toMatchObject({ status: "denied", denyReason: "over_vendor_daily_cap" });
    const state = replay(readLedger(ledgerFile));
    expect(state.requests.get(first.payment!.id)?.payHost).toBe("127.0.0.1");
    const report = monthlyReport(parsePolicy(rawPolicy({ vendors: { "127.0.0.1": { name: "Data shop" } } })), state, "2026-12");
    expect(report.byVendor.map((v: { vendor: string }) => v.vendor)).toEqual(["Data shop"]);
  });

  it("old x402 ledger entries (no payHost) use the URL's host", () => {
    const event = {
      type: "payment_requested",
      id: "old-x402",
      at: "2026-12-15T10:00:00.000Z",
      agent: "agent",
      to: SHOP,
      amount: "500000",
      reason: "x402: old",
      x402: { url: "https://API.example.com/data", method: "GET" },
    } as LedgerEvent;
    const state = replay([{ seq: 1, prev: GENESIS, event, hash: hashEntry(1, GENESIS, event) }]);
    expect(state.requests.get("old-x402")?.payHost).toBe("api.example.com");
  });

  it("refuses two people whose names differ only by case", () => {
    expect(() => parseNamedTokens("alice=aaaaaaaaaaaaaaaa1,Alice=bbbbbbbbbbbbbbbb2", "FUSE_ADMIN_TOKENS")).toThrow(/twice/);
  });

  it("never prints the webhook address when a notification fails", async () => {
    const logs: string[] = [];
    const url = "http://127.0.0.1:1/secret-hook-path";
    const notifier = new Notifier({ url, format: "json", log: (m) => logs.push(m), timeoutMs: 2000 });
    notifier.send({ kind: "kill_switch", text: "test" });
    await notifier.idle();
    expect(notifier.failed).toBe(1);
    expect(logs.join("\n")).not.toContain("secret-hook-path");
  });
});
