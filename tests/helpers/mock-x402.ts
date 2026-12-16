// A tiny local x402 (v2) resource server for tests: answers 402 with a
// PAYMENT-REQUIRED challenge, accepts a PAYMENT-SIGNATURE retry with a
// PAYMENT-RESPONSE settlement, and records what it received. It does not
// verify signatures (the guard's simulation signatures are fake on purpose);
// the real EIP-712 signature is checked in tests/x402.test.ts.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type PaidMode = "ok" | "ask_again" | "error500" | "settlement_failed" | "no_settlement_header";

export interface MockConfig {
  price: string;
  payTo: string;
  asset: string;
  network: string;
  name?: string;
  version?: string;
  description?: string;
  /** When true, the resource is free: 200 with no payment asked. */
  free?: boolean;
  paidMode?: PaidMode;
  /** Extra fields merged into the challenge's accepts[0] (e.g. permit2). */
  extraOverride?: Record<string, unknown>;
  /** Wait this long before answering an unpaid request (the 402 probe). */
  probeDelayMs?: number;
  /** Wait this long before answering a request that carries a payment. */
  paidDelayMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface PaidAttempt {
  header: string;
  payload: {
    x402Version?: number;
    accepted?: Record<string, unknown>;
    payload?: {
      signature?: string;
      authorization?: Record<string, string>;
    };
  };
  method: string;
  body: string;
}

export interface MockX402 {
  url: string;
  probes: number;
  paidAttempts: PaidAttempt[];
  config: MockConfig;
  setConfig(partial: Partial<MockConfig>): void;
  close(): Promise<void>;
}

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startMockX402(initial: MockConfig): Promise<MockX402> {
  const state = {
    config: { ...initial },
    probes: 0,
    paidAttempts: [] as PaidAttempt[],
    url: "",
  };

  const challenge = () => {
    const c = state.config;
    return {
      x402Version: 2,
      error: "PAYMENT-SIGNATURE header is required",
      resource: {
        url: state.url,
        description: c.description ?? "Premium market data",
        mimeType: "application/json",
      },
      accepts: [
        {
          scheme: "exact",
          network: c.network,
          amount: c.price,
          asset: c.asset,
          payTo: c.payTo,
          maxTimeoutSeconds: 60,
          extra: {
            name: c.name ?? "USDC",
            version: c.version ?? "2",
            ...(c.extraOverride ?? {}),
          },
        },
      ],
    };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const c = state.config;
    const body = await readBody(req);
    const method = req.method ?? "GET";
    const signed = typeof req.headers["payment-signature"] === "string";
    const delay = signed ? c.paidDelayMs : c.probeDelayMs;
    if (delay) await sleep(delay);

    if (c.free) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ hello: "free data" }));
      return;
    }

    const header = req.headers["payment-signature"];
    if (typeof header !== "string" || header.length === 0) {
      state.probes += 1;
      res.writeHead(402, {
        "Content-Type": "application/json",
        "PAYMENT-REQUIRED": base64(challenge()),
      });
      res.end("{}");
      return;
    }

    let payload: PaidAttempt["payload"] = {};
    try {
      payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as PaidAttempt["payload"];
    } catch {
      // Kept as an empty payload: the mode decides what happens next.
    }
    state.paidAttempts.push({ header, payload, method, body });

    const mode = c.paidMode ?? "ok";
    if (mode === "ask_again") {
      res.writeHead(402, {
        "Content-Type": "application/json",
        "PAYMENT-REQUIRED": base64(challenge()),
      });
      res.end("{}");
      return;
    }
    if (mode === "settlement_failed") {
      res.writeHead(402, {
        "Content-Type": "application/json",
        "PAYMENT-RESPONSE": base64({
          success: false,
          errorReason: "insufficient_funds",
          errorMessage: "not enough USDC",
          transaction: "",
          network: c.network,
        }),
      });
      res.end("{}");
      return;
    }
    if (mode === "error500") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("upstream exploded");
      return;
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (mode !== "no_settlement_header") {
      headers["PAYMENT-RESPONSE"] = base64({
        success: true,
        transaction: `0x${"ab".repeat(32)}`,
        network: c.network,
        payer: payload.payload?.authorization?.from ?? null,
      });
    }
    res.writeHead(200, headers);
    res.end(
      JSON.stringify({
        data: "premium market data",
        paidWith: payload.payload?.authorization?.value ?? null,
        receivedBody: body.length > 0 ? body : null,
      }),
    );
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  state.url = `http://127.0.0.1:${port}/data`;

  const mock: MockX402 = {
    url: state.url,
    get probes() {
      return state.probes;
    },
    get paidAttempts() {
      return state.paidAttempts;
    },
    get config() {
      return state.config;
    },
    setConfig(partial: Partial<MockConfig>) {
      state.config = { ...state.config, ...partial };
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
  return mock;
}
