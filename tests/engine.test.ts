import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, keccak256, stringToHex } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { GuardEngine, GuardError } from "../src/engine.ts";
import { SPEND_VAULT_ABI } from "../src/vault.ts";
import { readLedger, verifyLedger } from "../src/ledger.ts";
import { type Payer, SimulationPayer } from "../src/payer.ts";
import { parsePolicy, type Policy } from "../src/policy.ts";

const ME = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0x1111111111111111111111111111111111111111";
const DENIED = "0x2222222222222222222222222222222222222222";

const policy = (over: Record<string, unknown> = {}): Policy =>
  parsePolicy({
    asset: {
      symbol: "USDC",
      address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      decimals: 6,
      chainId: 84532,
      network: "base-sepolia",
      explorerTx: "https://sepolia.basescan.org/tx/",
    },
    perTransactionMax: "5",
    dailyMax: "8",
    approvalAbove: "2",
    allowRecipients: [],
    denyRecipients: [],
    approvalExpirySeconds: 300,
    ...over,
  });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { policy?: Policy; payer?: Payer } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "spendfuse-engine-"));
  dirs.push(dir);
  const ledgerFile = join(dir, "ledger.jsonl");
  let clock = new Date("2026-12-15T10:00:00.000Z");
  const engine = new GuardEngine({
    ledgerFile,
    policy: options.policy ?? policy(),
    payer: options.payer ?? new SimulationPayer(),
    now: () => clock,
  });
  return {
    engine,
    ledgerFile,
    advance: (seconds: number) => {
      clock = new Date(clock.getTime() + seconds * 1000);
    },
  };
}

const ask = (
  engine: GuardEngine,
  amount: string,
  over: Partial<{ id: string; to: string; reason: string; agent: string }> = {},
) =>
  engine.requestPayment({
    to: over.to ?? ME,
    amount,
    id: over.id,
    reason: over.reason ?? "API call",
    agent: over.agent ?? "agent",
  });

