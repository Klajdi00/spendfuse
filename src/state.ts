// The guard's current state, rebuilt from the ledger by replaying every
// event in order. Nothing is stored twice: the ledger is the truth, so a
// restart loses nothing and a hand-edited ledger is caught by verification.

import type { LedgerEntry, X402RequestMeta } from "./ledger.ts";

export type RequestStatus =
  | "requested"
  | "pending"
  | "settled"
  | "failed"
  | "denied"
  | "expired";

export type ViewStatus = "pending" | "settled" | "failed" | "denied" | "expired";

export type Rail = "transfer" | "x402";

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export interface RequestRecord {
  id: string;
  agent: string;
  /** How the money leaves: a direct transfer, or an x402 payment to a resource. */
  rail: Rail;
  /** For x402: the URL the agent asked for. */
  url: string | null;
  /** For x402: what to re-fetch after an approval and for the stored result. */
  x402: X402RequestMeta | null;
  /** For x402: the host that asked for the payment (after redirects). The vendor, for limits and reports. */
  payHost: string | null;
  to: string;
  /** Base units. */
  amount: bigint;
  reason: string;
  requestedAt: string;
  status: RequestStatus;
  expiresAt: string | null;
  approvedAt: string | null;
  decidedAt: string | null;
  settledAt: string | null;
  txHash: string | null;
  simulated: boolean;
  /** A failed payment that still counts as spent (it may have moved). */
  counted: boolean;
  /** Why it stopped: a rule, a person, expiry or a failed payment. */
  denyReason: string | null;
  denyMessage: string | null;
  /** Agent-claimed task or project tag. */
  task: string | null;
  /** First approvals so far, when two people must approve. */
  votes: Array<{ by: string; at: string }>;
  /** Who gave the final approval or the denial (null in older ledgers). */
  decidedBy: string | null;
  /** Why it waits for a person: above the approval line, or a first payment to a new address. */
  pendingWhy: "above_approval_threshold" | "new_recipient" | null;
}

export interface ReplayState {
  frozen: boolean;
  requests: Map<string, RequestRecord>;
  lastSeq: number;
}

export function replay(entries: LedgerEntry[]): ReplayState {
  const state: ReplayState = { frozen: false, requests: new Map(), lastSeq: 0 };
  for (const { seq, event } of entries) {
    state.lastSeq = seq;
    switch (event.type) {
      case "kill_switch":
        state.frozen = event.on;
        break;
      case "payment_requested":
        state.requests.set(event.id, {
          id: event.id,
          agent: event.agent,
          rail: event.x402 ? "x402" : "transfer",
          url: event.x402 ? event.x402.url : null,
          x402: event.x402 ?? null,
          payHost: event.x402 ? (event.payHost ?? hostnameOf(event.x402.url)) : null,
          to: event.to,
          amount: BigInt(event.amount),
          reason: event.reason,
          requestedAt: event.at,
          status: "requested",
          expiresAt: null,
          approvedAt: null,
          decidedAt: null,
          settledAt: null,
          txHash: null,
          simulated: false,
          counted: false,
          denyReason: null,
          denyMessage: null,
          task: typeof event.task === "string" ? event.task : null,
          votes: [],
          decidedBy: null,
          pendingWhy: null,
        });
        break;
      case "payment_denied": {
        const r = state.requests.get(event.id);
        if (r) {
          r.status = "denied";
          r.denyReason = event.reason;
          r.denyMessage = event.message;
          r.decidedAt = event.at;
        }
        break;
      }
      case "payment_pending": {
        const r = state.requests.get(event.id);
        if (r) {
          r.status = "pending";
          r.expiresAt = event.expiresAt;
          r.pendingWhy = event.why ?? "above_approval_threshold";
        }
        break;
      }
      case "approval_approved": {
        const r = state.requests.get(event.id);
        if (r) {
          r.approvedAt = event.at;
          r.decidedBy = typeof event.by === "string" ? event.by : null;
        }
        break;
      }
      case "approval_vote": {
        const r = state.requests.get(event.id);
        if (r && r.status === "pending" && !r.votes.some((v) => v.by === event.by)) {
          r.votes.push({ by: event.by, at: event.at });
        }
        break;
      }
      case "approval_denied": {
        const r = state.requests.get(event.id);
        if (r && r.status === "pending") {
          r.status = "denied";
          r.denyReason = "approval_denied";
          r.denyMessage = "A person denied this request.";
          r.decidedAt = event.at;
          r.decidedBy = typeof event.by === "string" ? event.by : null;
        }
        break;
      }
      case "approval_expired": {
        const r = state.requests.get(event.id);
        if (r && r.status === "pending") markExpired(r, event.at);
        break;
      }
      case "payment_settled": {
        const r = state.requests.get(event.id);
        if (r) {
          r.status = "settled";
          r.txHash = event.txHash;
          r.simulated = event.simulated;
          r.settledAt = event.at;
          if (typeof event.amount === "string" && /^\d{1,78}$/.test(event.amount)) {
            r.amount = BigInt(event.amount);
          }
        }
        break;
      }
      case "payment_failed": {
        const r = state.requests.get(event.id);
        if (r) {
          r.status = "failed";
          r.denyReason = "payment_failed";
          r.denyMessage = event.error;
          r.settledAt = event.at;
          r.counted = event.counted === true;
        }
        break;
      }
    }
  }
  return state;
}

