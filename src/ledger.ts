// The audit log: an append-only JSONL file where every line is hash-chained
// to the one before it. Each event is one decision or outcome (requested,
// pending, approved, denied, settled, failed, expired, kill switch). Change
// or drop any line and verifyLedger() says exactly where the chain breaks.

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DenyReason } from "./policy.ts";

/** What the guard fetched for an x402 payment, kept so it can be retried or completed after approval. */
export interface X402RequestMeta {
  url: string;
  method: "GET" | "POST";
  body?: string;
}

export type LedgerEvent =
  | {
      type: "payment_requested";
      id: string;
      at: string;
      agent: string;
      to: string;
      amount: string;
      reason: string;
      /** Present for an x402 (HTTP 402) payment: the resource that was asked for. */
      x402?: X402RequestMeta;
      /**
       * x402 only: the host that sent the payment request, after any
       * redirects. Vendor limits and reports use it. Older entries lack it:
       * the host of x402.url is used instead.
       */
      payHost?: string;
      /** A task or project tag the agent gave. Agent-claimed: not verified. */
      task?: string;
    }
  | {
      type: "payment_denied";
      id: string;
      at: string;
      reason: DenyReason;
      message: string;
    }
  | {
      type: "payment_pending";
      id: string;
      at: string;
      expiresAt: string;
      /** Why a person must decide (absent in older ledgers: above the approval line). */
      why?: "above_approval_threshold" | "new_recipient";
    }
  | {
      type: "payment_settled";
      id: string;
      at: string;
      /** null only when an x402 server sent no settlement transaction (still paid). */
      txHash: string | null;
      simulated: boolean;
      /** The amount actually paid, when it differs from the amount asked (x402 price drop). */
      amount?: string;
    }
  | {
      type: "payment_failed";
      id: string;
      at: string;
      error: string;
      /**
       * True when the money may have moved anyway (an x402 request failed
       * after its payment authorization was sent): it then counts against
       * the daily cap, to be safe.
       */
      counted?: boolean;
    }
  /** The final approval; `by` names the person (absent in older ledgers). */
  | { type: "approval_approved"; id: string; at: string; txHash?: string; by?: string }
  | { type: "approval_denied"; id: string; at: string; by?: string }
  /** A first approval when two different people must approve. */
  | { type: "approval_vote"; id: string; at: string; by: string }
  | { type: "approval_expired"; id: string; at: string }
  | { type: "kill_switch"; at: string; on: boolean; by: string };

export interface LedgerEntry {
  seq: number;
  prev: string;
  event: LedgerEvent;
  hash: string;
}

export class LedgerError extends Error {}

export const GENESIS = "0".repeat(64);

/** JSON with object keys sorted: the same event always hashes the same. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(",")}}`;
}

export function hashEntry(seq: number, prev: string, event: LedgerEvent): string {
  return createHash("sha256")
    .update(`${seq}\n${prev}\n${canonical(event)}`)
    .digest("hex");
}

export function readLedger(file: string): LedgerEntry[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const entries: LedgerEntry[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed: LedgerEntry;
    try {
      parsed = JSON.parse(line) as LedgerEntry;
    } catch {
      throw new LedgerError(`Ledger line ${i + 1} is not valid JSON; refusing to continue.`);
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.seq !== "number" ||
      typeof parsed.prev !== "string" ||
      typeof parsed.hash !== "string" ||
      !parsed.event ||
      typeof parsed.event.type !== "string"
    ) {
      throw new LedgerError(`Ledger line ${i + 1} is not a ledger entry; refusing to continue.`);
    }
    entries.push(parsed);
  }
  return entries;
}

/** Adds events to the chain and to the file; returns the new entries. */
export function appendEvents(file: string, events: LedgerEvent[]): LedgerEntry[] {
  if (events.length === 0) return [];
  const existing = readLedger(file);
  const last = existing.at(-1);
  let seq = last?.seq ?? 0;
  let prev = last?.hash ?? GENESIS;
  const added: LedgerEntry[] = [];
  const lines: string[] = [];
  for (const event of events) {
    seq += 1;
    const entry: LedgerEntry = { seq, prev, event, hash: hashEntry(seq, prev, event) };
    prev = entry.hash;
    added.push(entry);
    lines.push(JSON.stringify(entry));
  }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, lines.join("\n") + "\n", "utf8");
  return added;
}

export type VerifyResult =
  | { ok: true; entries: number }
  | { ok: false; seq: number; problem: string };

/** Checks the whole chain: numbering, links and hashes. */
export function verifyLedger(entries: LedgerEntry[]): VerifyResult {
  let prev = GENESIS;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.seq !== i + 1) {
      return { ok: false, seq: entry.seq, problem: `expected entry ${i + 1}` };
    }
    if (entry.prev !== prev) {
      return { ok: false, seq: entry.seq, problem: "does not link to the entry before it" };
    }
    if (entry.hash !== hashEntry(entry.seq, entry.prev, entry.event)) {
      return { ok: false, seq: entry.seq, problem: "was changed after it was written" };
    }
    prev = entry.hash;
  }
  return { ok: true, entries: entries.length };
}

export const newRequestId = () => `pay_${randomBytes(6).toString("hex")}`;
