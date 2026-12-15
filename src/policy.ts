// The spending policy: hard caps, allow/deny lists and when a person must
// approve. Parsed once at startup; evaluated as plain rules before any
// payment is signed. A prompt can't change it: only this file can.

import { formatAmount, parseAmount } from "./money.ts";

export class PolicyError extends Error {}

export interface Asset {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
  chainId: number;
  network: string;
  explorerTx: string;
}

export interface Policy {
  asset: Asset;
  /** Biggest single payment, in base units. */
  perTransactionMax: bigint;
  /** Most that may leave in one UTC day (settled + waiting for approval). */
  dailyMax: bigint;
  /** Above this, a person must approve; null: never (not recommended). */
  approvalAbove: bigint | null;
  /** Lower-case addresses. Empty: anyone not denied may be paid. */
  allowRecipients: string[];
  /** Lower-case addresses that are never paid, whatever else says. */
  denyRecipients: string[];
  /**
   * Host names the guard may fetch for x402 payments (lower-case). Empty:
   * any https host (and localhost for local tests).
   */
  allowHosts: string[];
  /** How long an approval request waits before it expires. */
  approvalExpirySeconds: number;
  /** The same numbers as written, for display. */
  text: {
    perTransactionMax: string;
    dailyMax: string;
    approvalAbove: string | null;
  };
}

export type DenyReason =
  | "kill_switch"
  | "recipient_denied"
  | "recipient_not_allowed"
  | "host_not_allowed"
  | "over_per_transaction_cap"
  | "over_daily_cap";

export type Decision =
  | { outcome: "allow"; reason: "within_limits" }
  | { outcome: "approval_required"; reason: "above_approval_threshold" }
  | { outcome: "deny"; reason: DenyReason; message: string };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const isAddress = (value: unknown): value is string =>
  typeof value === "string" && ADDRESS.test(value);

function amountField(
  value: unknown,
  name: string,
  decimals: number,
  optional = false,
): bigint | null {
  if (value === null || value === undefined) {
    if (optional) return null;
    throw new PolicyError(`policy.${name} is required (a positive amount, e.g. "5").`);
  }
  const parsed = parseAmount(value, decimals);
  if (parsed === null) {
    throw new PolicyError(
      `policy.${name} must be a positive amount with at most ${decimals} decimal places, as text (e.g. "5" or "2.50").`,
    );
  }
  return parsed;
}

function addressList(value: unknown, name: string): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new PolicyError(`policy.${name} must be a list of wallet addresses.`);
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isAddress(entry)) {
      throw new PolicyError(
        `policy.${name} holds something that is not a wallet address: ${JSON.stringify(entry)}.`,
      );
    }
    seen.add(entry.toLowerCase());
  }
  return [...seen];
}

function hostList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new PolicyError(
      'policy.allowHosts must be a list of host names (for example ["api.example.com"]).',
    );
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (
      typeof entry !== "string" ||
      !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(entry.trim())
    ) {
      throw new PolicyError(
        `policy.allowHosts holds something that is not a host name: ${JSON.stringify(entry)}.`,
      );
    }
    seen.add(entry.trim().toLowerCase());
  }
  return [...seen];
}

