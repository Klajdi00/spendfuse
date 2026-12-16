// The guard engine: a small queue around the ledger, the policy and the
// payer. Every payment and approval takes the lock, replays the ledger,
// expires stale approval requests, applies the policy, writes the outcome
// and only then moves money. The kill switch and read-only views skip the
// queue. One process, one ledger file, no hidden state.
//
// Two rails use the same policy, approvals, caps, kill switch and ledger:
// - transfer: a direct ERC-20 transfer to a wallet address;
// - x402: the agent asks for a URL that answers HTTP 402; the guard pays
//   with an EIP-3009 authorization (exact scheme) and fetches the result.

import { dirname, join } from "node:path";
import { encodeFunctionData, keccak256, stringToHex } from "viem";
import {
  appendEvents,
  type LedgerEvent,
  newRequestId,
  readLedger,
  type VerifyResult,
  verifyLedger,
  type X402RequestMeta,
} from "./ledger.ts";
import { formatAmount, parseAmount } from "./money.ts";
import type { Payer } from "./payer.ts";
import {
  type Decision,
  type EvalContext,
  evaluatePayment,
  isAddress,
  type Policy,
} from "./policy.ts";
import {
  committedOn,
  committedSince,
  dayOf,
  expiredPending,
  markExpired,
  neverPaid,
  pendingOn,
  type ReplayState,
  type RequestRecord,
  replay,
  spentOn,
  type ViewStatus,
} from "./state.ts";
import {
  buildPaymentPayload,
  describeRequirements,
  encodeBase64Json,
  type Eip3009Domain,
  parseChallenge,
  parseSettlementResponse,
  pickX402Requirement,
  transactionHashOf,
  type X402Challenge,
  type X402Requirement,
  type X402Target,
} from "./x402.ts";
import { SPEND_VAULT_ABI } from "./vault.ts";
import { BlockedAddressError, sendOnce } from "./net-guard.ts";
import type { Notice } from "./notify.ts";
import {
  type HttpResult,
  readX402Response,
  saveX402Response,
} from "./x402-store.ts";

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

export type Rail = "transfer" | "x402";

export interface RequestView {
  id: string;
  status: ViewStatus;
  rail: Rail;
  /** For an x402 request: the URL the agent asked for. */
  url: string | null;
  /**
   * Vault mode only: a pending direct payment carries the exact calldata of
   * SpendVault.ownerPay(to, amount, ref) for the owner's wallet to sign.
   */
  ownerPayData: string | null;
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
  /** Agent-claimed task or project tag. */
  task: string | null;
  /** How many people must approve: 1, or 2 above policy.twoApproversAbove. */
  approvalsNeeded: number;
  /** First approvals so far (two-person approval). */
  approvals: Array<{ by: string; at: string }>;
  /** Who gave the final approval or denial, when known. */
  decidedBy: string | null;
  /** Why it waits (or waited) for a person. */
  pendingWhy: "above_approval_threshold" | "new_recipient" | null;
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
  allowHosts: string[];
  /** Set in vault mode: the SpendVault contract holding the funds (limits enforced on-chain). */
  vaultAddress: string | null;
  /** Vault mode: true when the guard itself holds an owner key (demo convenience). */
  vaultOwnerKey: boolean | null;
  /** Set when the view is an agent's own: its name and its own limits and totals. */
  agent: {
    name: string;
    spentToday: string;
    pendingToday: string;
    limits: {
      perTransactionMax: string | null;
      dailyMax: string | null;
      hourlyMax: string | null;
      approvalAbove: string | null;
    };
  } | null;
  hourlyMax: string | null;
  twoApproversAbove: string | null;
  newRecipientApproval: boolean;
  ledger: { entries: number; verified: boolean; brokenAt: number | null };
  pending: RequestView[];
  recent: RequestView[];
}

export interface EngineOptions {
  ledgerFile: string;
  policy: Policy;
  payer: Payer;
  now?: () => Date;
  /** Where x402 results are kept. Default: a folder beside the ledger. */
  x402Dir?: string;
  /**
   * When true, the x402 rail may fetch private and local network addresses
   * (and plain http:// on localhost). Default false: only the public
   * internet. Simulation mode and local tests turn it on.
   */
  allowPrivateNetwork?: boolean;
  /**
   * Called after something a person should know about (a payment waiting,
   * a denial, an alert, the kill switch). Must not block: the engine never
   * waits for it.
   */
  onNotice?: (notice: Notice) => void;
}

export interface PaymentInput {
  id?: string;
  to: string;
  amount: string;
  reason?: string;
  /** Who is asking (from the bearer token), never from the request body. */
  agent: string;
  /** Agent-claimed task or project tag (80 characters at most). */
  task?: unknown;
}

export interface X402FetchInput {
  url: unknown;
  method?: unknown;
  body?: unknown;
  id?: unknown;
  reason?: unknown;
  agent: string;
  task?: unknown;
}

export interface X402FetchResult {
  /** null when the resource answered without asking for payment. */
  payment: RequestView | null;
  /** The resource's answer: always for an immediate success or a free resource; null while pending or after a failure. */
  http: HttpResult | null;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_RESOURCE_BODY_CHARS = 200_000;
const MAX_REQUEST_BODY_CHARS = 64_000;
const RESOURCE_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const KILL_SWITCH_STOP =
  "Stopped by the kill switch before any money moved. Nothing was paid.";

/** True for a URL the x402 rail may fetch at all (scheme, no credentials). */
function urlShapeOk(url: URL, allowPrivateNetwork: boolean): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return (
    allowPrivateNetwork &&
    url.protocol === "http:" &&
    LOCAL_HOSTS.has(url.hostname.toLowerCase())
  );
}

