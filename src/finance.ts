// Finance views over the ledger: a receipt per payment, a CSV export for
// spreadsheets and accounting tools, and a monthly report. Pure functions:
// they read the replayed ledger and write nothing.
//
// Text an agent wrote (reason, task) is labelled "agent-claimed" and made
// safe for spreadsheets (a cell starting with = + - @ is not run as a
// formula).

import { formatAmount } from "./money.ts";
import type { Policy } from "./policy.ts";
import { dayOf, type ReplayState, type RequestRecord } from "./state.ts";

export type ExportStyle = "generic" | "xero" | "quickbooks";

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** The vendor's display name: a policy vendor label (host first for x402), else the address. */
export function vendorName(policy: Policy, r: RequestRecord): string {
  const host = r.payHost ?? hostOf(r.url);
  const byHost = host ? policy.vendors.find((v) => v.kind === "host" && v.key === host) : undefined;
  const byAddress = policy.vendors.find((v) => v.kind === "address" && v.key === r.to.toLowerCase());
  return byHost?.label ?? byAddress?.label ?? host ?? r.to;
}

/** Money that left (settled) or may have left (a failed x402 payment after its signature was sent). */
function spent(r: RequestRecord): boolean {
  return r.status === "settled" || (r.status === "failed" && r.counted);
}