/** Reads and checks a policy file's JSON. Throws PolicyError with a plain reason. */
export function parsePolicy(json: unknown): Policy {
  if (!json || typeof json !== "object") {
    throw new PolicyError("The policy must be a JSON object.");
  }
  const raw = json as Record<string, unknown>;
  const assetRaw = raw.asset as Record<string, unknown> | undefined;
  if (!assetRaw || typeof assetRaw !== "object") {
    throw new PolicyError("policy.asset is required.");
  }
  const symbol = typeof assetRaw.symbol === "string" ? assetRaw.symbol.trim() : "";
  if (!/^[A-Za-z0-9]{1,12}$/.test(symbol)) {
    throw new PolicyError('policy.asset.symbol must be 1 to 12 letters or digits (e.g. "USDC").');
  }
  if (!isAddress(assetRaw.address)) {
    throw new PolicyError("policy.asset.address must be a token contract address (0x and 40 hex characters).");
  }
  const decimals = assetRaw.decimals;
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new PolicyError("policy.asset.decimals must be a whole number from 0 to 18.");
  }
  const chainId = assetRaw.chainId;
  if (typeof chainId !== "number" || !Number.isInteger(chainId) || chainId <= 0) {
    throw new PolicyError("policy.asset.chainId must be a chain id (84532 for Base Sepolia, 8453 for Base).");
  }
  const network = typeof assetRaw.network === "string" && assetRaw.network.trim() ? assetRaw.network.trim() : String(chainId);
  const explorerRaw = typeof assetRaw.explorerTx === "string" ? assetRaw.explorerTx.trim() : "";
  if (explorerRaw && !/^https:\/\//.test(explorerRaw)) {
    throw new PolicyError("policy.asset.explorerTx must start with https:// (or be left empty).");
  }

  const perTransactionMax = amountField(raw.perTransactionMax, "perTransactionMax", decimals)!;
  const dailyMax = amountField(raw.dailyMax, "dailyMax", decimals)!;
  const approvalAbove = amountField(raw.approvalAbove, "approvalAbove", decimals, true);
  if (approvalAbove !== null && approvalAbove > perTransactionMax) {
    throw new PolicyError("policy.approvalAbove cannot be above perTransactionMax: no payment could ever reach it.");
  }

  const allowRecipients = addressList(raw.allowRecipients, "allowRecipients");
  const denyRecipients = addressList(raw.denyRecipients, "denyRecipients");
  const allowHosts = hostList(raw.allowHosts);
  const both = allowRecipients.filter((a) => denyRecipients.includes(a));
  if (both.length > 0) {
    throw new PolicyError(`An address is in both allowRecipients and denyRecipients: ${both.join(", ")}.`);
  }

  let approvalExpirySeconds = 300;
  if (raw.approvalExpirySeconds !== undefined && raw.approvalExpirySeconds !== null) {
    const n = raw.approvalExpirySeconds;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 30 || n > 86_400) {
      throw new PolicyError("policy.approvalExpirySeconds must be a whole number from 30 to 86400.");
    }
    approvalExpirySeconds = n;
  }

  return {
    asset: {
      symbol,
      address: assetRaw.address as `0x${string}`,
      decimals,
      chainId,
      network,
      explorerTx: explorerRaw,
    },
    perTransactionMax,
    dailyMax,
    approvalAbove,
    allowRecipients,
    denyRecipients,
    allowHosts,
    approvalExpirySeconds,
    text: {
      perTransactionMax: formatAmount(perTransactionMax, decimals),
      dailyMax: formatAmount(dailyMax, decimals),
      approvalAbove:
        approvalAbove === null ? null : formatAmount(approvalAbove, decimals),
    },
  };
}

export interface EvalContext {
  frozen: boolean;
  /** Already settled today (UTC day of the request), base units. */
  spentToday: bigint;
  /** Waiting for approval today, base units. */
  pendingToday: bigint;
}

/**
 * The whole firewall in one pure function: hard caps are never overridable;
 * a person's approval can only be asked for amounts within them.
 */
export function evaluatePayment(
  policy: Policy,
  to: string,
  amount: bigint,
  ctx: EvalContext,
): Decision {
  const lower = to.toLowerCase();
  const symbol = policy.asset.symbol;
  if (ctx.frozen) {
    return {
      outcome: "deny",
      reason: "kill_switch",
      message: "Spending is frozen by the kill switch. Nothing can be paid until a person turns it back on.",
    };
  }
  if (policy.denyRecipients.includes(lower)) {
    return {
      outcome: "deny",
      reason: "recipient_denied",
      message: `${to} is on the deny list. It can never be paid.`,
    };
  }
  if (policy.allowRecipients.length > 0 && !policy.allowRecipients.includes(lower)) {
    return {
      outcome: "deny",
      reason: "recipient_not_allowed",
      message: `${to} is not on the allowlist. Add it to the policy to allow payments to it.`,
    };
  }
  if (amount > policy.perTransactionMax) {
    return {
      outcome: "deny",
      reason: "over_per_transaction_cap",
      message: `A payment of ${formatAmount(amount, policy.asset.decimals)} ${symbol} is above the per-transaction limit of ${policy.text.perTransactionMax} ${symbol}.`,
    };
  }
  const committed = ctx.spentToday + ctx.pendingToday;
  if (committed + amount > policy.dailyMax) {
    return {
      outcome: "deny",
      reason: "over_daily_cap",
      message: `This payment would bring today's total to ${formatAmount(committed + amount, policy.asset.decimals)} ${symbol}, above the daily limit of ${policy.text.dailyMax} ${symbol} (${formatAmount(ctx.spentToday, policy.asset.decimals)} spent, ${formatAmount(ctx.pendingToday, policy.asset.decimals)} waiting for approval).`,
    };
  }
  if (policy.approvalAbove !== null && amount > policy.approvalAbove) {
    return { outcome: "approval_required", reason: "above_approval_threshold" };
  }
  return { outcome: "allow", reason: "within_limits" };
}
