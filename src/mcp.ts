// MCP server (stdio) for agents: the tools are pay, payment_status and
// guard_status. Every call goes to the running SpendFuse guard over HTTP
// with the agent token; the agent never sees the wallet key or the policy
// file. Point Claude Code, Codex or any MCP client at: npx tsx src/mcp.ts
// with FUSE_URL (default http://127.0.0.1:3300) and FUSE_AGENT_TOKEN set.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE = (process.env.FUSE_URL ?? "http://127.0.0.1:3300").replace(/\/+$/, "");
const TOKEN = process.env.FUSE_AGENT_TOKEN ?? "";

interface CallResult {
  ok: boolean;
  status: number;
  body: unknown;
}

async function call(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<CallResult> {
  if (!TOKEN) {
    return {
      ok: false,
      status: 0,
      body: {
        error: "not_configured",
        message:
          "Set FUSE_AGENT_TOKEN in this MCP server's environment to the guard's agent token.",
      },
    };
  }
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const parsed: unknown = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: parsed };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: {
        error: "guard_unreachable",
        message: `The SpendFuse guard at ${BASE} did not answer. Is it running (npm start)? ${error instanceof Error ? error.message : ""}`.trim(),
      },
    };
  }
}

function reply(result: CallResult) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result.body, null, 2),
      },
    ],
    isError: !result.ok,
  };
}

const server = new McpServer({ name: "spendfuse", version: "0.1.0" });

server.registerTool(
  "pay",
  {
    title: "Pay with guardrails",
    description:
      "Ask the SpendFuse guard to pay the asset (USDC) to a wallet address. The guard enforces the spending policy before signing anything: hard per-payment and daily caps (answer: status 'denied' with the rule that said no), a person's approval above the approval line (answer: status 'pending' until a human approves or denies in the console), and the kill switch. 'settled' means the money is paid. 'pending' means tell the user to approve it in the SpendFuse console, then check payment_status. Pass request_id to retry safely: the same id never pays twice.",
    inputSchema: {
      to: z
        .string()
        .describe("Recipient wallet address: 0x followed by 40 hex characters."),
      amount: z
        .string()
        .describe('Amount in USDC, written as text, for example "1.50".'),
      reason: z
        .string()
        .optional()
        .describe("Why the agent wants to pay. Shown to the person who approves."),
      task: z
        .string()
        .optional()
        .describe("Optional task or project tag (80 characters at most), e.g. the ticket you are working on. Shown to approvers and in finance exports."),
      request_id: z
        .string()
        .optional()
        .describe(
          "Your own id for this payment (1-64 letters, digits, hyphens or underscores). Retrying with the same id never pays twice.",
        ),
    },
  },
  async ({ to, amount, reason, task, request_id }) => {
    const result = await call("POST", "/api/payments", {
      to,
      amount,
      reason,
      task,
      id: request_id,
    });
    return reply(result);
  },
);

server.registerTool(
  "payment_status",
  {
    title: "Check a payment",
    description:
      "Get a payment request by id: pending (waiting for a person), settled (paid), failed, denied or expired.",
    inputSchema: { id: z.string().describe("The payment request id.") },
  },
  async ({ id }) =>
    reply(await call("GET", `/api/payments/${encodeURIComponent(id)}`)),
);

server.registerTool(
  "fetch_paid_url",
  {
    title: "Fetch an x402 URL through the guard",
    description:
      "Ask the SpendFuse guard to fetch a URL that may require an x402 payment (HTTP 402 with stablecoin, paid per call). Free URLs are returned untouched (payment is null). For a paid URL the guard reads the x402 challenge and applies the same policy as any payment: hard caps, allowlist, kill switch, and a person's approval above the approval line. When settled, the resource's answer is in http.status, http.contentType and http.body. When pending, tell the user to approve it in the SpendFuse console, then call x402_result with the payment id to collect the answer. When denied or failed, payment.denyMessage says why in plain words. Pass request_id to retry safely.",
    inputSchema: {
      url: z.string().describe("The full https:// URL to fetch (http://localhost is allowed for local tests)."),
      method: z.enum(["GET", "POST"]).optional().describe('HTTP method; default "GET".'),
      body: z
        .string()
        .optional()
        .describe('For POST: the JSON request body as text (64 KB at most).'),
      reason: z.string().optional().describe("Why the agent wants this resource; shown to the approver."),
      task: z
        .string()
        .optional()
        .describe("Optional task or project tag (80 characters at most), e.g. the ticket you are working on. Shown to approvers and in finance exports."),
      request_id: z
        .string()
        .optional()
        .describe("Your own id for this fetch (1-64 letters, digits, hyphens or underscores). Retrying with the same id never pays twice."),
    },
  },
  async ({ url, method, body, reason, task, request_id }) => {
    const result = await call("POST", "/api/x402/fetch", {
      url,
      method,
      body,
      reason,
      task,
      id: request_id,
    });
    return reply(result);
  },
);

server.registerTool(
  "x402_result",
  {
    title: "Collect an x402 result",
    description:
      "Get a payment request and, once it is settled, the stored answer of the x402 resource (http.status, http.contentType, http.body). Use it after fetch_paid_url answered pending and a person approved it.",
    inputSchema: { id: z.string().describe("The payment request id from fetch_paid_url.") },
  },
  async ({ id }) =>
    reply(await call("GET", `/api/x402/result/${encodeURIComponent(id)}`)),
);

server.registerTool(
  "guard_status",
  {
    title: "Guard status",
    description:
      "See whether spending is frozen, today's budget (spent, waiting, remaining), the policy limits, your own agent limits and totals, and your requests waiting for human approval.",
    inputSchema: {},
  },
  async () => reply(await call("GET", "/api/status")),
);

const transport = new StdioServerTransport();
await server.connect(transport);
