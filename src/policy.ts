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

/** Limits for one named agent. Only stricter than the global ones; null: the global limit applies. */
export interface AgentLimits {
  perTransactionMax: bigint | null;
  dailyMax: bigint | null;
  hourlyMax: bigint | null;
  approvalAbove: bigint | null;
}

/**
 * Limits for one vendor. A vendor is a wallet address (the recipient of a
 * transfer, or the payTo of an x402 payment) or a web host (the site an x402
 * payment buys from).
 */
export interface VendorRule {
  /** Lower-case address (0x…) or host name. */
  key: string;
  kind: "address" | "host";
  /** A display name for reports, e.g. "Acme data". */
  label: string | null;
  perTransactionMax: bigint | null;
  dailyMax: bigint | null;
}

export interface Alerts {
  /** Notify when today's committed total crosses these percentages of dailyMax. */
  dailyPercent: number[];
  /** Notify when the last hour's committed total crosses this amount. */
  hourlyAbove: bigint | null;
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
  /** Most that may leave in any 60 minutes (settled + waiting); null: no hourly limit. */
  hourlyMax: bigint | null;
  /** The first payment to an address never paid before waits for a person. */
  newRecipientApproval: boolean;
  /** Above this, two different people must approve; null: one is enough. */
  twoApproversAbove: bigint | null;
  /** Per-agent limits, by agent name (from FUSE_AGENT_TOKENS). */
  agents: Record<string, AgentLimits>;
  /** Per-vendor limits. */
  vendors: VendorRule[];
  alerts: Alerts;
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
  | "over_daily_cap"
  | "over_hourly_cap"
  | "over_agent_per_transaction_cap"
  | "over_agent_daily_cap"
  | "over_agent_hourly_cap"
  | "over_vendor_per_transaction_cap"
  | "over_vendor_daily_cap";

export type Decision =
  | { outcome: "allow"; reason: "within_limits" }
  | { outcome: "approval_required"; reason: "above_approval_threshold" | "new_recipient" }
  | { outcome: "deny"; reason: DenyReason; message: string };

const AGENT_NAME = /^[A-Za-z0-9_-]{1,32}$/;
/** A name for an agent or a person: 1 to 32 letters, digits, - or _; "console" is reserved. */
export const isAgentName = (value: unknown): value is string =>
  typeof value === "string" && AGENT_NAME.test(value) && value !== "console";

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

function isHostName(value: string): boolean {
  return (
    value === "localhost" ||
    (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(value) && value.includes("."))
  );
}

function agentsField(
  value: unknown,
  decimals: number,
  global: { perTransactionMax: bigint; dailyMax: bigint },
): Record<string, AgentLimits> {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyError(
      'policy.agents must be an object of agent name to limits, e.g. { "research": { "dailyMax": "5" } }.',
    );
  }
  const out: Record<string, AgentLimits> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isAgentName(name)) {
      throw new PolicyError(
        `policy.agents: ${JSON.stringify(name)} is not a valid agent name (1 to 32 letters, digits, - or _; "console" is reserved).`,
      );
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new PolicyError(`policy.agents.${name} must be an object of limits.`);
    }
    const r = raw as Record<string, unknown>;
    for (const key of Object.keys(r)) {
      if (!["perTransactionMax", "dailyMax", "hourlyMax", "approvalAbove"].includes(key)) {
        throw new PolicyError(
          `policy.agents.${name}.${key} is not a known setting (perTransactionMax, dailyMax, hourlyMax, approvalAbove).`,
        );
      }
    }
    const limits: AgentLimits = {
      perTransactionMax: amountField(r.perTransactionMax, `agents.${name}.perTransactionMax`, decimals, true),
      dailyMax: amountField(r.dailyMax, `agents.${name}.dailyMax`, decimals, true),
      hourlyMax: amountField(r.hourlyMax, `agents.${name}.hourlyMax`, decimals, true),
      approvalAbove: amountField(r.approvalAbove, `agents.${name}.approvalAbove`, decimals, true),
    };
    if (limits.perTransactionMax !== null && limits.perTransactionMax > global.perTransactionMax) {
      throw new PolicyError(
        `policy.agents.${name}.perTransactionMax is above the global perTransactionMax: an agent's limits can only be stricter.`,
      );
    }
    if (limits.dailyMax !== null && limits.dailyMax > global.dailyMax) {
      throw new PolicyError(
        `policy.agents.${name}.dailyMax is above the global dailyMax: an agent's limits can only be stricter.`,
      );
    }
    out[name] = limits;
  }
  return out;
}

