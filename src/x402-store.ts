// Stored x402 results: when a paid request succeeds, the resource's answer
// is kept (body capped at 200 KB) so the agent can collect it after a human
// approval, or later with the same request id. One JSON file per request,
// in data/x402-responses (gitignored, like the ledger).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface HttpResult {
  status: number;
  contentType: string | null;
  body: string;
  /** True when the resource's answer was longer than 200 KB and was cut. */
  truncated: boolean;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function saveX402Response(dir: string, id: string, http: HttpResult): void {
  if (!SAFE_ID.test(id)) throw new Error("Invalid request id for an x402 response.");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(http), "utf8");
}

export function readX402Response(dir: string, id: string): HttpResult | null {
  if (!SAFE_ID.test(id)) return null;
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<HttpResult>;
    if (
      typeof raw.status !== "number" ||
      typeof raw.body !== "string" ||
      typeof raw.truncated !== "boolean" ||
      !(raw.contentType === null || typeof raw.contentType === "string")
    ) {
      return null;
    }
    return {
      status: raw.status,
      contentType: raw.contentType ?? null,
      body: raw.body,
      truncated: raw.truncated,
    };
  } catch {
    return null;
  }
}
