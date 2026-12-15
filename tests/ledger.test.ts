import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendEvents,
  canonical,
  GENESIS,
  hashEntry,
  type LedgerEntry,
  type LedgerEvent,
  readLedger,
  verifyLedger,
} from "../src/ledger.ts";
import { dayOf, pendingOn, replay, spentOn } from "../src/state.ts";

const dirs: string[] = [];
function tempLedger(): string {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-ledger-"));
  dirs.push(dir);
  return join(dir, "ledger.jsonl");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const at = (minute: number) => `2026-12-15T10:${String(minute).padStart(2, "0")}:00.000Z`;

function sampleEvents(): LedgerEvent[] {
  return [
    {
      type: "payment_requested",
      id: "p1",
      at: at(0),
      agent: "agent",
      to: "0x1111111111111111111111111111111111111111",
      amount: "1000000",
      reason: "API call",
    },
    { type: "payment_settled", id: "p1", at: at(0), txHash: "0xabc", simulated: true },
    {
      type: "payment_requested",
      id: "p2",
      at: at(1),
      agent: "agent",
      to: "0x2222222222222222222222222222222222222222",
      amount: "3000000",
      reason: "",
    },
    { type: "payment_pending", id: "p2", at: at(1), expiresAt: at(6) },
    { type: "kill_switch", at: at(2), on: true, by: "admin" },
    { type: "kill_switch", at: at(3), on: false, by: "admin" },
  ];
}

describe("ledger file and hash chain", () => {
  it("starts empty and answers ok for an empty chain", () => {
    const file = tempLedger();
    expect(readLedger(file)).toEqual([]);
    expect(verifyLedger([])).toEqual({ ok: true, entries: 0 });
  });

  it("appends events as linked, hashed lines and verifies them", () => {
    const file = tempLedger();
    const added = appendEvents(file, sampleEvents());
    expect(added).toHaveLength(6);
    expect(added[0].seq).toBe(1);
    expect(added[0].prev).toBe(GENESIS);
    expect(added[1].prev).toBe(added[0].hash);
    expect(added[2].prev).toBe(added[1].hash);
    expect(readLedger(file)).toEqual(added);
    expect(verifyLedger(readLedger(file))).toEqual({ ok: true, entries: 6 });

    // Adding more continues the same chain.
    const more = appendEvents(file, [
      { type: "approval_denied", id: "p2", at: at(4) },
    ]);
    expect(more[0].seq).toBe(7);
    expect(more[0].prev).toBe(added[5].hash);
    expect(verifyLedger(readLedger(file))).toEqual({ ok: true, entries: 7 });
  });

  it("produces the same hash whatever the key order of the event", () => {
    const a: LedgerEvent = { type: "approval_denied", id: "p2", at: at(4) };
    const b = { at: at(4), id: "p2", type: "approval_denied" } as LedgerEvent;
    expect(canonical(a)).toBe(canonical(b));
    expect(hashEntry(1, GENESIS, a)).toBe(hashEntry(1, GENESIS, b));
    expect(canonical({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
  });

  it("catches an edited amount, a changed line and a dropped line", () => {
    const file = tempLedger();
    appendEvents(file, sampleEvents());
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(6);

    // Edit the amount in the first request (keeping valid JSON).
    const edited = JSON.parse(lines[0]);
    edited.event.amount = "999999999";
    const editedEntries = readLedger(file).map((e, i) =>
      i === 0 ? edited : e,
    );
    expect(verifyLedger(editedEntries)).toMatchObject({
      ok: false,
      seq: 1,
    });
    if (!verifyLedger(editedEntries).ok) {
      expect(verifyLedger(editedEntries)).toMatchObject({
        problem: "was changed after it was written",
      });
    }

    // Change a hash on line 4 (valid JSON, wrong link for line 5).
    const entries = readLedger(file);
    entries[3] = { ...entries[3], hash: "f".repeat(64) };
    expect(verifyLedger(entries)).toMatchObject({ ok: false, seq: 4 });

    // Drop line 2: numbering and links break.
    const dropped = readLedger(file).filter((e) => e.seq !== 2);
    expect(verifyLedger(dropped)).toMatchObject({
      ok: false,
      seq: 3,
      problem: "expected entry 2",
    });
  });

  it("refuses a file with a line that is not JSON or not an entry", () => {
    const file = tempLedger();
    writeFileSync(file, "not json\n", "utf8");
    expect(() => readLedger(file)).toThrow(/line 1 is not valid JSON/);
    writeFileSync(file, '{"seq":1}\n', "utf8");
    expect(() => readLedger(file)).toThrow(/line 1 is not a ledger entry/);
  });
});

describe("replay, balances and expiry", () => {
  it("rebuilds requests, the freeze state, spend and pending from events", () => {
    const state = replay(appendEvents(tempLedger(), sampleEvents()));
    expect(state.frozen).toBe(false);
    expect(state.requests.get("p1")).toMatchObject({
      status: "settled",
      amount: 1_000_000n,
      txHash: "0xabc",
      simulated: true,
    });
    expect(state.requests.get("p2")).toMatchObject({
      status: "pending",
      amount: 3_000_000n,
      expiresAt: at(6),
    });
    expect(spentOn(state, "2026-12-15")).toBe(1_000_000n);
    expect(pendingOn(state, "2026-12-15")).toBe(3_000_000n);
    expect(spentOn(state, "2026-12-16")).toBe(0n);
    expect(dayOf(at(0))).toBe("2026-12-15");
  });

  it("applies each decision and outcome to the request", () => {
    const wrap = (events: LedgerEvent[]): LedgerEntry[] =>
      events.map((event, i) => ({ seq: i + 1, prev: "", hash: "", event }));
    const base: LedgerEvent[] = [
      { type: "payment_requested", id: "x", at: at(0), agent: "a", to: "0x1111111111111111111111111111111111111111", amount: "2000000", reason: "" },
    ];
    const denied = replay(
      wrap([
        ...base,
        { type: "payment_pending", id: "x", at: at(0), expiresAt: at(5) },
        { type: "approval_denied", id: "x", at: at(1) },
      ]),
    );
    expect(denied.requests.get("x")).toMatchObject({
      status: "denied",
      denyReason: "approval_denied",
    });
    expect(pendingOn(denied, "2026-12-15")).toBe(0n);
    expect(spentOn(denied, "2026-12-15")).toBe(0n);

    const expired = replay(
      wrap([
        ...base,
        { type: "payment_pending", id: "x", at: at(0), expiresAt: at(5) },
        { type: "approval_expired", id: "x", at: at(5) },
      ]),
    );
    expect(expired.requests.get("x")).toMatchObject({
      status: "expired",
      denyReason: "approval_expired",
    });

    const settled = replay(
      wrap([
        ...base,
        { type: "payment_pending", id: "x", at: at(0), expiresAt: at(5) },
        { type: "approval_approved", id: "x", at: at(1) },
        { type: "payment_settled", id: "x", at: at(1), txHash: "0x1", simulated: false },
      ]),
    );
    expect(settled.requests.get("x")).toMatchObject({
      status: "settled",
      approvedAt: at(1),
      txHash: "0x1",
    });

    const failed = replay(
      wrap([
        ...base,
        { type: "payment_failed", id: "x", at: at(1), error: "RPC down" },
      ]),
    );
    expect(failed.requests.get("x")).toMatchObject({
      status: "failed",
      denyReason: "payment_failed",
      denyMessage: "RPC down",
    });
    // A failed payment never counts as spent.
    expect(spentOn(failed, "2026-12-15")).toBe(0n);
  });
});
