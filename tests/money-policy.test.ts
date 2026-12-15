import { describe, expect, it } from "vitest";
import { formatAmount, parseAmount } from "../src/money.ts";
import {
  evaluatePayment,
  isAddress,
  parsePolicy,
  PolicyError,
  type Policy,
} from "../src/policy.ts";

const RECIPIENT = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0x1111111111111111111111111111111111111111";
const DENIED = "0x2222222222222222222222222222222222222222";

const rawPolicy = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});

const policy = (over: Record<string, unknown> = {}): Policy =>
  parsePolicy(rawPolicy(over));

const ctx = (over: Partial<{ frozen: boolean; spentToday: bigint; pendingToday: bigint }> = {}) => ({
  frozen: false,
  spentToday: 0n,
  pendingToday: 0n,
  ...over,
});

describe("money", () => {
  it("parses amounts exactly, as integer base units", () => {
    expect(parseAmount("1", 6)).toBe(1_000_000n);
    expect(parseAmount("12.5", 6)).toBe(12_500_000n);
    expect(parseAmount("0.000001", 6)).toBe(1n);
    expect(parseAmount(" 3.50 ", 6)).toBe(3_500_000n);
    expect(parseAmount("1", 0)).toBe(1n);
  });

  it("refuses zero, negatives, too many decimals, numbers and junk", () => {
    expect(parseAmount("0", 6)).toBeNull();
    expect(parseAmount("0.0000000", 6)).toBeNull();
    expect(parseAmount("-1", 6)).toBeNull();
    expect(parseAmount("1.1234567", 6)).toBeNull();
    expect(parseAmount("1.5", 0)).toBeNull();
    expect(parseAmount(1.5, 6)).toBeNull();
    expect(parseAmount("1e6", 6)).toBeNull();
    expect(parseAmount("1,000", 6)).toBeNull();
    expect(parseAmount("", 6)).toBeNull();
    expect(parseAmount(null, 6)).toBeNull();
  });

  it("formats base units without grouping, trimming zeros", () => {
    expect(formatAmount(1_000_000n, 6)).toBe("1");
    expect(formatAmount(12_500_000n, 6)).toBe("12.5");
    expect(formatAmount(1n, 6)).toBe("0.000001");
    expect(formatAmount(0n, 6)).toBe("0");
    expect(formatAmount(42n, 0)).toBe("42");
  });
});

describe("parsePolicy", () => {
  it("reads a good policy and keeps display text", () => {
    const p = policy();
    expect(p.perTransactionMax).toBe(5_000_000n);
    expect(p.dailyMax).toBe(20_000_000n);
    expect(p.approvalAbove).toBe(2_000_000n);
    expect(p.text).toEqual({
      perTransactionMax: "5",
      dailyMax: "20",
      approvalAbove: "2",
    });
    expect(p.approvalExpirySeconds).toBe(300);
    expect(isAddress(RECIPIENT)).toBe(true);
  });

  it("accepts no approval line (null) and default expiry", () => {
    const p = parsePolicy(
      rawPolicy({ approvalAbove: null, approvalExpirySeconds: undefined }),
    );
    expect(p.approvalAbove).toBeNull();
    expect(p.text.approvalAbove).toBeNull();
    expect(p.approvalExpirySeconds).toBe(300);
  });

  it("lower-cases and de-duplicates recipient lists", () => {
    const mixed = "0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B";
    const p = policy({
      allowRecipients: [RECIPIENT, RECIPIENT.toLowerCase()],
      denyRecipients: [mixed],
    });
    expect(p.allowRecipients).toEqual([RECIPIENT.toLowerCase()]);
    expect(p.denyRecipients).toEqual([mixed.toLowerCase()]);
  });

  it("explains what is wrong with a bad policy", () => {
    const bad = (over: Record<string, unknown>, pattern: RegExp) => {
      expect(() => policy(over)).toThrow(PolicyError);
      expect(() => policy(over)).toThrow(pattern);
    };
    bad({ perTransactionMax: "0" }, /perTransactionMax must be a positive amount/);
    bad({ perTransactionMax: 5 }, /as text/);
    bad({ dailyMax: "1.1234567" }, /dailyMax/);
    bad({ approvalAbove: "10" }, /approvalAbove cannot be above perTransactionMax/);
    bad({ allowRecipients: ["0x123"] }, /not a wallet address/);
    bad({ allowRecipients: [RECIPIENT], denyRecipients: [RECIPIENT] }, /both allowRecipients and denyRecipients/);
    bad({ approvalExpirySeconds: 5 }, /approvalExpirySeconds/);
    bad({ asset: { ...rawPolicy().asset, address: "nope" } }, /policy\.asset\.address/);
    bad({ asset: { ...rawPolicy().asset, decimals: 99 } }, /decimals/);
    bad({ asset: { ...rawPolicy().asset, chainId: 0 } }, /chainId/);
    bad({ asset: { ...rawPolicy().asset, explorerTx: "http://x" } }, /explorerTx/);
    expect(() => parsePolicy(null)).toThrow(PolicyError);
    expect(() => parsePolicy({})).toThrow(/asset is required/);
  });
});

