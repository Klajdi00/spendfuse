// The guard's current state, rebuilt from the ledger by replaying every
// event in order. Nothing is stored twice: the ledger is the truth, so a
// restart loses nothing and a hand-edited ledger is caught by verification.

import type { LedgerEntry } from "./ledger.ts";

export type RequestStatus =
  | "requested"
  | "pending"
  | "settled"
  | "failed"
  | "denied"
  | "expired";

export type ViewStatus = "pending" | "settled" | "failed" | "denied" | "expired";

export interface RequestRecord {
  id: string;
  agent: string;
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
  /** Why it stopped: a rule, a person, expiry or a failed payment. */
  denyReason: string | null;
  denyMessage: string | null;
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
          denyReason: null,
          denyMessage: null,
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
        }
        break;
      }
      case "approval_approved": {
        const r = state.requests.get(event.id);
        if (r) r.approvedAt = event.at;
        break;
      }
      case "approval_denied": {
        const r = state.requests.get(event.id);
        if (r && r.status === "pending") {
          r.status = "denied";
          r.denyReason = "approval_denied";
          r.denyMessage = "A person denied this request.";
          r.decidedAt = event.at;
        }
        break;
      }
      case "approval_expired": {
        const r = state.requests.get(event.id);
        if (r && r.status === "pending") {
          r.status = "expired";
          r.denyReason = "approval_expired";
          r.denyMessage = "The approval window expired before a person decided.";
          r.decidedAt = event.at;
        }
        break;
      }
      case "payment_settled": {
        const r = state.requests.get(event.id);
        if (r) {
          r.status = "settled";
          r.txHash = event.txHash;
          r.simulated = event.simulated;
          r.settledAt = event.at;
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
        }
        break;
      }
    }
  }
  return state;
}

/** The UTC day of a timestamp ("2026-12-15T…" → "2026-12-15"). */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/** Settled payments requested on that UTC day. Failed ones don't count. */
export function spentOn(state: ReplayState, day: string): bigint {
  let total = 0n;
  for (const r of state.requests.values()) {
    if (r.status === "settled" && dayOf(r.requestedAt) === day) total += r.amount;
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

/** Pending requests whose approval window has closed, oldest first. */
export function expiredPending(state: ReplayState, nowIso: string): RequestRecord[] {
  return [...state.requests.values()]
    .filter((r) => r.status === "pending" && r.expiresAt !== null && r.expiresAt <= nowIso)
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}