function vendorsField(value: unknown, decimals: number): VendorRule[] {
  if (value === null || value === undefined) return [];
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyError(
      'policy.vendors must be an object of address or host to limits, e.g. { "api.example.com": { "dailyMax": "3" } }.',
    );
  }
  const out: VendorRule[] = [];
  const seen = new Set<string>();
  for (const [rawKey, raw] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase();
    const kind = isAddress(key) ? "address" : isHostName(key) ? "host" : null;
    if (!kind) {
      throw new PolicyError(
        `policy.vendors: ${JSON.stringify(rawKey)} is neither a wallet address nor a host name.`,
      );
    }
    if (seen.has(key)) throw new PolicyError(`policy.vendors lists ${key} twice.`);
    seen.add(key);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new PolicyError(`policy.vendors.${rawKey} must be an object.`);
    }
    const r = raw as Record<string, unknown>;
    for (const k of Object.keys(r)) {
      if (!["name", "perTransactionMax", "dailyMax"].includes(k)) {
        throw new PolicyError(
          `policy.vendors.${rawKey}.${k} is not a known setting (name, perTransactionMax, dailyMax).`,
        );
      }
    }
    if (
      r.name !== undefined &&
      (typeof r.name !== "string" || r.name.trim().length === 0 || r.name.length > 80)
    ) {
      throw new PolicyError(`policy.vendors.${rawKey}.name must be text of 1 to 80 characters.`);
    }
    out.push({
      key,
      kind,
      label: typeof r.name === "string" ? r.name.trim() : null,
      perTransactionMax: amountField(r.perTransactionMax, `vendors.${rawKey}.perTransactionMax`, decimals, true),
      dailyMax: amountField(r.dailyMax, `vendors.${rawKey}.dailyMax`, decimals, true),
    });
  }
  return out;
}

