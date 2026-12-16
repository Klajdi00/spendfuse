// The guard's HTTP API and the console page, on Node's built-in http server.
// Agent endpoints take the agent token (or the admin token); admin endpoints
// take the admin token only. No dependencies, no cookies, no CORS.

import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Config } from "./config.ts";
import { GuardEngine, GuardError } from "./engine.ts";
import { exportCsv, monthlyReport, receiptOf, type ExportStyle } from "./finance.ts";
import { readLedger, verifyLedger } from "./ledger.ts";

export interface GuardServer {
  server: Server;
  engine: GuardEngine;
}

const MAX_BODY_BYTES = 64 * 1024;

/** Who is calling: the role and the name tied to the token. */
interface Caller {
  role: "agent" | "admin";
  name: string;
}

function tokenOf(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function sameToken(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function callerOf(req: IncomingMessage, config: Config): Caller | null {
  const token = tokenOf(req);
  // Every token is compared (no early exit), so timing says nothing about which one matched.
  let found: Caller | null = null;
  const check = (expected: string, caller: Caller) => {
    if (expected && sameToken(token, expected) && !found) found = caller;
  };
  check(config.adminToken, { role: "admin", name: "admin" });
  for (const a of config.admins ?? []) check(a.token, { role: "admin", name: a.name });
  check(config.agentToken, { role: "agent", name: "agent" });
  for (const a of config.agents ?? []) check(a.token, { role: "agent", name: a.name });
  return found;
}

function requireRole(
  req: IncomingMessage,
  config: Config,
  allowed: Array<"agent" | "admin">,
): Caller {
  const caller = callerOf(req, config);
  if (!caller) {
    throw new GuardError("unauthorized", "Missing or wrong bearer token.", 401);
  }
  if (!allowed.includes(caller.role)) {
    throw new GuardError(
      "forbidden",
      "This token cannot do that: the admin token is needed.",
      403,
    );
  }
  return caller;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = (req.headers["content-type"] ?? "").toLowerCase();
  if (!type.startsWith("application/json")) {
    throw new GuardError("invalid_request", "Send the body as application/json.");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new GuardError("invalid_request", "The request body is too large.", 413);
    }
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new GuardError("invalid_request", "The body is not valid JSON.");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
}

export function createGuardServer(config: Config): GuardServer {
  const engine = new GuardEngine({
    ledgerFile: config.ledgerFile,
    policy: config.policy,
    payer: config.payer,
    allowPrivateNetwork: config.allowPrivateNetwork,
    ...(config.notifier ? { onNotice: (n) => config.notifier!.send(n) } : {}),
  });
  const consolePath = new URL("./web/console.html", import.meta.url);

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof GuardError) {
        sendJson(res, error.status, { error: error.code, message: error.message });
        return;
      }
      console.error(
        "[spendfuse] request failed:",
        error instanceof Error ? error.message : error,
      );
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: "server_error",
          message: "Something went wrong on the guard. Nothing was paid.",
        });
      } else {
        res.end();
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (method === "GET" && (path === "/" || path === "/console")) {
      sendHtml(res, readFileSync(consolePath, "utf8"));
      return;
    }
    if (method === "GET" && path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === "GET" && path === "/api/health") {
      sendJson(res, 200, { ok: true, mode: config.payer.mode });
      return;
    }
    if (method === "GET" && path === "/api/status") {
      const caller = requireRole(req, config, ["agent", "admin"]);
      const status = await engine.status(caller.role === "agent" ? { agent: caller.name } : {});
      // Who is looking: lets the console say "you approved, waiting for a second person".
      sendJson(res, 200, { ...status, viewer: { role: caller.role, name: caller.name } });
      return;
    }
    if (method === "POST" && path === "/api/payments") {
      const caller = requireRole(req, config, ["agent", "admin"]);
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new GuardError("invalid_request", "Send a JSON object with to and amount.");
      }
      const input = body as Record<string, unknown>;
      const view = await engine.requestPayment({
        id: typeof input.id === "string" ? input.id : undefined,
        to: typeof input.to === "string" ? input.to : "",
        amount: typeof input.amount === "string" ? input.amount : "",
        reason: typeof input.reason === "string" ? input.reason : undefined,
        task: input.task,
        agent: caller.role === "admin" ? "console" : caller.name,
      });
      sendJson(res, 200, view);
      return;
    }
    const paymentMatch = /^\/api\/payments\/([^/]+)$/.exec(path);
    if (method === "GET" && paymentMatch) {
      const caller = requireRole(req, config, ["agent", "admin"]);
      const id = decodeURIComponent(paymentMatch[1]);
      const view = await engine.getRequest(
        id,
        caller.role === "agent" ? { agent: caller.name } : {},
      );
      if (!view) {
        throw new GuardError("not_found", `No payment request with id ${id}.`, 404);
      }
      sendJson(res, 200, view);
      return;
    }
    if (method === "POST" && path === "/api/x402/fetch") {
      const caller = requireRole(req, config, ["agent", "admin"]);
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new GuardError("invalid_request", "Send a JSON object with url.");
      }
      const input = body as Record<string, unknown>;
      const result = await engine.requestX402({
        url: input.url,
        method: input.method,
        body: input.body,
        id: input.id,
        reason: input.reason,
        task: input.task,
        agent: caller.role === "admin" ? "console" : caller.name,
      });
      sendJson(res, 200, result);
      return;
    }
    const x402ResultMatch = /^\/api\/x402\/result\/([^/]+)$/.exec(path);
    if (method === "GET" && x402ResultMatch) {
      const caller = requireRole(req, config, ["agent", "admin"]);
      const id = decodeURIComponent(x402ResultMatch[1]);
      const view = await engine.getRequest(
        id,
        caller.role === "agent" ? { agent: caller.name } : {},
      );
      if (!view || view.rail !== "x402") {
        throw new GuardError("not_found", `No x402 request with id ${id}.`, 404);
      }
      sendJson(res, 200, {
        payment: view,
        http: view.status === "settled" ? engine.getX402Response(id) : null,
      });
      return;
    }
    const approvalMatch = /^\/api\/admin\/approvals\/([^/]+)$/.exec(path);
    if (method === "POST" && approvalMatch) {
      const caller = requireRole(req, config, ["admin"]);
      const id = decodeURIComponent(approvalMatch[1]);
      const body = await readJson(req);
      const fields =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const decision = fields.decision;
      if (decision !== "approve" && decision !== "deny") {
        throw new GuardError(
          "invalid_request",
          'decision must be "approve" or "deny".',
        );
      }
      // { decision: "approve", txHash } : the human already signed
      // SpendVault.ownerPay in their own wallet; the guard verifies the
      // transaction on-chain instead of holding an owner key.
      if (decision === "approve" && fields.txHash !== undefined) {
        sendJson(res, 200, await engine.approveWithTxHash(id, fields.txHash, caller.name));
        return;
      }
      sendJson(res, 200, await engine.decide(id, decision, caller.name));
      return;
    }
    if (method === "POST" && path === "/api/admin/kill") {
      const caller = requireRole(req, config, ["admin"]);
      const body = await readJson(req);
      const on =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>).on
          : undefined;
      if (typeof on !== "boolean") {
        throw new GuardError("invalid_request", "on must be true or false.");
      }
      const frozenStatus = await engine.setFreeze(on, caller.name);
      sendJson(res, 200, { ...frozenStatus, viewer: { role: caller.role, name: caller.name } });
      return;
    }
    const receiptMatch = /^\/api\/admin\/receipts\/([^/]+)$/.exec(path);
    if (method === "GET" && receiptMatch) {
      requireRole(req, config, ["admin"]);
      const id = decodeURIComponent(receiptMatch[1]);
      const record = engine.snapshot().requests.get(id);
      if (!record) throw new GuardError("not_found", `No payment request with id ${id}.`, 404);
      const receipt = receiptOf(config.policy, record);
      if (!receipt) {
        throw new GuardError(
          "not_settled",
          `Request ${id} is ${record.status}: only a settled payment has a receipt.`,
          409,
        );
      }
      sendJson(res, 200, receipt);
      return;
    }
    if (method === "GET" && path === "/api/admin/export") {
      requireRole(req, config, ["admin"]);
      const style = url.searchParams.get("style") ?? "generic";
      if (style !== "generic" && style !== "xero" && style !== "quickbooks") {
        throw new GuardError("invalid_request", "style must be generic, xero or quickbooks.");
      }
      const today = new Date().toISOString().slice(0, 10);
      const from = url.searchParams.get("from") ?? `${today.slice(0, 7)}-01`;
      const to = url.searchParams.get("to") ?? today;
      if (!DAY.test(from) || !DAY.test(to) || from > to) {
        throw new GuardError(
          "invalid_request",
          "from and to must be days written YYYY-MM-DD, with from on or before to.",
        );
      }
      const text = exportCsv(config.policy, engine.snapshot(), {
        style: style as ExportStyle,
        from,
        to,
      });
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="spendfuse-${style}-${from}-to-${to}.csv"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(text),
      });
      res.end(text);
      return;
    }
    if (method === "GET" && path === "/api/admin/report") {
      requireRole(req, config, ["admin"]);
      const month = url.searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
      if (!MONTH.test(month)) {
        throw new GuardError("invalid_request", "month must be written YYYY-MM.");
      }
      sendJson(res, 200, monthlyReport(config.policy, engine.snapshot(), month));
      return;
    }
    if (method === "GET" && path === "/api/admin/ledger") {
      requireRole(req, config, ["admin"]);
      const entries = readLedger(config.ledgerFile);
      sendJson(res, 200, { verify: verifyLedger(entries), entries });
      return;
    }
    throw new GuardError("not_found", `No route for ${method} ${path}.`, 404);
  }

  return { server, engine };
}