/** The agent's task or project tag: optional text, 80 characters at most. */
function parseTask(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new GuardError("invalid_request", "task must be text (80 characters at most).");
  }
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (flat.length === 0) return null;
  if (flat.length > 80) {
    throw new GuardError("invalid_request", "task must be 80 characters at most.");
  }
  return flat;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function parseX402Target(input: X402FetchInput, allowPrivateNetwork: boolean): X402Target {
  if (typeof input.url !== "string") {
    throw new GuardError("invalid_request", "url must be a string.");
  }
  const raw = input.url.trim();
  if (raw.length === 0 || raw.length > 2048) {
    throw new GuardError("invalid_request", "url must be 1 to 2048 characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new GuardError(
      "invalid_request",
      "url must be a full http(s) URL, for example https://api.example.com/data.",
    );
  }
  if (parsed.username || parsed.password) {
    throw new GuardError("invalid_request", "url must not carry a user name or password.");
  }
  if (!urlShapeOk(parsed, allowPrivateNetwork)) {
    throw new GuardError(
      "invalid_request",
      allowPrivateNetwork
        ? "url must use https:// (http:// is allowed only for localhost)."
        : "url must use https://.",
    );
  }
  const methodRaw =
    input.method === undefined || input.method === null || input.method === ""
      ? "GET"
      : input.method;
  if (methodRaw !== "GET" && methodRaw !== "POST") {
    throw new GuardError("invalid_request", 'method must be "GET" or "POST".');
  }
  let body: string | undefined;
  if (input.body !== undefined && input.body !== null) {
    body = typeof input.body === "string" ? input.body : JSON.stringify(input.body);
    if (body.length > MAX_REQUEST_BODY_CHARS) {
      throw new GuardError("invalid_request", "body is too large (64 KB at most).");
    }
  }
  if (methodRaw === "GET" && body !== undefined && body.length > 0) {
    throw new GuardError("invalid_request", "A GET request cannot have a body; use POST.");
  }
  return {
    url: parsed.toString(),
    method: methodRaw,
    ...(methodRaw === "POST" && body !== undefined ? { body } : {}),
  };
}

interface FetchedResponse {
  status: number;
  /** Where the answer finally came from, after redirects, and how it was asked. */
  url: string;
  method: "GET" | "POST";
  body?: string;
  headers: Headers;
  text: string;
  contentType: string | null;
  truncated: boolean;
}

type FetchOutcome =
  | { ok: true; response: FetchedResponse }
  /** blocked: the guard refused to connect (policy or private network); nothing was sent there. */
  | { ok: false; message: string; blocked?: boolean };

/** The request that reached the resource, to send again with a payment. */
function finalTarget(response: FetchedResponse): X402Target {
  return {
    url: response.url,
    method: response.method,
    ...(response.method === "POST" && response.body !== undefined ? { body: response.body } : {}),
  };
}

function toHttpResult(response: FetchedResponse): HttpResult {
  return {
    status: response.status,
    contentType: response.contentType,
    body: response.text,
    truncated: response.truncated,
  };
}

/** An x402 payment that stopped: `counted` when the money may have moved anyway. */
class X402PaymentError extends Error {
  readonly counted: boolean;
  constructor(message: string, counted: boolean) {
    super(message);
    this.name = "X402PaymentError";
    this.counted = counted;
  }
}