function alertsField(value: unknown, decimals: number): Alerts {
  if (value === null || value === undefined) return { dailyPercent: [], hourlyAbove: null };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyError(
      'policy.alerts must be an object, e.g. { "dailyPercent": [50, 80], "hourlyAbove": "5" }.',
    );
  }
  const r = value as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!["dailyPercent", "hourlyAbove"].includes(k)) {
      throw new PolicyError(`policy.alerts.${k} is not a known setting (dailyPercent, hourlyAbove).`);
    }
  }
  let dailyPercent: number[] = [];
  if (r.dailyPercent !== undefined && r.dailyPercent !== null) {
    if (
      !Array.isArray(r.dailyPercent) ||
      r.dailyPercent.some((n) => typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 100)
    ) {
      throw new PolicyError("policy.alerts.dailyPercent must be a list of whole numbers from 1 to 100.");
    }
    dailyPercent = [...new Set(r.dailyPercent as number[])].sort((a, b) => a - b);
  }
  return {
    dailyPercent,
    hourlyAbove: amountField(r.hourlyAbove, "alerts.hourlyAbove", decimals, true),
  };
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

  const hourlyMax = amountField(raw.hourlyMax, "hourlyMax", decimals, true);
  if (raw.newRecipientApproval !== undefined && typeof raw.newRecipientApproval !== "boolean") {
    throw new PolicyError("policy.newRecipientApproval must be true or false.");
  }
  const newRecipientApproval = raw.newRecipientApproval === true;
  const twoApproversAbove = amountField(raw.twoApproversAbove, "twoApproversAbove", decimals, true);
  if (twoApproversAbove !== null) {
    if (approvalAbove === null) {
      throw new PolicyError(
        "policy.twoApproversAbove needs approvalAbove: without an approval line nobody is asked.",
      );
    }
    if (twoApproversAbove < approvalAbove) {
      throw new PolicyError("policy.twoApproversAbove cannot be below approvalAbove.");
    }
    if (twoApproversAbove > perTransactionMax) {
      throw new PolicyError(
        "policy.twoApproversAbove cannot be above perTransactionMax: no payment could ever reach it.",
      );
    }
  }
  const agents = agentsField(raw.agents, decimals, { perTransactionMax, dailyMax });
  const vendors = vendorsField(raw.vendors, decimals);
  const alerts = alertsField(raw.alerts, decimals);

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
    hourlyMax,
    newRecipientApproval,
    twoApproversAbove,
    agents,
    vendors,
    alerts,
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
  /** Settled + waiting in the last 60 minutes (needed when hourlyMax is set). */
  lastHour?: bigint;
  /** The asking agent's name and its own totals (needed for policy.agents). */
  agent?: string;
  agentToday?: bigint;
  agentLastHour?: bigint;
  /** Vendors this payment goes to, with today's settled + waiting total for each. */
  vendors?: Array<{ rule: VendorRule; today: bigint }>;
  /** True when this address was never paid before (needed for newRecipientApproval). */
  newRecipient?: boolean;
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
  const fmt = (v: bigint) => `${formatAmount(v, policy.asset.decimals)} ${symbol}`;
  const agentLimits = ctx.agent !== undefined ? policy.agents[ctx.agent] : undefined;
  if (agentLimits?.perTransactionMax != null && amount > agentLimits.perTransactionMax) {
    return {
      outcome: "deny",
      reason: "over_agent_per_transaction_cap",
      message: `A payment of ${fmt(amount)} is above ${ctx.agent}'s per-transaction limit of ${fmt(agentLimits.perTransactionMax)}.`,
    };
  }
  for (const v of ctx.vendors ?? []) {
    if (v.rule.perTransactionMax !== null && amount > v.rule.perTransactionMax) {
      return {
        outcome: "deny",
        reason: "over_vendor_per_transaction_cap",
        message: `A payment of ${fmt(amount)} is above the per-transaction limit of ${fmt(v.rule.perTransactionMax)} for ${v.rule.label ?? v.rule.key}.`,
      };
    }
  }
  const committed = ctx.spentToday + ctx.pendingToday;
  if (committed + amount > policy.dailyMax) {
    return {
      outcome: "deny",
      reason: "over_daily_cap",
      message: `This payment would bring today's total to ${formatAmount(committed + amount, policy.asset.decimals)} ${symbol}, above the daily limit of ${policy.text.dailyMax} ${symbol} (${formatAmount(ctx.spentToday, policy.asset.decimals)} spent, ${formatAmount(ctx.pendingToday, policy.asset.decimals)} waiting for approval).`,
    };
  }
  if (agentLimits?.dailyMax != null && (ctx.agentToday ?? 0n) + amount > agentLimits.dailyMax) {
    return {
      outcome: "deny",
      reason: "over_agent_daily_cap",
      message: `This payment would bring ${ctx.agent}'s total today to ${fmt((ctx.agentToday ?? 0n) + amount)}, above its daily limit of ${fmt(agentLimits.dailyMax)}.`,
    };
  }
  for (const v of ctx.vendors ?? []) {
    if (v.rule.dailyMax !== null && v.today + amount > v.rule.dailyMax) {
      return {
        outcome: "deny",
        reason: "over_vendor_daily_cap",
        message: `This payment would bring today's total for ${v.rule.label ?? v.rule.key} to ${fmt(v.today + amount)}, above its daily limit of ${fmt(v.rule.dailyMax)}.`,
      };
    }
  }
  if (policy.hourlyMax !== null && (ctx.lastHour ?? 0n) + amount > policy.hourlyMax) {
    return {
      outcome: "deny",
      reason: "over_hourly_cap",
      message: `This payment would bring the last hour's total to ${fmt((ctx.lastHour ?? 0n) + amount)}, above the hourly limit of ${fmt(policy.hourlyMax)}.`,
    };
  }
  if (agentLimits?.hourlyMax != null && (ctx.agentLastHour ?? 0n) + amount > agentLimits.hourlyMax) {
    return {
      outcome: "deny",
      reason: "over_agent_hourly_cap",
      message: `This payment would bring ${ctx.agent}'s last hour to ${fmt((ctx.agentLastHour ?? 0n) + amount)}, above its hourly limit of ${fmt(agentLimits.hourlyMax)}.`,
    };
  }
  if (policy.approvalAbove !== null && amount > policy.approvalAbove) {
    return { outcome: "approval_required", reason: "above_approval_threshold" };
  }
  if (agentLimits?.approvalAbove != null && amount > agentLimits.approvalAbove) {
    return { outcome: "approval_required", reason: "above_approval_threshold" };
  }
  if (policy.newRecipientApproval && ctx.newRecipient === true) {
    return { outcome: "approval_required", reason: "new_recipient" };
  }
  return { outcome: "allow", reason: "within_limits" };
}