/** A pending request whose approval window closed. */
export function markExpired(r: RequestRecord, at: string): void {
  r.status = "expired";
  r.denyReason = "approval_expired";
  r.denyMessage = "The approval window expired before a person decided.";
  r.decidedAt = at;
}

/** The UTC day of a timestamp ("2026-12-15T…" → "2026-12-15"). */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Money that left (settled) or may have left (a failed x402 payment after
 * its authorization was sent), for requests made on that UTC day. Ordinary
 * failures (reverted transfer, refused x402 payment) don't count.
 */
export function spentOn(state: ReplayState, day: string): bigint {
  let total = 0n;
  for (const r of state.requests.values()) {
    if (dayOf(r.requestedAt) !== day) continue;
    if (r.status === "settled" || (r.status === "failed" && r.counted)) {
      total += r.amount;
    }
  }
  return total;
}

/** Payments waiting for approval that were requested on that UTC day. */
export function pendingOn(state: ReplayState, day: string): bigint {
  let total = 0n;
  for (const r of state.requests.values()) {
    if (r.status === "pending" && dayOf(r.requestedAt) === day) total += r.amount;
  }
  return total;
}

/** Money that left or may have left (see spentOn) plus money waiting for approval. */
function committedAmount(r: RequestRecord): bigint {
  if (r.status === "settled" || (r.status === "failed" && r.counted) || r.status === "pending") {
    return r.amount;
  }
  return 0n;
}

/** Settled + waiting today for the requests that match. */
export function committedOn(
  state: ReplayState,
  day: string,
  match: (r: RequestRecord) => boolean,
): bigint {
  let total = 0n;
  for (const r of state.requests.values()) {
    if (dayOf(r.requestedAt) === day && match(r)) total += committedAmount(r);
  }
  return total;
}

/** Settled + waiting for requests made after `sinceIso` (a rolling window). */
export function committedSince(
  state: ReplayState,
  sinceIso: string,
  match: (r: RequestRecord) => boolean = () => true,
): bigint {
  let total = 0n;
  for (const r of state.requests.values()) {
    if (r.requestedAt > sinceIso && match(r)) total += committedAmount(r);
  }
  return total;
}

/** True when no payment to this address ever settled. */
export function neverPaid(state: ReplayState, address: string): boolean {
  const lower = address.toLowerCase();
  for (const r of state.requests.values()) {
    if (r.status === "settled" && r.to.toLowerCase() === lower) return false;
  }
  return true;
}

/** Pending requests whose approval window has closed, oldest first. */
export function expiredPending(state: ReplayState, nowIso: string): RequestRecord[] {
  return [...state.requests.values()]
    .filter((r) => r.status === "pending" && r.expiresAt !== null && r.expiresAt <= nowIso)
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}