export class GuardEngine {
  private readonly ledgerFile: string;
  private readonly policy: Policy;
  private readonly payer: Payer;
  private readonly now: () => Date;
  private readonly x402Dir: string;
  private readonly allowPrivateNetwork: boolean;
  private readonly onNotice: ((notice: Notice) => void) | null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: EngineOptions) {
    this.ledgerFile = options.ledgerFile;
    this.policy = options.policy;
    this.payer = options.payer;
    this.now = options.now ?? (() => new Date());
    this.x402Dir = options.x402Dir ?? join(dirname(options.ledgerFile), "x402-responses");
    this.allowPrivateNetwork = options.allowPrivateNetwork ?? false;
    this.onNotice = options.onNotice ?? null;
  }

  /** Hands a notice to the notifier without ever waiting for it or failing a payment. */
  private notify(notice: Notice): void {
    if (!this.onNotice) return;
    try {
      this.onNotice(notice);
    } catch {
      // A notifier problem must never affect a payment.
    }
  }

  private approvalsNeeded(amount: bigint): number {
    const two = this.policy.twoApproversAbove;
    return two !== null && amount > two ? 2 : 1;
  }

  /** Everything evaluatePayment needs about today, this hour, this agent and these vendors. */
  private contextFor(
    state: ReplayState,
    at: string,
    agent: string,
    to: string,
    host: string | null,
  ): EvalContext {
    const day = dayOf(at);
    const hourAgo = new Date(new Date(at).getTime() - 3_600_000).toISOString();
    const lowerTo = to.toLowerCase();
    const vendors = this.policy.vendors
      .filter((v) => (v.kind === "address" ? v.key === lowerTo : host !== null && v.key === host))
      .map((rule) => ({
        rule,
        today: committedOn(state, day, (r) =>
          rule.kind === "address"
            ? r.to.toLowerCase() === rule.key
            : r.payHost !== null && r.payHost === rule.key,
        ),
      }));
    return {
      frozen: state.frozen,
      spentToday: spentOn(state, day),
      pendingToday: pendingOn(state, day),
      lastHour: committedSince(state, hourAgo),
      agent,
      agentToday: committedOn(state, day, (r) => r.agent === agent),
      agentLastHour: committedSince(state, hourAgo, (r) => r.agent === agent),
      vendors,
      newRecipient: neverPaid(state, to),
    };
  }

  /** Alerts about spending pace: crossing a share of the daily cap, or the hourly alert line. */
  private paceAlerts(before: EvalContext, amount: bigint, id: string): void {
    const dailyMax = this.policy.dailyMax;
    const { decimals, symbol } = this.policy.asset;
    const committedBefore = before.spentToday + before.pendingToday;
    const committedAfter = committedBefore + amount;
    for (const pct of this.policy.alerts.dailyPercent) {
      const line = (dailyMax * BigInt(pct)) / 100n;
      if (committedBefore < line && committedAfter >= line) {
        this.notify({
          kind: "daily_threshold",
          id,
          text: `Today's spending reached ${pct}% of the daily limit: ${formatAmount(committedAfter, decimals)} of ${formatAmount(dailyMax, decimals)} ${symbol} (settled + waiting).`,
        });
      }
    }
    const hourly = this.policy.alerts.hourlyAbove;
    const lastHour = before.lastHour ?? 0n;
    if (hourly !== null && lastHour <= hourly && lastHour + amount > hourly) {
      this.notify({
        kind: "spending_spike",
        id,
        text: `Spending spike: ${formatAmount(lastHour + amount, decimals)} ${symbol} in the last hour, above the alert line of ${formatAmount(hourly, decimals)} ${symbol}.`,
      });
    }
  }

  private noticeFor(
    decision: Decision,
    view: RequestView,
  ): void {
    const who = view.task ? `${view.agent} (task: ${view.task})` : view.agent;
    const what = `${view.amount} ${view.asset} to ${view.rail === "x402" && view.url ? `${view.url} (${view.to})` : view.to}`;
    if (decision.outcome === "deny") {
      this.notify({
        kind: "payment_denied",
        id: view.id,
        text: `Denied: ${who} asked to pay ${what}. ${decision.message}`,
        reason: view.reason,
      });
    } else if (decision.outcome === "approval_required") {
      const why =
        decision.reason === "new_recipient"
          ? "first payment to this address"
          : view.approvalsNeeded === 2
            ? "above the two-person approval line"
            : "above the approval line";
      this.notify({
        kind: "approval_needed",
        id: view.id,
        text: `Waiting for approval (${why}): ${who} asks to pay ${what}. ${view.approvalsNeeded === 2 ? "Two different people must approve. " : ""}Expires ${view.expiresAt ?? "soon"}.`,
        reason: view.reason,
      });
    }
  }

  /**
   * Is the kill switch on right now? Read straight from the ledger, so a
   * payment that waited on the network sees a switch flipped meanwhile.
   */
  private frozenNow(): boolean {
    return replay(readLedger(this.ledgerFile)).frozen;
  }

  /**
   * One operation at a time, so two requests can never both pass a cap.
   * Only payments and approvals queue here: the kill switch and the read-only
   * views never wait behind a payment that is waiting on the network. Every
   * ledger write is synchronous, so they cannot interleave inside a write.
   */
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

  /**
   * The state for the views that skip the queue (status, one request, the
   * kill switch's answer): a pure read. Closed approval windows are shown as
   * expired but not written; only queued operations write them, so a view
   * can never expire a request whose approved payment is in flight.
   */
  private peek(nowIso: string): ReplayState {
    const state = replay(readLedger(this.ledgerFile));
    for (const r of expiredPending(state, nowIso)) {
      if (r.approvedAt === null) markExpired(r, nowIso);
    }
    return state;
  }

  private view(record: RequestRecord): RequestView {
    const status: ViewStatus =
      record.status === "requested" ? "pending" : record.status;
    const approvalsNeeded = this.approvalsNeeded(record.amount);
    const ownerPayData =
      this.payer.rail === "vault" &&
      record.rail === "transfer" &&
      record.status === "pending" &&
      // Two-person approval: the owner's wallet signature is the second
      // approval, so the calldata appears only after a first person approved.
      (approvalsNeeded === 1 || record.votes.length >= 1)
        ? encodeFunctionData({
            abi: SPEND_VAULT_ABI,
            functionName: "ownerPay",
            args: [
              record.to as `0x${string}`,
              record.amount,
              keccak256(stringToHex(record.id)),
            ],
          })
        : null;
    return {
      id: record.id,
      status,
      rail: record.rail,
      url: record.url,
      ownerPayData,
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
      task: record.task,
      approvalsNeeded,
      approvals: record.votes.map((v) => ({ ...v })),
      decidedBy: record.decidedBy,
      pendingWhy: record.pendingWhy,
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
    /** True when a person approved it: vault mode pays from the owner key (ownerPay). */
    approved: boolean,
  ): Promise<void> {
    try {
      if (this.frozenNow()) throw new Error(KILL_SWITCH_STOP);
      const instruction = { requestId: id, to, amount, memo };
      const result =
        approved && this.payer.payApproved
          ? await this.payer.payApproved(instruction)
          : await this.payer.pay(instruction);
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
          counted: false,
        },
      ]);
    }
  }

  /**
   * An agent asks to pay a wallet address. Answers with the outcome:
   * settled, waiting for a person to approve, or denied with the rule that
   * said no. Asking again with the same id returns the same request, never
   * pays twice.
   */
  async requestPayment(input: PaymentInput): Promise<RequestView> {
    const { decimals } = this.policy.asset;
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
    const task = parseTask(input.task);

    return this.lock(async () => {
      const now = this.now();
      const at = now.toISOString();
      const state = this.load(at);

      const existing = state.requests.get(id);
      if (existing) {
        const same =
          existing.rail === "transfer" &&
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

      const ctx = this.contextFor(state, at, agent, input.to, null);
      const decision = evaluatePayment(this.policy, input.to, amount, ctx);
      const requested: LedgerEvent = {
        type: "payment_requested",
        id,
        at,
        agent,
        to: input.to,
        amount: amount.toString(),
        reason,
        ...(task !== null ? { task } : {}),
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
        const view = this.viewOf(this.load(at), id);
        this.noticeFor(decision, view);
        return view;
      }

      if (decision.outcome === "approval_required") {
        const expiresAt = new Date(
          now.getTime() + this.policy.approvalExpirySeconds * 1000,
        ).toISOString();
        appendEvents(this.ledgerFile, [
          requested,
          { type: "payment_pending", id, at, expiresAt, why: decision.reason },
        ]);
        const view = this.viewOf(this.load(at), id);
        this.paceAlerts(ctx, amount, id);
        this.noticeFor(decision, view);
        return view;
      }

      // Allowed: record the request, then pay.
      appendEvents(this.ledgerFile, [requested]);
      this.paceAlerts(ctx, amount, id);
      await this.settle(id, input.to, amount, reason, false);
      return this.viewOf(this.load(this.now().toISOString()), id);
    });
  }

  // ---------------------------------------------------------------- x402 --

  private hostAllowed(url: string): boolean {
    if (this.policy.allowHosts.length === 0) return true;
    return this.policy.allowHosts.includes(hostOf(url));
  }

  /**
   * Fetches the agent's URL. Redirects are followed one hop at a time and
   * every hop is checked again: https only, the policy's allowHosts, and
   * (unless allowed) no private or local network address. A request that
   * carries a payment signature never follows a redirect to another origin,
   * so the signature only goes to the server that asked for it.
   */
  private async fetchTarget(
    target: X402Target,
    paymentHeader: string | null,
  ): Promise<FetchOutcome> {
    const baseHeaders: Record<string, string> = {
      Accept: "application/json, text/plain;q=0.9, */*;q=0.8",
      "Accept-Encoding": "identity",
      "User-Agent": "SpendFuse/0.1 (x402 guard)",
    };
    if (paymentHeader) baseHeaders["PAYMENT-SIGNATURE"] = paymentHeader;
    const signal = AbortSignal.timeout(RESOURCE_TIMEOUT_MS);
    const origin = new URL(target.url).origin;
    let url = new URL(target.url);
    let method = target.method;
    let body = target.method === "POST" ? (target.body ?? "") : undefined;
    try {
      for (let hop = 0; ; hop++) {
        if (!urlShapeOk(url, this.allowPrivateNetwork)) {
          return {
            ok: false,
            blocked: true,
            message: `The resource redirected to ${url.protocol}//${url.host}, which the guard does not fetch (https only).`,
          };
        }
        if (!this.hostAllowed(url.toString())) {
          return {
            ok: false,
            blocked: true,
            message: `The resource redirected to ${url.hostname}, which is not in the policy's allowHosts.`,
          };
        }
        const headers = { ...baseHeaders };
        if (method === "POST") headers["Content-Type"] = "application/json";
        const res = await sendOnce(url, {
          method,
          headers,
          body: method === "POST" ? body : undefined,
          signal,
          maxChars: MAX_RESOURCE_BODY_CHARS,
          allowPrivateNetwork: this.allowPrivateNetwork,
        });
        const redirect = [301, 302, 303, 307, 308].includes(res.status) && res.location;
        if (!redirect) {
          return {
            ok: true,
            response: {
              status: res.status,
              url: url.toString(),
              method,
              ...(method === "POST" && body !== undefined ? { body } : {}),
              headers: res.headers,
              text: res.text,
              contentType: res.headers.get("content-type"),
              truncated: res.truncated,
            },
          };
        }
        if (hop >= MAX_REDIRECTS) {
          return { ok: false, message: "The resource redirected too many times." };
        }
        let next: URL;
        try {
          next = new URL(res.location as string, url);
        } catch {
          return { ok: false, message: "The resource redirected to an invalid address." };
        }
        if (paymentHeader && next.origin !== origin) {
          return {
            ok: false,
            message: `After the payment was signed, the resource redirected to another site (${next.host}); the guard did not follow it.`,
          };
        }
        // Like browsers: 303 always, and 301/302 after a POST, continue as a GET.
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        url = next;
      }
    } catch (error) {
      if (error instanceof BlockedAddressError) {
        return { ok: false, blocked: true, message: error.message };
      }
      const timeout =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      return {
        ok: false,
        message: timeout
          ? "The resource took too long to answer."
          : "The resource could not be reached.",
      };
    }
  }

  /**
   * Signs an EIP-3009 authorization for `amount` to the requirement's payTo,
   * retries the request with PAYMENT-SIGNATURE and records the outcome.
   * Returns the resource's answer on success; appends payment_failed and
   * returns null otherwise.
   */
  private async payX402(
    id: string,
    target: X402Target,
    challenge: X402Challenge,
    requirement: X402Requirement,
    domain: Eip3009Domain,
    amount: bigint,
  ): Promise<HttpResult | null> {
    try {
      if (this.frozenNow()) throw new X402PaymentError(KILL_SWITCH_STOP, false);
      const nowSec = Math.floor(this.now().getTime() / 1000);
      const maxTimeout =
        typeof requirement.maxTimeoutSeconds === "number"
          ? Math.max(1, Math.min(Math.floor(requirement.maxTimeoutSeconds), 3600))
          : 60;
      const signed = await this.payer.signX402({
        chainId: this.policy.asset.chainId,
        asset: this.policy.asset.address,
        domain,
        to: requirement.payTo as `0x${string}`,
        amount,
        validAfter: nowSec - 30,
        validBefore: nowSec + maxTimeout,
      });
      const header = encodeBase64Json(buildPaymentPayload(challenge, requirement, signed));
      // Last look at the kill switch: past this line the signature leaves the guard.
      if (this.frozenNow()) throw new X402PaymentError(KILL_SWITCH_STOP, false);
      const paid = await this.fetchTarget(target, header);
      if (!paid.ok) {
        throw new X402PaymentError(
          `The resource could not be reached after the payment was signed; it may or may not settle. Check with the provider. ${paid.message}`,
          true,
        );
      }
      const res = paid.response;
      if (res.status >= 200 && res.status < 300) {
        const settlement = parseSettlementResponse(res.headers.get("payment-response"));
        if (settlement && settlement.success === false) {
          throw new X402PaymentError(
            `The resource server refused the payment (${settlement.errorReason ?? "settlement failed"}${settlement.errorMessage ? `: ${settlement.errorMessage}` : ""}).`,
            false,
          );
        }
        const http = toHttpResult(res);
        saveX402Response(this.x402Dir, id, http);
        appendEvents(this.ledgerFile, [
          {
            type: "payment_settled",
            id,
            at: this.now().toISOString(),
            txHash: transactionHashOf(settlement),
            simulated: this.payer.mode === "simulation",
            amount: amount.toString(),
          },
        ]);
        return http;
      }
      if (res.status === 402) {
        const settlement = parseSettlementResponse(res.headers.get("payment-response"));
        throw new X402PaymentError(
          `The server asked for payment again instead of accepting the payment${settlement?.errorReason ? ` (${settlement.errorReason})` : ""}. Nothing was paid.`,
          false,
        );
      }
      throw new X402PaymentError(
        `The resource server answered HTTP ${res.status} after the payment authorization was sent. Per x402 the payment settles only after a successful response, so nothing was charged.`,
        false,
      );
    } catch (error) {
      const failure =
        error instanceof X402PaymentError
          ? error
          : new X402PaymentError(
              error instanceof Error
                ? error.message
                : "The x402 payment could not be completed.",
              false,
            );
      appendEvents(this.ledgerFile, [
        {
          type: "payment_failed",
          id,
          at: this.now().toISOString(),
          error: failure.message.slice(0, 400),
          counted: failure.counted,
        },
      ]);
      return null;
    }
  }

  private replayX402(
    existing: RequestRecord,
    { agent, target }: { agent: string; target: X402Target },
  ): X402FetchResult {
    const same =
      existing.rail === "x402" &&
      existing.agent === agent &&
      existing.x402 !== null &&
      existing.x402.url === target.url &&
      existing.x402.method === target.method &&
      (existing.x402.body ?? "") === (target.body ?? "");
    if (!same) {
      throw new GuardError(
        "id_reused",
        `Request id ${existing.id} was already used for a different request. Use a new id.`,
        409,
      );
    }
    return {
      payment: this.view(existing),
      http: existing.status === "settled" ? readX402Response(this.x402Dir, existing.id) : null,
    };
  }

  /**
   * An agent asks the guard to fetch a URL. If the resource answers HTTP 402
   * (x402), the guard reads the challenge, applies the same policy as any
   * payment (kill switch, allowlist, caps, approval line), signs an EIP-3009
   * authorization when allowed, retries with PAYMENT-SIGNATURE and returns
   * the resource's answer. A free resource is returned untouched.
   */
  async requestX402(input: X402FetchInput): Promise<X402FetchResult> {
    const target = parseX402Target(input, this.allowPrivateNetwork);
    const { chainId, address: assetAddress, symbol } = this.policy.asset;
    const reasonInput =
      typeof input.reason === "string" ? input.reason.trim().slice(0, 280) : "";
    const agent =
      typeof input.agent === "string" ? input.agent.trim().slice(0, 64) || "agent" : "agent";
    const task = parseTask(input.task);
    let requestedId: string | null = null;
    if (input.id !== undefined && input.id !== null && input.id !== "") {
      if (typeof input.id !== "string" || !REQUEST_ID.test(input.id)) {
        throw new GuardError(
          "invalid_request",
          "id must be 1 to 64 letters, digits, hyphens or underscores.",
        );
      }
      requestedId = input.id;
    }

    // A retry with an id already in the ledger: answer from it, no network.
    if (requestedId) {
      const existing = await this.lock(
        () => this.load(this.now().toISOString()).requests.get(requestedId!) ?? null,
      );
      if (existing) return this.replayX402(existing, { agent, target });
    }

    // 1. Ask the resource once, without paying. Hosts outside allowHosts are
    //    never contacted at all, free or paid.
    if (!this.hostAllowed(target.url)) {
      throw new GuardError(
        "host_not_allowed",
        `${hostOf(target.url)} is not in the policy's allowHosts. The guard did not contact it.`,
        403,
      );
    }
    const probe = await this.fetchTarget(target, null);
    if (!probe.ok) {
      throw probe.blocked
        ? new GuardError("host_not_allowed", probe.message, 403)
        : new GuardError("resource_unreachable", probe.message, 502);
    }
    const first = probe.response;
    if (first.status !== 402) {
      return { payment: null, http: toHttpResult(first) };
    }

    // 2. Read the x402 challenge and pick an option this guard can pay.
    const challenge = parseChallenge(first.headers, first.text);
    if (!challenge) {
      throw new GuardError(
        "unsupported_payment_required",
        "The server asked for a payment but sent no readable x402 version 2 payment requirements.",
        422,
      );
    }
    const requirement = pickX402Requirement(challenge, {
      chainId,
      asset: assetAddress,
    });
    const domain = requirement ? x402DomainOf(requirement) : null;
    if (!requirement || !domain) {
      throw new GuardError(
        "unsupported_payment_required",
        `The server asks for a payment this guard cannot make: ${describeRequirements(challenge)}. This guard pays ${symbol} on eip155:${chainId} with the exact scheme and EIP-3009 only.`,
        422,
      );
    }
    const amount = BigInt(requirement.amount);
    const payTo = requirement.payTo;
    const resource = challenge.resource;
    const label =
      typeof resource?.description === "string" && resource.description.trim().length > 0
        ? resource.description.trim()
        : typeof resource?.serviceName === "string" && resource.serviceName.trim().length > 0
          ? resource.serviceName.trim()
          : hostOf(first.url || target.url);
    const reason = (reasonInput || `x402: ${label}`).slice(0, 280);
    const id = requestedId ?? newRequestId();

    // 3. Decide and pay, under the lock.
    return this.lock(async () => {
      const now = this.now();
      const at = now.toISOString();
      const state = this.load(at);
      const existing = state.requests.get(id);
      if (existing) return this.replayX402(existing, { agent, target });

      // allowHosts was already enforced on every hop before the guard got here.
      const payHost = hostOf(first.url || target.url);
      const ctx = this.contextFor(state, at, agent, payTo, payHost);
      const decision: Decision = evaluatePayment(this.policy, payTo, amount, ctx);
      const meta: X402RequestMeta = {
        url: target.url,
        method: target.method,
        ...(target.body !== undefined ? { body: target.body } : {}),
      };
      const requested: LedgerEvent = {
        type: "payment_requested",
        id,
        at,
        agent,
        to: payTo,
        amount: amount.toString(),
        reason,
        x402: meta,
        ...(payHost ? { payHost } : {}),
        ...(task !== null ? { task } : {}),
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
        const view = this.viewOf(this.load(at), id);
        this.noticeFor(decision, view);
        return { payment: view, http: null };
      }
      if (decision.outcome === "approval_required") {
        const expiresAt = new Date(
          now.getTime() + this.policy.approvalExpirySeconds * 1000,
        ).toISOString();
        appendEvents(this.ledgerFile, [
          requested,
          { type: "payment_pending", id, at, expiresAt, why: decision.reason },
        ]);
        const view = this.viewOf(this.load(at), id);
        this.paceAlerts(ctx, amount, id);
        this.noticeFor(decision, view);
        return { payment: view, http: null };
      }

      appendEvents(this.ledgerFile, [requested]);
      this.paceAlerts(ctx, amount, id);
      // Pay the URL that actually asked for payment, the way it was asked (after any redirects).
      const payTarget = finalTarget(first);
      const http = await this.payX402(id, payTarget, challenge, requirement, domain, amount);
      const view = this.viewOf(this.load(this.now().toISOString()), id);
      return { payment: view, http: view.status === "settled" ? http : null };
    });
  }

  /**
   * After a human approved an x402 request: ask the resource again for a
   * fresh challenge, check it still asks the same address and no more than
   * the approved amount, then sign and pay. Any change or failure is
   * recorded as a failed payment with a plain explanation.
   */
  private async completeApprovedX402(id: string, record: RequestRecord): Promise<void> {
    const { decimals, symbol } = this.policy.asset;
    const meta = record.x402;
    if (!meta) {
      appendEvents(this.ledgerFile, [
        {
          type: "payment_failed",
          id,
          at: this.now().toISOString(),
          error: "The x402 details of this request are missing. Nothing was paid.",
          counted: false,
        },
      ]);
      return;
    }
    const target: X402Target = {
      url: meta.url,
      method: meta.method,
      ...(meta.body !== undefined ? { body: meta.body } : {}),
    };
    try {
      if (!this.hostAllowed(meta.url)) {
        throw new X402PaymentError(
          `Payments to ${hostOf(meta.url)} are not allowed by the policy's allowHosts. Nothing was paid.`,
          false,
        );
      }
      const probe = await this.fetchTarget(target, null);
      if (!probe.ok) {
        throw new X402PaymentError(
          probe.blocked
            ? `${probe.message} Nothing was paid.`
            : "The resource could not be reached to complete the approved payment. Nothing was paid.",
          false,
        );
      }
      const res = probe.response;
      if (res.status !== 402) {
        throw new X402PaymentError(
          `The resource answered HTTP ${res.status} instead of asking for payment again. Nothing was paid; ask the agent to request again.`,
          false,
        );
      }
      if (res.url && !this.hostAllowed(res.url)) {
        throw new X402PaymentError(
          `Payments to ${hostOf(res.url)} are not allowed by the policy's allowHosts. Nothing was paid.`,
          false,
        );
      }
      if (record.payHost && hostOf(res.url || meta.url) !== record.payHost) {
        throw new X402PaymentError(
          `The payment request now comes from another site (${hostOf(res.url || meta.url)}, approved: ${record.payHost}). Nothing was paid; ask the agent to request again.`,
          false,
        );
      }
      const challenge = parseChallenge(res.headers, res.text);
      const requirement = challenge
        ? pickX402Requirement(challenge, {
            chainId: this.policy.asset.chainId,
            asset: this.policy.asset.address,
          })
        : null;
      const domain = requirement ? x402DomainOf(requirement) : null;
      if (!challenge || !requirement || !domain) {
        throw new X402PaymentError(
          "The resource sent no x402 payment option this guard can pay this time. Nothing was paid.",
          false,
        );
      }
      if (requirement.payTo.toLowerCase() !== record.to.toLowerCase()) {
        throw new X402PaymentError(
          `The payment address changed after approval (now ${requirement.payTo}). Nothing was paid; ask the agent to request again.`,
          false,
        );
      }
      const fresh = BigInt(requirement.amount);
      if (fresh > record.amount) {
        throw new X402PaymentError(
          `The price changed after approval: now ${formatAmount(fresh, decimals)} ${symbol}, approved up to ${formatAmount(record.amount, decimals)} ${symbol}. Nothing was paid; ask the agent to request again.`,
          false,
        );
      }
      await this.payX402(
        id,
        finalTarget(res),
        challenge,
        requirement,
        domain,
        fresh,
      );
    } catch (error) {
      const failure =
        error instanceof X402PaymentError
          ? error
          : new X402PaymentError(
              error instanceof Error ? error.message : "The x402 payment could not be completed.",
              false,
            );
      appendEvents(this.ledgerFile, [
        {
          type: "payment_failed",
          id,
          at: this.now().toISOString(),
          error: failure.message.slice(0, 400),
          counted: failure.counted,
        },
      ]);
    }
  }

  /** The stored answer of a settled x402 request, or null. */
  getX402Response(id: string): HttpResult | null {
    return readX402Response(this.x402Dir, id);
  }

  // ------------------------------------------------------------- shared --

  /**
   * A person approves or denies a pending request. Approval pays it, unless
   * two different people must approve (policy.twoApproversAbove): then the
   * first approval is recorded as a vote and the request keeps waiting.
   * `by` is the person's name, from their admin token.
   */
  async decide(
    id: string,
    decision: "approve" | "deny",
    by = "admin",
  ): Promise<RequestView> {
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
        appendEvents(this.ledgerFile, [{ type: "approval_denied", id, at, by }]);
        return this.viewOf(this.load(at), id);
      }
      if (state.frozen) {
        throw new GuardError(
          "frozen",
          "Spending is frozen. Turn the kill switch off before approving payments.",
          409,
        );
      }
      if (this.approvalsNeeded(record.amount) === 2) {
        if (record.votes.some((v) => v.by === by)) {
          throw new GuardError(
            "already_approved",
            "You already approved this payment. A second, different person must approve it.",
            409,
          );
        }
        if (record.votes.length === 0) {
          appendEvents(this.ledgerFile, [{ type: "approval_vote", id, at, by }]);
          const view = this.viewOf(this.load(at), id);
          this.notify({
            kind: "approval_vote",
            id,
            text: `${by} approved ${view.amount} ${view.asset} to ${view.to} requested by ${view.agent}. A second person must approve before it is paid.`,
            reason: view.reason,
          });
          return view;
        }
      }
      appendEvents(this.ledgerFile, [{ type: "approval_approved", id, at, by }]);
      if (record.rail === "x402") {
        await this.completeApprovedX402(id, record);
      } else {
        await this.settle(id, record.to, record.amount, record.reason, true);
      }
      const view = this.viewOf(this.load(this.now().toISOString()), id);
      if (view.status === "failed") {
        this.notify({
          kind: "payment_failed",
          id,
          text: `Approved by ${by}, but the payment of ${view.amount} ${view.asset} to ${view.to} failed: ${view.denyMessage ?? "unknown error"}`,
        });
      }
      return view;
    });
  }

  /**
   * A person approved a pending vault payment with their own wallet: the
   * SpendVault.ownerPay transaction is already on-chain and its hash is
   * handed to the guard. The guard checks the chain (a Paid event from the
   * vault, byOwner=true, this recipient, amount and request id) before
   * recording it. The owner's key never touches the guard.
   */
  async approveWithTxHash(id: string, txHash: unknown, by = "admin"): Promise<RequestView> {
    if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      throw new GuardError(
        "invalid_request",
        "txHash must be a 0x-prefixed 32-byte transaction hash.",
        400,
      );
    }
    if (!this.payer.verifyApprovedTx) {
      throw new GuardError(
        "not_supported",
        "This guard does not accept wallet-signed approvals (vault mode only).",
        400,
      );
    }
    const verify = this.payer.verifyApprovedTx.bind(this.payer);
    const snapshot = await this.lock(() => {
      const state = this.load(this.now().toISOString());
      return state.requests.get(id) ?? null;
    });
    if (!snapshot) {
      throw new GuardError("not_found", `No payment request with id ${id}.`, 404);
    }
    if (snapshot.status !== "pending") {
      throw new GuardError(
        "not_pending",
        `This request is already ${snapshot.status}; there is nothing to decide.`,
        409,
      );
    }
    if (snapshot.rail !== "transfer") {
      throw new GuardError(
        "not_supported",
        "Only direct vault payments can be approved with a wallet transaction.",
        400,
      );
    }
    const verdict = await verify(
      { requestId: id, to: snapshot.to, amount: snapshot.amount },
      txHash,
    );
    if (!verdict.ok) throw new GuardError("tx_not_verified", verdict.reason, 422);
    return this.lock(async () => {
      const at = this.now().toISOString();
      const state = this.load(at);
      const current = state.requests.get(id);
      if (!current) {
        throw new GuardError("not_found", `No payment request with id ${id}.`, 404);
      }
      if (current.status !== "pending") {
        throw new GuardError(
          "not_pending",
          `This request is already ${current.status}; there is nothing to decide.`,
          409,
        );
      }
      // Recorded as it happened on-chain, even if a two-person rule was not
      // met: the money already moved. The console only offers the owner's
      // signature after a first approval; see README (vault mode).
      appendEvents(this.ledgerFile, [
        { type: "approval_approved", id, at, txHash, by },
        { type: "payment_settled", id, at, txHash, simulated: false },
      ]);
      return this.viewOf(this.load(this.now().toISOString()), id);
    });
  }

  /**
   * The kill switch. It does not queue behind payments: it is written at
   * once, and every payment checks it again right before money moves. A
   * payment whose signature or transaction already left the guard cannot be
   * called back.
   */
  async setFreeze(on: boolean, by = "admin"): Promise<StatusView> {
    appendEvents(this.ledgerFile, [
      { type: "kill_switch", at: this.now().toISOString(), on, by },
    ]);
    this.notify({
      kind: "kill_switch",
      text: on
        ? `${by} turned the kill switch ON: all spending is frozen.`
        : `${by} turned the kill switch off: spending is live again.`,
    });
    return this.statusView();
  }

  /**
   * Read-only views do not queue either: the console stays live during a
   * slow payment. With `agent`, the view is that agent's own: only its
   * requests, and its own limits and totals.
   */
  async status(options: { agent?: string } = {}): Promise<StatusView> {
    return this.statusView(options.agent);
  }

  private statusView(agentName?: string): StatusView {
    const at = this.now().toISOString();
    const state = this.peek(at);
    const day = dayOf(at);
    const entries = readLedger(this.ledgerFile);
    const verify = verifyLedger(entries);
    const spent = spentOn(state, day);
    const pending = pendingOn(state, day);
    const committed = spent + pending;
    const remaining =
      this.policy.dailyMax > committed ? this.policy.dailyMax - committed : 0n;
    const records = [...state.requests.values()].filter(
      (r) => agentName === undefined || r.agent === agentName,
    );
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
        approvalAboveBase:
          this.policy.approvalAbove === null
            ? null
            : this.policy.approvalAbove.toString(),
      },
      day,
      spentToday: formatAmount(spent, decimals),
      pendingToday: formatAmount(pending, decimals),
      committedToday: formatAmount(committed, decimals),
      remainingToday: formatAmount(remaining, decimals),
      pendingCount: pendingList.length,
      allowRecipients: [...this.policy.allowRecipients],
      denyRecipients: [...this.policy.denyRecipients],
      allowHosts: [...this.policy.allowHosts],
      vaultAddress: this.payer.vaultAddress ?? null,
      vaultOwnerKey:
        this.payer.rail === "vault"
          ? (this.payer.ownerConfigured ?? false)
          : null,
      ledger: {
        entries: entries.length,
        verified: verify.ok,
        brokenAt: verify.ok ? null : verify.seq,
      },
      agent:
        agentName === undefined
          ? null
          : (() => {
              const own = (r: RequestRecord) => r.agent === agentName;
              const limits = this.policy.agents[agentName];
              const fmt = (v: bigint | null | undefined) =>
                v === null || v === undefined ? null : formatAmount(v, decimals);
              let ownSpent = 0n;
              let ownPending = 0n;
              for (const r of state.requests.values()) {
                if (!own(r) || dayOf(r.requestedAt) !== day) continue;
                if (r.status === "pending") ownPending += r.amount;
                else if (r.status === "settled" || (r.status === "failed" && r.counted)) ownSpent += r.amount;
              }
              return {
                name: agentName,
                spentToday: formatAmount(ownSpent, decimals),
                pendingToday: formatAmount(ownPending, decimals),
                limits: {
                  perTransactionMax: fmt(limits?.perTransactionMax),
                  dailyMax: fmt(limits?.dailyMax),
                  hourlyMax: fmt(limits?.hourlyMax),
                  approvalAbove: fmt(limits?.approvalAbove),
                },
              };
            })(),
      hourlyMax:
        this.policy.hourlyMax === null ? null : formatAmount(this.policy.hourlyMax, decimals),
      twoApproversAbove:
        this.policy.twoApproversAbove === null
          ? null
          : formatAmount(this.policy.twoApproversAbove, decimals),
      newRecipientApproval: this.policy.newRecipientApproval,
      pending: pendingList,
      recent,
    };
  }

  /** One request. With `agent`, only that agent's own requests are found. */
  async getRequest(id: string, options: { agent?: string } = {}): Promise<RequestView | null> {
    const state = this.peek(this.now().toISOString());
    const record = state.requests.get(id);
    if (!record) return null;
    if (options.agent !== undefined && record.agent !== options.agent) return null;
    return this.view(record);
  }

  /** The replayed ledger with closed approval windows shown as expired (read only). */
  snapshot(): ReplayState {
    return this.peek(this.now().toISOString());
  }

  get policyInUse(): Policy {
    return this.policy;
  }

  async verify(): Promise<VerifyResult> {
    return verifyLedger(readLedger(this.ledgerFile));
  }
}

function x402DomainOf(requirement: X402Requirement): Eip3009Domain | null {
  const extra = requirement.extra ?? {};
  if (
    typeof extra.name !== "string" ||
    extra.name.length === 0 ||
    typeof extra.version !== "string" ||
    extra.version.length === 0
  ) {
    return null;
  }
  return { name: extra.name, version: extra.version };
}