describe("requestPayment", () => {
  it("pays automatically below the approval line, within the daily cap", async () => {
    const { engine, ledgerFile } = setup();
    const view = await ask(engine, "1");
    expect(view).toMatchObject({
      status: "settled",
      amount: "1",
      asset: "USDC",
      simulated: true,
      to: ME,
      agent: "agent",
      reason: "API call",
    });
    expect(view.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(view.id).toMatch(/^pay_[0-9a-f]{12}$/);

    const status = await engine.status();
    expect(status.spentToday).toBe("1");
    expect(status.pendingToday).toBe("0");
    expect(status.remainingToday).toBe("7");
    expect(status.ledger).toEqual({ entries: 2, verified: true, brokenAt: null });
    expect(readLedger(ledgerFile).map((e) => e.event.type)).toEqual([
      "payment_requested",
      "payment_settled",
    ]);
  });

  it("holds a payment above the approval line until a person approves it", async () => {
    const { engine } = setup();
    const pending = await ask(engine, "3", { reason: "GPU rental" });
    expect(pending.status).toBe("pending");
    expect(pending.expiresAt).toBe("2026-12-15T10:05:00.000Z");

    let status = await engine.status();
    expect(status.spentToday).toBe("0");
    expect(status.pendingToday).toBe("3");
    expect(status.remainingToday).toBe("5");
    expect(status.pendingCount).toBe(1);
    expect(status.pending[0].id).toBe(pending.id);

    const paid = await engine.decide(pending.id, "approve");
    expect(paid.status).toBe("settled");
    expect(paid.approvedAt).toBe("2026-12-15T10:00:00.000Z");

    status = await engine.status();
    expect(status.spentToday).toBe("3");
    expect(status.pendingToday).toBe("0");
    expect(status.remainingToday).toBe("5");
    expect(status.pendingCount).toBe(0);
  });

  it("denies the hard caps: per transaction, then daily (settled + pending)", async () => {
    const { engine } = setup();
    const overTx = await ask(engine, "6");
    expect(overTx).toMatchObject({ status: "denied", denyReason: "over_per_transaction_cap" });
    expect(overTx.denyMessage).toContain("per-transaction limit of 5 USDC");

    await ask(engine, "1"); // settled 1
    const first = await ask(engine, "3"); // pending 3 (committed 4)
    expect(first.status).toBe("pending");
    // 4 committed + 4.5 = 8.5 > 8: denied even though 4.5 <= per-tx 5.
    const overDay = await ask(engine, "4.5");
    expect(overDay).toMatchObject({ status: "denied", denyReason: "over_daily_cap" });
    expect(overDay.denyMessage).toContain("daily limit of 8 USDC");

    // 4 more fits exactly (4 + 4 = 8).
    const second = await ask(engine, "4");
    expect(second.status).toBe("pending");
    expect(await engine.decide(first.id, "approve")).toMatchObject({ status: "settled" });
    expect(await engine.decide(second.id, "approve")).toMatchObject({ status: "settled" });

    const status = await engine.status();
    expect(status.spentToday).toBe("8");
    expect(status.remainingToday).toBe("0");
    const tiny = await ask(engine, "0.5");
    expect(tiny).toMatchObject({ status: "denied", denyReason: "over_daily_cap" });
    // Denied attempts never count as spent.
    expect((await engine.status()).spentToday).toBe("8");
  });

  it("a denied pending request releases its share of the daily budget", async () => {
    const { engine } = setup();
    const pending = await ask(engine, "5", { reason: "expensive thing" });
    expect(pending.status).toBe("pending");
    expect((await engine.status()).remainingToday).toBe("3");
    const refused = await engine.decide(pending.id, "deny");
    expect(refused).toMatchObject({
      status: "denied",
      denyReason: "approval_denied",
      denyMessage: "A person denied this request.",
    });
    const status = await engine.status();
    expect(status.pendingToday).toBe("0");
    expect(status.remainingToday).toBe("8");
    await expect(engine.decide(pending.id, "deny")).rejects.toMatchObject({
      code: "not_pending",
      status: 409,
    });
  });

  it("expires a pending request after its window and releases the budget", async () => {
    const { engine, advance } = setup();
    const pending = await ask(engine, "3");
    expect(pending.status).toBe("pending");
    advance(299);
    expect((await engine.status()).pendingCount).toBe(1);
    advance(2);
    const status = await engine.status();
    expect(status.pendingCount).toBe(0);
    expect(status.pendingToday).toBe("0");
    expect(status.remainingToday).toBe("8");
    expect(await engine.getRequest(pending.id)).toMatchObject({
      status: "expired",
      denyReason: "approval_expired",
    });
    await expect(engine.decide(pending.id, "approve")).rejects.toMatchObject({
      code: "not_pending",
    });
  });

  it("cannot approve a pending request once its window has closed", async () => {
    const { engine, advance } = setup();
    const pending = await ask(engine, "3");
    advance(301);
    await expect(engine.decide(pending.id, "approve")).rejects.toMatchObject({
      code: "not_pending",
    });
  });
});

describe("kill switch", () => {
  it("freezes every payment and blocks approvals until turned off", async () => {
    const { engine } = setup();
    const pending = await ask(engine, "3");
    const frozen = await engine.setFreeze(true);
    expect(frozen.frozen).toBe(true);

    const denied = await ask(engine, "0.5");
    expect(denied).toMatchObject({ status: "denied", denyReason: "kill_switch" });

    await expect(engine.decide(pending.id, "approve")).rejects.toMatchObject({
      code: "frozen",
      status: 409,
    });
    // Still pending while frozen, and its budget is still reserved.
    expect((await engine.status()).pendingCount).toBe(1);

    await engine.setFreeze(false);
    expect(await engine.decide(pending.id, "approve")).toMatchObject({ status: "settled" });
    expect((await ask(engine, "0.5")).status).toBe("settled");
  });
});

describe("recipient lists", () => {
  it("enforces the deny list and a non-empty allowlist", async () => {
    const { engine } = setup({
      policy: policy({ allowRecipients: [ME], denyRecipients: [DENIED] }),
    });
    expect(await ask(engine, "1", { to: DENIED })).toMatchObject({
      status: "denied",
      denyReason: "recipient_denied",
    });
    expect(await ask(engine, "1", { to: OTHER })).toMatchObject({
      status: "denied",
      denyReason: "recipient_not_allowed",
    });
    expect((await ask(engine, "1", { to: ME.toLowerCase() })).status).toBe("settled");
  });
});

describe("idempotency and validation", () => {
  it("the same id returns the same request and never pays twice", async () => {
    const { engine } = setup();
    const first = await ask(engine, "1", { id: "order-42" });
    expect(first).toMatchObject({ id: "order-42", status: "settled" });
    const again = await ask(engine, "1", { id: "order-42" });
    expect(again).toEqual(first);
    expect((await engine.status()).spentToday).toBe("1");
    expect(await engine.getRequest("order-42")).toEqual(first);
  });

  it("a pending request asked again with the same id stays pending, not duplicated", async () => {
    const { engine } = setup();
    const first = await ask(engine, "3", { id: "rent-1" });
    expect(first.status).toBe("pending");
    const again = await ask(engine, "3", { id: "rent-1" });
    expect(again.id).toBe("rent-1");
    expect((await engine.status()).pendingCount).toBe(1);
  });

  it("reusing an id for a different payment is refused", async () => {
    const { engine } = setup();
    await ask(engine, "1", { id: "order-42" });
    await expect(ask(engine, "2", { id: "order-42" })).rejects.toMatchObject({
      code: "id_reused",
      status: 409,
    });
    await expect(ask(engine, "1", { id: "order-42", to: OTHER })).rejects.toMatchObject({
      code: "id_reused",
    });
    await expect(ask(engine, "1", { id: "order-42", agent: "other-agent" })).rejects.toMatchObject({
      code: "id_reused",
    });
  });

  it("refuses a bad address, a bad amount, a bad id or a reason that is too long", async () => {
    const { engine } = setup();
    await expect(ask(engine, "1", { to: "0x123" })).rejects.toBeInstanceOf(GuardError);
    await expect(ask(engine, "0")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(ask(engine, "1.1234567")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(ask(engine, "abc")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(ask(engine, "1", { id: "bad id!" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    const long = await ask(engine, "1", { reason: "x".repeat(500) });
    expect(long.reason).toHaveLength(280);
    // Nothing was appended for the refused calls.
    expect((await engine.status()).ledger.entries).toBe(2);
  });
});

describe("vault mode: wallet-signed owner approvals (no owner key in the guard)", () => {
  const VAULT = "0x9999999999999999999999999999999999999999";
  const GOOD_TX = `0x${"ab".repeat(32)}`;
  const WRONG_TX = `0x${"ef".repeat(32)}`;

  function vaultPayer(over: Partial<Payer> = {}) {
    const verified: Array<{ requestId: string; to: string; amount: bigint; txHash: string }> = [];
    const payer: Payer = {
      mode: "live",
      rail: "vault",
      network: "Base Sepolia",
      vaultAddress: VAULT,
      ownerConfigured: false,
      pay: async ({ requestId, to, amount }) => ({
        txHash: `0x${createHash("sha256").update(`pay:${requestId}:${to}:${amount}`).digest("hex")}`,
        simulated: false,
      }),
      payApproved: async () => {
        throw new Error(
          "This payment needs the owner's approval on-chain, but no owner key is configured on the guard (FUSE_VAULT_OWNER_KEY). Have the owner call SpendVault.ownerPay directly. Nothing was paid.",
        );
      },
      signX402: async () => {
        throw new Error("x402 is not available in vault mode");
      },
      verifyApprovedTx: async (instruction, txHash) => {
        verified.push({ ...instruction, txHash });
        return txHash === WRONG_TX
          ? {
              ok: false,
              reason:
                "That transaction does not contain the owner's payment for this request (no matching SpendVault Paid event with byOwner=true). Nothing was recorded.",
            }
          : { ok: true };
      },
      ...over,
    };
    return { payer, verified };
  }

  it("shows the vault, no owner key, and the exact ownerPay calldata on a pending request", async () => {
    const { payer } = vaultPayer();
    const { engine } = setup({ payer });
    const pending = await ask(engine, "3", { id: "approve-me" });
    expect(pending.status).toBe("pending");
    expect(pending.ownerPayData).toBe(
      encodeFunctionData({
        abi: SPEND_VAULT_ABI,
        functionName: "ownerPay",
        args: [ME as `0x${string}`, 3_000_000n, keccak256(stringToHex("approve-me"))],
      }),
    );
    const status = await engine.status();
    expect(status.vaultAddress).toBe(VAULT);
    expect(status.vaultOwnerKey).toBe(false);

    // A settled request and a plain simulation witness carry no calldata.
    const { engine: sim } = setup();
    const simPending = await ask(sim, "3");
    expect(simPending.ownerPayData).toBeNull();
    expect((await sim.status()).vaultOwnerKey).toBeNull();
    expect((await sim.status()).vaultAddress).toBeNull();
  });

  it("records a wallet-signed approval once the transaction is verified on-chain", async () => {
    const { payer, verified } = vaultPayer();
    const { engine, ledgerFile } = setup({ payer });
    const pending = await ask(engine, "3", { id: "wallet-1" });
    const settled = await engine.approveWithTxHash(pending.id, GOOD_TX);
    expect(settled).toMatchObject({
      status: "settled",
      txHash: GOOD_TX,
      simulated: false,
      denyReason: null,
    });
    expect(settled.ownerPayData).toBeNull();
    expect(verified).toEqual([
      { requestId: pending.id, to: ME, amount: 3_000_000n, txHash: GOOD_TX },
    ]);

    const status = await engine.status();
    expect(status.spentToday).toBe("3");
    expect(status.pendingCount).toBe(0);
    const events = readLedger(ledgerFile).map((e) => e.event);
    expect(events.map((e) => e.type)).toEqual([
      "payment_requested",
      "payment_pending",
      "approval_approved",
      "payment_settled",
    ]);
    expect(events[2]).toMatchObject({ type: "approval_approved", txHash: GOOD_TX });
    expect(events[3]).toMatchObject({ type: "payment_settled", txHash: GOOD_TX, simulated: false });
    expect(verifyLedger(readLedger(ledgerFile)).ok).toBe(true);

    await expect(engine.approveWithTxHash(pending.id, GOOD_TX)).rejects.toMatchObject({
      code: "not_pending",
      status: 409,
    });
  });

  it("refuses a transaction that is not this request's payment, and keeps the request pending", async () => {
    const { payer, verified } = vaultPayer();
    const { engine } = setup({ payer });
    const pending = await ask(engine, "3");
    await expect(engine.approveWithTxHash(pending.id, WRONG_TX)).rejects.toMatchObject({
      code: "tx_not_verified",
      status: 422,
    });
    expect((await engine.getRequest(pending.id))?.status).toBe("pending");
    expect(verified).toHaveLength(1);
    expect((await engine.status()).spentToday).toBe("0");
    // The right transaction still works afterwards.
    expect((await engine.approveWithTxHash(pending.id, GOOD_TX)).status).toBe("settled");
  });

  it("records an already-mined owner payment even if the guard's kill switch is on", async () => {
    const { payer } = vaultPayer();
    const { engine } = setup({ payer });
    const pending = await ask(engine, "3");
    await engine.setFreeze(true);
    // approve() (guard-signed) is blocked while frozen, but a mined wallet
    // payment is a fact on-chain and is recorded as settled.
    await expect(engine.decide(pending.id, "approve")).rejects.toMatchObject({ code: "frozen" });
    expect((await engine.approveWithTxHash(pending.id, GOOD_TX)).status).toBe("settled");
    expect((await engine.status()).spentToday).toBe("3");
  });

  it("validates the hash, the request and the mode", async () => {
    const { payer } = vaultPayer();
    const { engine } = setup({ payer });
    const pending = await ask(engine, "3");
    await expect(engine.approveWithTxHash(pending.id, "0x1234")).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(engine.approveWithTxHash(pending.id, 42)).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(engine.approveWithTxHash("nope", GOOD_TX)).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    const { engine: eoa } = setup();
    const p2 = await ask(eoa, "3");
    await expect(eoa.approveWithTxHash(p2.id, GOOD_TX)).rejects.toMatchObject({
      code: "not_supported",
      status: 400,
    });
  });

  it("without a payer-side verifier nothing is recorded", async () => {
    const { engine } = setup({ payer: vaultPayer({ verifyApprovedTx: undefined }).payer });
    const pending = await ask(engine, "3");
    await expect(engine.approveWithTxHash(pending.id, GOOD_TX)).rejects.toMatchObject({
      code: "not_supported",
      status: 400,
    });
  });
});

describe("payer failures and ledger verification", () => {
  it("records a failed payment without counting it as spent", async () => {
    const failing: Payer = {
      mode: "live",
      network: "test",
      pay: async () => {
        throw new Error("RPC down");
      },
      signX402: async () => {
        throw new Error("not used");
      },
    };
    const { engine } = setup({ payer: failing });
    const view = await ask(engine, "1");
    expect(view).toMatchObject({
      status: "failed",
      denyReason: "payment_failed",
      denyMessage: "RPC down",
      txHash: null,
    });
    const status = await engine.status();
    expect(status.spentToday).toBe("0");
    expect(status.remainingToday).toBe("8");
    expect(status.mode).toBe("live");
    // A new attempt is allowed (nothing was paid), and its new id works.
    expect((await ask(engine, "1", { id: "retry-1" })).status).toBe("failed");
  });

  it("keeps the hash chain valid after every kind of decision", async () => {
    const { engine, ledgerFile } = setup();
    await ask(engine, "1");
    const pending = await ask(engine, "3");
    await engine.decide(pending.id, "approve");
    const other = await ask(engine, "3");
    await engine.decide(other.id, "deny");
    await engine.setFreeze(true);
    await ask(engine, "0.5");
    await engine.setFreeze(false);
    const verify = verifyLedger(readLedger(ledgerFile));
    expect(verify).toEqual({ ok: true, entries: (await engine.status()).ledger.entries });
    expect((await engine.status()).ledger.verified).toBe(true);
  });
});
