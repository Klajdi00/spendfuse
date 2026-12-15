// x402 (version 2) protocol helpers: the HTTP 402 challenge, choosing an
// option this guard can actually pay (exact scheme, EIP-3009, our token on
// our chain), the EIP-3009 EIP-712 authorization, and the PAYMENT-REQUIRED /
// PAYMENT-SIGNATURE / PAYMENT-RESPONSE headers. Pure: no network, no key.

export interface X402Requirement {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface X402Resource {
  url?: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  [key: string]: unknown;
}

export interface X402Challenge {
  x402Version: 2;
  error?: string;
  resource?: X402Resource;
  accepts: X402Requirement[];
  extensions?: Record<string, unknown>;
}

/** EIP-3009 authorization, as the x402 payload carries it (all strings). */
export interface X402Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

export interface X402Signed {
  signature: string;
  authorization: X402Authorization;
}

/** The URL an agent asked the guard to fetch. */
export interface X402Target {
  url: string;
  method: "GET" | "POST";
  body?: string;
}

/** The EIP-712 domain of the token contract (from the challenge's extra). */
export interface Eip3009Domain {
  name: string;
  version: string;
}

export interface SettlementResponse {
  success?: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
  errorMessage?: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function encodeBase64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function decodeBase64Json(encoded: string | null | undefined): unknown {
  if (typeof encoded !== "string" || encoded.trim().length === 0) return null;
  try {
    const normalized = encoded.trim().replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(normalized, "base64").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * The x402 v2 PaymentRequired object: from the PAYMENT-REQUIRED header
 * (canonical), else from a JSON body. Version 2 only: anything else is null.
 */
export function parseChallenge(
  headers: { get(name: string): string | null },
  bodyText: string,
): X402Challenge | null {
  let raw: unknown = decodeBase64Json(headers.get("payment-required"));
  if (!isRecord(raw)) {
    try {
      raw = JSON.parse(bodyText) as unknown;
    } catch {
      raw = null;
    }
  }
  if (!isRecord(raw) || !Array.isArray(raw.accepts)) return null;
  if (raw.x402Version !== 2) return null;
  return {
    x402Version: 2,
    error: typeof raw.error === "string" ? raw.error : undefined,
    resource: isRecord(raw.resource) ? (raw.resource as X402Resource) : undefined,
    accepts: raw.accepts.filter(isRecord) as unknown as X402Requirement[],
    extensions: isRecord(raw.extensions) ? raw.extensions : undefined,
  };
}

export interface PickOptions {
  chainId: number;
  asset: string;
}

/**
 * The first option in `accepts` this guard can pay: scheme "exact", our
 * chain (`eip155:<chainId>`) and token, EIP-3009 transfer (the default when
 * extra.assetTransferMethod is absent), the default authorization flow, a
 * valid recipient and amount, and the token's EIP-712 domain. Options this
 * guard does not understand (Permit2, ERC-7710, upfront flows, other chains,
 * other tokens) are skipped, never guessed.
 */
export function pickX402Requirement(
  challenge: X402Challenge,
  options: PickOptions,
): X402Requirement | null {
  const network = `eip155:${options.chainId}`;
  for (const req of challenge.accepts) {
    if (req.scheme !== "exact") continue;
    if (req.network !== network) continue;
    if (
      typeof req.asset !== "string" ||
      req.asset.toLowerCase() !== options.asset.toLowerCase()
    ) {
      continue;
    }
    if (typeof req.payTo !== "string" || !ADDRESS.test(req.payTo)) continue;
    if (
      typeof req.amount !== "string" ||
      !/^\d{1,78}$/.test(req.amount) ||
      BigInt(req.amount) <= 0n
    ) {
      continue;
    }
    const extra = isRecord(req.extra) ? req.extra : {};
    if (
      extra.assetTransferMethod !== undefined &&
      extra.assetTransferMethod !== "eip3009"
    ) {
      continue;
    }
    if (
      extra.paymentFlow !== undefined &&
      extra.paymentFlow !== "authorization"
    ) {
      continue;
    }
    if (typeof extra.name !== "string" || extra.name.length === 0) continue;
    if (typeof extra.version !== "string" || extra.version.length === 0) continue;
    if (
      req.maxTimeoutSeconds !== undefined &&
      (typeof req.maxTimeoutSeconds !== "number" ||
        !Number.isFinite(req.maxTimeoutSeconds) ||
        req.maxTimeoutSeconds <= 0)
    ) {
      continue;
    }
    return req;
  }
  return null;
}

export function x402Domain(requirement: X402Requirement): Eip3009Domain | null {
  const extra = isRecord(requirement.extra) ? requirement.extra : {};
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

/** One option in plain words, for messages when no option can be paid. */
export function describeRequirement(req: X402Requirement): string {
  const scheme = typeof req.scheme === "string" ? req.scheme : "?";
  const network = typeof req.network === "string" ? req.network : "?";
  const asset = typeof req.asset === "string" ? req.asset : "?";
  const amount =
    typeof req.amount === "string" && /^\d{1,78}$/.test(req.amount)
      ? req.amount
      : "?";
  const extra = isRecord(req.extra) ? req.extra : {};
  const method =
    typeof extra.assetTransferMethod === "string"
      ? `, ${extra.assetTransferMethod}`
      : "";
  return `${scheme} (${amount} of ${asset} on ${network}${method})`;
}

export function describeRequirements(challenge: X402Challenge): string {
  if (challenge.accepts.length === 0) return "nothing";
  return challenge.accepts.map(describeRequirement).join("; ");
}

/** EIP-712 types of EIP-3009's transferWithAuthorization. */
export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The x402 v2 PaymentPayload object, base64-encoded into PAYMENT-SIGNATURE. */
export function buildPaymentPayload(
  challenge: X402Challenge,
  requirement: X402Requirement,
  signed: X402Signed,
): Record<string, unknown> {
  return {
    x402Version: 2,
    ...(challenge.resource ? { resource: challenge.resource } : {}),
    accepted: requirement,
    payload: {
      signature: signed.signature,
      authorization: signed.authorization,
    },
    ...(challenge.extensions ? { extensions: challenge.extensions } : {}),
  };
}

/** The decoded PAYMENT-RESPONSE header, or null when absent or unreadable. */
export function parseSettlementResponse(
  header: string | null | undefined,
): SettlementResponse | null {
  const raw = decodeBase64Json(header);
  return isRecord(raw) ? (raw as SettlementResponse) : null;
}

/** A 32-byte transaction hash, or null (x402 allows an empty one). */
export function transactionHashOf(
  settlement: SettlementResponse | null,
): string | null {
  return settlement &&
    typeof settlement.transaction === "string" &&
    TX_HASH.test(settlement.transaction)
    ? settlement.transaction
    : null;
}