describe("evaluatePayment", () => {
  it("allows a payment within the caps and under the approval line", () => {
    expect(evaluatePayment(policy(), RECIPIENT, 1_000_000n, ctx())).toEqual({
      outcome: "allow",
      reason: "within_limits",
    });
  });

  it("asks for a person's approval above the line, up to the hard caps", () => {
    expect(evaluatePayment(policy(), RECIPIENT, 3_000_000n, ctx())).toEqual({
      outcome: "approval_required",
      reason: "above_approval_threshold",
    });
    // Exactly on the line: no approval needed.
    expect(evaluatePayment(policy(), RECIPIENT, 2_000_000n, ctx()).outcome).toBe("allow");
  });

  it("denies when the kill switch is on, before anything else", () => {
    const d = evaluatePayment(policy(), RECIPIENT, 99_000_000n, ctx({ frozen: true }));
    expect(d).toMatchObject({ outcome: "deny", reason: "kill_switch" });
  });

  it("denies the deny list, then anything off a non-empty allowlist", () => {
    const p = policy({ allowRecipients: [RECIPIENT], denyRecipients: [DENIED] });
    expect(evaluatePayment(p, DENIED, 1_000_000n, ctx())).toMatchObject({
      outcome: "deny",
      reason: "recipient_denied",
    });
    expect(evaluatePayment(p, OTHER, 1_000_000n, ctx())).toMatchObject({
      outcome: "deny",
      reason: "recipient_not_allowed",
    });
    expect(evaluatePayment(p, RECIPIENT.toLowerCase(), 1_000_000n, ctx()).outcome).toBe("allow");
  });

  it("denies above the per-transaction cap, whatever the approval line", () => {
    const d = evaluatePayment(policy(), RECIPIENT, 5_000_001n, ctx());
    expect(d).toMatchObject({ outcome: "deny", reason: "over_per_transaction_cap" });
    if (d.outcome === "deny") {
      expect(d.message).toContain("above the per-transaction limit of 5 USDC");
    }
    expect(evaluatePayment(policy(), RECIPIENT, 5_000_000n, ctx()).outcome).toBe(
      "approval_required",
    );
  });

  it("counts settled and pending payments against the daily cap", () => {
    // 17 spent + 2 pending = 19 committed: 1 more fits, 1.5 does not.
    const near = ctx({ spentToday: 17_000_000n, pendingToday: 2_000_000n });
    expect(evaluatePayment(policy(), RECIPIENT, 1_000_000n, near).outcome).toBe("allow");
    const d = evaluatePayment(policy(), RECIPIENT, 1_500_000n, near);
    expect(d).toMatchObject({ outcome: "deny", reason: "over_daily_cap" });
    if (d.outcome === "deny") {
      expect(d.message).toContain("above the daily limit of 20 USDC");
      expect(d.message).toContain("17 spent, 2 waiting for approval");
    }
    // At the cap: even a tiny payment is refused.
    expect(
      evaluatePayment(policy(), RECIPIENT, 1n, ctx({ spentToday: 20_000_000n })),
    ).toMatchObject({ outcome: "deny", reason: "over_daily_cap" });
  });

  it("never asks for approval when there is no approval line", () => {
    const p = policy({ approvalAbove: null });
    expect(evaluatePayment(p, RECIPIENT, 4_000_000n, ctx()).outcome).toBe("allow");
  });
});
