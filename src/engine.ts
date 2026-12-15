// The guard engine: a small queue around the ledger, the policy and the
// payer. Every operation takes the lock, replays the ledger, expires stale
// approval requests, applies the policy, writes the outcome and only then
// moves money. One process, one ledger file, no hidden state.

import {
  appendEvents,
  type LedgerEvent,
  newRequestId,
  readLedger,
  type VerifyResult,
  verifyLedger,
} from "./ledger.ts";
import { formatAmount, parseAmount } from "./money.ts";
import type { Payer } from "./payer.ts";
import { evaluatePayment, isAddress, type Policy } from "./policy.ts";
import {
  dayOf,
  expiredPending,
  pendingOn,
  type ReplayState,
  type RequestRecord,
  replay,
  spentOn,
  type ViewStatus,
} from "./state.ts";

export class GuardError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "GuardError";
    this.code = code;
    this.status = status;
  }
}

export interface RequestView {
  id: string;
  status: ViewStatus;
  to: string;
  amount: string;
  asset: string;
  reason: string;
  agent: string;
  requestedAt: string;
  expiresAt: string | null;
  approvedAt: string | null;
  decidedAt: string | null;
  settledAt: string | null;
  txHash: string | null;
  simulated: boolean;
  denyReason: string | null;
  denyMessage: string | null;
}

export interface StatusView {
  mode: "simulation" | "live";
  network: string;
  frozen: boolean;
  asset: {
    symbol: string;
    address: string;
    decimals: number;
    chainId: number;
    explorerTx: string;
  };
  limits: {
    perTransactionMax: string;
    dailyMax: string;
    approvalAbove: string | null;
    perTransactionMaxBase: string;
    dailyMaxBase: string;
    approvalAboveBase: string | null;
  };
  day: string;
  spentToday: string;
  pendingToday: string;
  committedToday: string;
  remainingToday: string;
  pendingCount: number;
  allowRecipients: string[];
  denyRecipients: string[];
  ledger: { entries: number; verified: boolean; brokenAt: number | null };
  pending: RequestView[];
  recent: RequestView[];
}

export interface EngineOptions {
  ledgerFile: string;
  policy: Policy;
  payer: Payer;
  now?: () => Date;
}

export interface PaymentInput {
  id?: string;
  to: string;
  amount: string;
  reason?: string;
  /** Who is asking (from the bearer token), never from the request body. */
  agent: string;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class GuardEngine {
  private readonly ledgerFile: string;
  private readonly policy: Policy;
  private readonly payer: Payer;
  private readonly now: () => Date;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: EngineOptions) {
    this.ledgerFile = options.ledgerFile;
    this.policy = options.policy;
    this.payer = options.payer;
    this.now = options.now ?? (() => new Date());
  }

  /** One operation at a time, so two requests can never both pass a cap. */
  private lock<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Reads the ledger, replays it, and expires approval windows that closed. */
  private load(nowIso: string): ReplayState {
    let state = replay(readLedger(this.ledgerFile));
    const expired = expiredPending(state, nowIso);
    if (expired.length > 0) {
      appendEvents(
        this.ledgerFile,
        expired.map((r) => ({
          type: "approval_expired" as const,
          id: r.id,
          at: nowIso,
        })),
      );
      state = replay(readLedger(this.ledgerFile));
    }
    return state;
  }

  private view(record: RequestRecord): RequestView {
    const status: ViewStatus =
      record.status === "requested" ? "pending" : record.status;
    return {
      id: record.id,
      status,
      to: record.to,
      amount: formatAmount(record.amount, this.policy.asset.decimals),
      asset: this.policy.asset.symbol,
      reason: record.reason,
      agent: record.agent,
      requestedAt: record.requestedAt,
      expiresAt: record.expiresAt,
      approvedAt: record.approvedAt,
      decidedAt: record.decidedAt,
      settledAt: record.settledAt,
      txHash: record.txHash,
      simulated: record.simulated,
      denyReason: record.denyReason,
      denyMessage: record.denyMessage,
    };
  }