/** One spreadsheet cell: quoted when needed, never read as a formula. */
export function csvCell(value: string | number | boolean | null | undefined): string {
  let text = value === null || value === undefined ? "" : String(value);
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  // A plain number (like -1.25) stays a number; anything else starting
  // with = + - @ gets a leading apostrophe so it is never run as a formula.
  if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csv(rows: Array<Array<string | number | boolean | null>>): string {
  return rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export interface ExportOptions {
  style: ExportStyle;
  /** First and last UTC day included (YYYY-MM-DD). */
  from: string;
  to: string;
}

/**
 * CSV of payments in a date range.
 * - generic: every request with its status, for your own spreadsheet;
 * - xero / quickbooks: bank-statement style lines for money that actually
 *   left (settled, not simulated), as negative amounts.
 * Days are UTC: the day money left for settled payments, else the request day.
 */
export function exportCsv(policy: Policy, state: ReplayState, options: ExportOptions): string {
  const { decimals, symbol, network, explorerTx } = policy.asset;
  const records = [...state.requests.values()]
    .filter((r) => {
      const day = dayOf(r.settledAt ?? r.requestedAt);
      return day >= options.from && day <= options.to;
    })
    .sort((a, b) => (a.settledAt ?? a.requestedAt).localeCompare(b.settledAt ?? b.requestedAt));

  if (options.style === "generic") {
    const rows: Array<Array<string | number | boolean | null>> = [
      [
        "Date (UTC)",
        "Time (UTC)",
        "Request ID",
        "Status",
        "Counts as spent",
        "Amount",
        "Asset",
        "Agent",
        "Task (agent-claimed)",
        "Vendor",
        "Recipient address",
        "Rail",
        "URL",
        "Reason (agent-claimed)",
        "Approved by",
        "Transaction",
        "Explorer link",
        "Network",
        "Simulated",
        "Note",
      ],
    ];
    for (const r of records) {
      const when = r.settledAt ?? r.requestedAt;
      const approvers = [...r.votes.map((v) => v.by), ...(r.approvedAt ? [r.decidedBy ?? "admin"] : [])];
      rows.push([
        dayOf(when),
        when.slice(11, 19),
        r.id,
        r.status,
        spent(r) ? "yes" : "no",
        formatAmount(r.amount, decimals),
        symbol,
        r.agent,
        r.task,
        vendorName(policy, r),
        r.to,
        r.rail,
        r.url,
        r.reason,
        approvers.join(" + "),
        r.txHash,
        r.txHash && explorerTx && !r.simulated ? explorerTx + r.txHash : null,
        network,
        r.simulated ? "yes" : "no",
        r.denyMessage,
      ]);
    }
    return csv(rows);
  }

  const paid = records.filter((r) => r.status === "settled" && !r.simulated);
  const describe = (r: RequestRecord) =>
    [
      `${symbol} payment by agent ${r.agent}`,
      r.task ? `task (agent-claimed): ${r.task}` : null,
      r.reason ? `reason (agent-claimed): ${r.reason}` : null,
    ]
      .filter(Boolean)
      .join("; ");
  if (options.style === "xero") {
    const rows: Array<Array<string | number | boolean | null>> = [
      ["Date", "Amount", "Payee", "Description", "Reference"],
    ];
    for (const r of paid) {
      rows.push([
        dayOf(r.settledAt ?? r.requestedAt),
        `-${formatAmount(r.amount, decimals)}`,
        vendorName(policy, r),
        describe(r),
        r.txHash ? `${r.id} ${r.txHash}` : r.id,
      ]);
    }
    return csv(rows);
  }
  const rows: Array<Array<string | number | boolean | null>> = [["Date", "Description", "Amount"]];
  for (const r of paid) {
    rows.push([
      dayOf(r.settledAt ?? r.requestedAt),
      `${vendorName(policy, r)}: ${describe(r)} (${r.id})`,
      `-${formatAmount(r.amount, decimals)}`,
    ]);
  }
  return csv(rows);
}

export interface Receipt {
  receiptNumber: string;
  requestId: string;
  paidAt: string;
  amount: string;
  asset: string;
  network: string;
  chainId: number;
  vendor: string;
  recipientAddress: string;
  url: string | null;
  rail: string;
  agent: string;
  taskAgentClaimed: string | null;
  reasonAgentClaimed: string;
  requestedAt: string;
  approvals: Array<{ by: string; at: string }>;
  transaction: string | null;
  explorerUrl: string | null;
  simulated: boolean;
}

/** A receipt for a settled payment, or null when it did not settle. */
export function receiptOf(policy: Policy, r: RequestRecord): Receipt | null {
  if (r.status !== "settled" || !r.settledAt) return null;
  const { decimals, symbol, network, chainId, explorerTx } = policy.asset;
  const approvals = [...r.votes];
  if (r.approvedAt) approvals.push({ by: r.decidedBy ?? "admin", at: r.approvedAt });
  return {
    receiptNumber: `SF-${r.settledAt.slice(0, 10).replace(/-/g, "")}-${r.id}`,
    requestId: r.id,
    paidAt: r.settledAt,
    amount: formatAmount(r.amount, decimals),
    asset: symbol,
    network,
    chainId,
    vendor: vendorName(policy, r),
    recipientAddress: r.to,
    url: r.url,
    rail: r.rail,
    agent: r.agent,
    taskAgentClaimed: r.task,
    reasonAgentClaimed: r.reason,
    requestedAt: r.requestedAt,
    approvals,
    transaction: r.txHash,
    explorerUrl: r.txHash && explorerTx && !r.simulated ? explorerTx + r.txHash : null,
    simulated: r.simulated,
  };
}

export interface MonthlyReport {
  month: string;
  asset: string;
  totals: {
    spent: string;
    spentSimulated: string;
    requests: number;
    settled: number;
    denied: number;
    failed: number;
    expired: number;
    pending: number;
    approvedByPeople: number;
  };
  byAgent: Array<{ agent: string; spent: string; payments: number }>;
  byVendor: Array<{ vendor: string; spent: string; payments: number }>;
  byDay: Array<{ day: string; spent: string }>;
  denials: Array<{ reason: string; count: number }>;
}

/** Totals for one month (YYYY-MM, UTC), by agent, vendor, day and denial reason. */
export function monthlyReport(policy: Policy, state: ReplayState, month: string): MonthlyReport {
  const { decimals, symbol } = policy.asset;
  const fmt = (v: bigint) => formatAmount(v, decimals);
  const inMonth = [...state.requests.values()].filter((r) => r.requestedAt.slice(0, 7) === month);
  let real = 0n;
  let simulated = 0n;
  const agents = new Map<string, { spent: bigint; payments: number }>();
  const vendors = new Map<string, { spent: bigint; payments: number }>();
  const days = new Map<string, bigint>();
  const denials = new Map<string, number>();
  const count = { settled: 0, denied: 0, failed: 0, expired: 0, pending: 0, approvedByPeople: 0 };
  for (const r of inMonth) {
    if (r.status === "settled") count.settled += 1;
    else if (r.status === "denied") count.denied += 1;
    else if (r.status === "failed") count.failed += 1;
    else if (r.status === "expired") count.expired += 1;
    else count.pending += 1;
    if (r.approvedAt) count.approvedByPeople += 1;
    if (r.status === "denied" && r.denyReason) {
      denials.set(r.denyReason, (denials.get(r.denyReason) ?? 0) + 1);
    }
    if (!spent(r)) continue;
    if (r.simulated) simulated += r.amount;
    else real += r.amount;
    const a = agents.get(r.agent) ?? { spent: 0n, payments: 0 };
    a.spent += r.amount;
    a.payments += 1;
    agents.set(r.agent, a);
    const vName = vendorName(policy, r);
    const v = vendors.get(vName) ?? { spent: 0n, payments: 0 };
    v.spent += r.amount;
    v.payments += 1;
    vendors.set(vName, v);
    const d = dayOf(r.requestedAt);
    days.set(d, (days.get(d) ?? 0n) + r.amount);
  }
  const bySpent = <T extends { spent: bigint }>(a: [string, T], b: [string, T]) =>
    a[1].spent === b[1].spent ? a[0].localeCompare(b[0]) : a[1].spent > b[1].spent ? -1 : 1;
  return {
    month,
    asset: symbol,
    totals: {
      spent: fmt(real),
      spentSimulated: fmt(simulated),
      requests: inMonth.length,
      ...count,
    },
    byAgent: [...agents.entries()]
      .sort(bySpent)
      .map(([agent, v]) => ({ agent, spent: fmt(v.spent), payments: v.payments })),
    byVendor: [...vendors.entries()]
      .sort(bySpent)
      .map(([vendor, v]) => ({ vendor, spent: fmt(v.spent), payments: v.payments })),
    byDay: [...days.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, v]) => ({ day, spent: fmt(v) })),
    denials: [...denials.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([reason, n]) => ({ reason, count: n })),
  };
}