  private viewOf(state: ReplayState, id: string): RequestView {
    const record = state.requests.get(id);
    if (!record) throw new GuardError("not_found", `No payment request with id ${id}.`, 404);
    return this.view(record);
  }

  private async settle(
    id: string,
    to: string,
    amount: bigint,
    memo: string,
  ): Promise<void> {
    try {
      const result = await this.payer.pay({ requestId: id, to, amount, memo });
      appendEvents(this.ledgerFile, [
        {
          type: "payment_settled",
          id,
          at: this.now().toISOString(),
          txHash: result.txHash,
          simulated: result.simulated,
        },
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvents(this.ledgerFile, [
        {
          type: "payment_failed",
          id,
          at: this.now().toISOString(),
          error: message.slice(0, 400),
        },
      ]);
    }
  }

  /**
   * An agent asks to pay. Answers at once with the outcome: settled, waiting
   * for a person to approve, or denied with the rule that said no.
   * Asking again with the same id returns the same request, never pays twice.
   */
  async requestPayment(input: PaymentInput): Promise<RequestView> {
    const { decimals, symbol } = this.policy.asset;
    if (!isAddress(input.to)) {
      throw new GuardError(
        "invalid_request",
        "to must be a wallet address: 0x followed by 40 hex characters.",
      );
    }
    const amount = parseAmount(input.amount, decimals);
    if (amount === null) {
      throw new GuardError(
        "invalid_request",
        `amount must be a positive amount written as text, with at most ${decimals} decimal places (for example "1.50").`,
      );
    }
    let id: string;
    if (input.id !== undefined && input.id !== null && input.id !== "") {
      if (typeof input.id !== "string" || !REQUEST_ID.test(input.id)) {
        throw new GuardError(
          "invalid_request",
          "id must be 1 to 64 letters, digits, hyphens or underscores.",
        );
      }
      id = input.id;
    } else {
      id = newRequestId();
    }
    const reason =
      typeof input.reason === "string" ? input.reason.trim().slice(0, 280) : "";
    const agent = input.agent.trim().slice(0, 64) || "agent";

    return this.lock(async () => {
      const now = this.now();
      const at = now.toISOString();
      const state = this.load(at);

      const existing = state.requests.get(id);
      if (existing) {
        const same =
          existing.agent === agent &&
          existing.to.toLowerCase() === input.to.toLowerCase() &&
          existing.amount === amount;
        if (!same) {
          throw new GuardError(
            "id_reused",
            `Request id ${id} was already used for a different payment. Use a new id.`,
            409,
          );
        }
        return this.view(existing);
      }

      const day = dayOf(at);
      const decision = evaluatePayment(this.policy, input.to, amount, {
        frozen: state.frozen,
        spentToday: spentOn(state, day),
        pendingToday: pendingOn(state, day),
      });
      const requested: LedgerEvent = {
        type: "payment_requested",
        id,
        at,
        agent,
        to: input.to,
        amount: amount.toString(),
        reason,
      };

      if (decision.outcome === "deny") {
        appendEvents(this.ledgerFile, [
          requested,
          {
            type: "payment_denied",
            id,
            at,
            reason: decision.reason,
            message: decision.message,
          },
        ]);
        return this.viewOf(this.load(at), id);
      }

      if (decision.outcome === "approval_required") {
        const expiresAt = new Date(
          now.getTime() + this.policy.approvalExpirySeconds * 1000,
        ).toISOString();
        appendEvents(this.ledgerFile, [
          requested,
          { type: "payment_pending", id, at, expiresAt },
        ]);
        return this.viewOf(this.load(at), id);
      }

      // Allowed: record the request, then pay. The daily reservation is the
      // request itself (still "requested" while the payment is in flight).
      appendEvents(this.ledgerFile, [requested]);
      await this.settle(id, input.to, amount, reason);
      const after = this.load(this.now().toISOString());
      const view = this.viewOf(after, id);
      if (view.status === "failed") {
        // Kept as a failed request, with the payer's message for the person.
        return view;
      }
      return view;
    });
  }

  /** A person approves or denies a pending request. Approval pays it. */
  async decide(id: string, decision: "approve" | "deny"): Promise<RequestView> {
    return this.lock(async () => {
      const at = this.now().toISOString();
      const state = this.load(at);
      const record = state.requests.get(id);
      if (!record) {
        throw new GuardError("not_found", `No payment request with id ${id}.`, 404);
      }
      if (record.status !== "pending") {
        throw new GuardError(
          "not_pending",
          `This request is already ${record.status}; there is nothing to decide.`,
          409,
        );
      }
      if (decision === "deny") {
        appendEvents(this.ledgerFile, [{ type: "approval_denied", id, at }]);
        return this.viewOf(this.load(at), id);
      }
      if (state.frozen) {
        throw new GuardError(
          "frozen",
          "Spending is frozen. Turn the kill switch off before approving payments.",
          409,
        );
      }
      appendEvents(this.ledgerFile, [{ type: "approval_approved", id, at }]);
      await this.settle(id, record.to, record.amount, record.reason);
      return this.viewOf(this.load(this.now().toISOString()), id);
    });
  }

  /** The kill switch: frozen means no payment is signed until turned off. */
  async setFreeze(on: boolean, by = "admin"): Promise<StatusView> {
    return this.lock(() => {
      appendEvents(this.ledgerFile, [
        { type: "kill_switch", at: this.now().toISOString(), on, by },
      ]);
      return this.statusLocked();
    });
  }

  async status(): Promise<StatusView> {
    return this.lock(() => this.statusLocked());
  }

  private statusLocked(): StatusView {
    const at = this.now().toISOString();
    const state = this.load(at);
    const day = dayOf(at);
    const entries = readLedger(this.ledgerFile);
    const verify = verifyLedger(entries);
    const spent = spentOn(state, day);
    const pending = pendingOn(state, day);
    const committed = spent + pending;
    const remaining =
      this.policy.dailyMax > committed ? this.policy.dailyMax - committed : 0n;
    const records = [...state.requests.values()];
    const pendingList = records
      .filter((r) => r.status === "pending")
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
      .map((r) => this.view(r));
    const recent = [...records]
      .sort(
        (a, b) =>
          b.requestedAt.localeCompare(a.requestedAt) || b.id.localeCompare(a.id),
      )
      .slice(0, 50)
      .map((r) => this.view(r));
    const { decimals, symbol } = this.policy.asset;
    return {
      mode: this.payer.mode,
      network: this.policy.asset.network,
      frozen: state.frozen,
      asset: {
        symbol,
        address: this.policy.asset.address,
        decimals,
        chainId: this.policy.asset.chainId,
        explorerTx: this.policy.asset.explorerTx,
      },
      limits: {
        perTransactionMax: this.policy.text.perTransactionMax,
        dailyMax: this.policy.text.dailyMax,
        approvalAbove: this.policy.text.approvalAbove,
        perTransactionMaxBase: this.policy.perTransactionMax.toString(),
        dailyMaxBase: this.policy.dailyMax.toString(),
        approvalAboveBase: this.policy.approvalAbove === null ? null : this.policy.approvalAbove.toString(),
      },
      day,
      spentToday: formatAmount(spent, decimals),
      pendingToday: formatAmount(pending, decimals),
      committedToday: formatAmount(committed, decimals),
      remainingToday: formatAmount(remaining, decimals),
      pendingCount: pendingList.length,
      allowRecipients: [...this.policy.allowRecipients],
      denyRecipients: [...this.policy.denyRecipients],
      ledger: {
        entries: entries.length,
        verified: verify.ok,
        brokenAt: verify.ok ? null : verify.seq,
      },
      pending: pendingList,
      recent,
    };
  }

  async getRequest(id: string): Promise<RequestView | null> {
    return this.lock(() => {
      const state = this.load(this.now().toISOString());
      const record = state.requests.get(id);
      return record ? this.view(record) : null;
    });
  }

  async verify(): Promise<VerifyResult> {
    return verifyLedger(readLedger(this.ledgerFile));
  }
}
