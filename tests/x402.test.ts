import { describe, expect, it } from "vitest";
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ViemPayer } from "../src/payer.ts";
import {
  buildPaymentPayload,
  decodeBase64Json,
  describeRequirements,
  encodeBase64Json,
  parseChallenge,
  parseSettlementResponse,
  pickX402Requirement,
  TRANSFER_WITH_AUTHORIZATION_TYPES,
  transactionHashOf,
  x402Domain,
  type X402Challenge,
  type X402Requirement,
} from "../src/x402.ts";

const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const PAYTO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
const NETWORK = "eip155:84532";
const TX = `0x${"ab".repeat(32)}`;

const req = (over: Partial<X402Requirement> = {}): X402Requirement => ({
  scheme: "exact",
  network: NETWORK,
  amount: "10000",
  asset: ASSET,
  payTo: PAYTO,
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
  ...over,
});

const challengeOf = (accepts: X402Requirement[]): X402Challenge => ({
  x402Version: 2,
  resource: {
    url: "https://api.example.com/premium-data",
    description: "Premium data",
  },
  accepts,
});

describe("base64 JSON and the challenge", () => {
  it("round-trips JSON and answers null for junk", () => {
    const encoded = encodeBase64Json({ a: 1, b: ["x"] });
    expect(decodeBase64Json(encoded)).toEqual({ a: 1, b: ["x"] });
    expect(decodeBase64Json(null)).toBeNull();
    expect(decodeBase64Json("")).toBeNull();
    expect(decodeBase64Json("!!!not base64 json")).toBeNull();
    // base64url spelling is read too.
    expect(
      decodeBase64Json(encoded.replace(/\+/g, "-").replace(/\//g, "_")),
    ).toEqual({ a: 1, b: ["x"] });
  });

  it("reads the PAYMENT-REQUIRED header first", () => {
    const raw = {
      x402Version: 2,
      error: "pay up",
      resource: { url: "https://api.example.com/x", description: "X" },
      accepts: [req()],
      extensions: { bazaar: { info: {} } },
    };
    const headers = new Headers({ "PAYMENT-REQUIRED": encodeBase64Json(raw) });
    const parsed = parseChallenge(headers, "not json");
    expect(parsed).toEqual({
      x402Version: 2,
      error: "pay up",
      resource: raw.resource,
      accepts: [req()],
      extensions: raw.extensions,
    });
  });

  it("falls back to a JSON body, and refuses anything that is not x402 v2", () => {
    const body = JSON.stringify({ x402Version: 2, accepts: [req()] });
    const fromBody = parseChallenge(new Headers(), body);
    expect(fromBody?.accepts).toHaveLength(1);
    expect(fromBody?.resource).toBeUndefined();

    // Wrong header, good body: the body is used.
    const fromFallback = parseChallenge(
      new Headers({ "PAYMENT-REQUIRED": "garbage" }),
      body,
    );
    expect(fromFallback?.accepts).toHaveLength(1);

    // v1 and other versions are not supported.
    expect(
      parseChallenge(
        new Headers(),
        JSON.stringify({ x402Version: 1, accepts: [req()] }),
      ),
    ).toBeNull();
    expect(parseChallenge(new Headers(), "{}")).toBeNull();
    expect(parseChallenge(new Headers(), "nope")).toBeNull();
    expect(
      parseChallenge(new Headers(), JSON.stringify({ x402Version: 2 })),
    ).toBeNull();
    // Non-object entries in accepts are dropped, not trusted.
    const mixed = parseChallenge(
      new Headers(),
      JSON.stringify({ x402Version: 2, accepts: [null, "x", req()] }),
    );
    expect(mixed?.accepts).toEqual([req()]);
  });
});

describe("pickX402Requirement", () => {
  const opts = { chainId: 84532, asset: ASSET };

  it("picks the exact EIP-3009 option for our token and chain", () => {
    expect(pickX402Requirement(challengeOf([req()]), opts)).toEqual(req());
    // Token address case does not matter; explicit eip3009 + authorization are fine.
    expect(
      pickX402Requirement(
        challengeOf([
          req({
            asset: ASSET.toLowerCase(),
            extra: {
              name: "USDC",
              version: "2",
              assetTransferMethod: "eip3009",
              paymentFlow: "authorization",
            },
          }),
        ]),
        opts,
      ),
    ).not.toBeNull();
    // No maxTimeoutSeconds is acceptable (60 is used).
    expect(
      pickX402Requirement(challengeOf([req({ maxTimeoutSeconds: undefined })]), opts),
    ).not.toBeNull();
  });

  it("skips options this guard cannot pay: other chain, token, scheme, method or flow", () => {
    const bad: Array<Partial<X402Requirement>> = [
      { scheme: "upto" },
      { network: "eip155:8453" },
      { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" },
      { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
      { payTo: "0x1234" },
      { amount: "0" },
      { amount: "-5" },
      { amount: "10.5" },
      { amount: "10000 " },
      { extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" } },
      { extra: { assetTransferMethod: "erc7710", name: "USDC", version: "2" } },
      { extra: { paymentFlow: "upfront", name: "USDC", version: "2" } },
      { extra: { paymentFlow: "escrow", name: "USDC", version: "2" } },
      { extra: { version: "2" } },
      { extra: { name: "USDC" } },
      { extra: {} },
      { maxTimeoutSeconds: 0 },
      { maxTimeoutSeconds: -10 },
    ];
    for (const over of bad) {
      expect(
        pickX402Requirement(challengeOf([req(over)]), opts),
        JSON.stringify(over),
      ).toBeNull();
    }
    expect(pickX402Requirement(challengeOf([]), opts)).toBeNull();
  });

  it("takes the first payable option when several are offered", () => {
    const good = req({ amount: "20000" });
    const list = [
      req({ scheme: "upto" }),
      req({ network: "eip155:8453" }),
      req({ extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" } }),
      good,
      req({ amount: "990000" }),
    ];
    expect(pickX402Requirement(challengeOf(list), opts)).toBe(good);
  });

  it("reads the EIP-712 domain and describes options in plain words", () => {
    expect(x402Domain(req())).toEqual({ name: "USDC", version: "2" });
    expect(x402Domain(req({ extra: {} }))).toBeNull();
    expect(x402Domain(req({ extra: { name: "USDC" } }))).toBeNull();
    const text = describeRequirements(
      challengeOf([
        req({ scheme: "upto", amount: "5000", extra: { assetTransferMethod: "permit2", name: "USDC", version: "2" } }),
        req({ network: "eip155:8453", amount: "4", asset: ASSET }),
      ]),
    );
    expect(text).toContain("upto (5000 of");
    expect(text).toContain("permit2");
    expect(text).toContain("eip155:8453");
    expect(describeRequirements(challengeOf([]))).toBe("nothing");
  });
});

describe("payment payload and settlement response", () => {
  it("builds the x402 v2 PaymentPayload with resource, accepted and payload", () => {
    const signed = {
      signature: `0x${"1".repeat(130)}`,
      authorization: {
        from: PAYTO,
        to: PAYTO,
        value: "10000",
        validAfter: "100",
        validBefore: "160",
        nonce: `0x${"2".repeat(64)}`,
      },
    };
    const challenge = challengeOf([req()]);
    challenge.extensions = { bazaar: { info: { a: 1 } } };
    expect(buildPaymentPayload(challenge, req(), signed)).toEqual({
      x402Version: 2,
      resource: challenge.resource,
      accepted: req(),
      payload: { signature: signed.signature, authorization: signed.authorization },
      extensions: challenge.extensions,
    });
    // No resource, no extensions: neither key is invented.
    const bare = buildPaymentPayload({ x402Version: 2, accepts: [req()] }, req(), signed);
    expect(Object.keys(bare).sort()).toEqual(["accepted", "payload", "x402Version"]);
  });

  it("reads a settlement header and only accepts a real 32-byte transaction hash", () => {
    const ok = parseSettlementResponse(
      encodeBase64Json({ success: true, transaction: TX, network: NETWORK, payer: PAYTO }),
    );
    expect(ok).toMatchObject({ success: true, transaction: TX });
    expect(transactionHashOf(ok)).toBe(TX);

    expect(transactionHashOf(parseSettlementResponse(encodeBase64Json({ success: true, transaction: "" })))).toBeNull();
    expect(transactionHashOf(parseSettlementResponse(encodeBase64Json({ success: true, transaction: "0x1234" })))).toBeNull();
    expect(transactionHashOf(parseSettlementResponse(null))).toBeNull();
    expect(parseSettlementResponse("not json")).toBeNull();
  });
});

describe("ViemPayer.signX402", () => {
  // A well-known test key (Hardhat/Anvil #1): no real funds, never used for money.
  const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
  const account = privateKeyToAccount(KEY);

  it("signs a real EIP-712 EIP-3009 authorization the payer's account recovers to", async () => {
    const payer = new ViemPayer({
      privateKey: KEY,
      assetAddress: ASSET,
      chainId: 84532,
    });
    expect(payer.mode).toBe("live");
    const signed = await payer.signX402({
      chainId: 84532,
      asset: ASSET,
      domain: { name: "USDC", version: "2" },
      to: PAYTO,
      amount: 10_000n,
      validAfter: 1_700_000_000,
      validBefore: 1_700_000_060,
    });
    expect(signed.signature).toMatch(/^0x[0-9a-f]{130}$/i);
    expect(signed.authorization).toMatchObject({
      from: account.address,
      to: PAYTO,
      value: "10000",
      validAfter: "1700000000",
      validBefore: "1700000060",
    });
    expect(signed.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    const recovered = await recoverTypedDataAddress({
      domain: {
        name: "USDC",
        version: "2",
        chainId: 84532,
        verifyingContract: ASSET,
      },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: signed.authorization.from as `0x${string}`,
        to: PAYTO as `0x${string}`,
        value: 10_000n,
        validAfter: 1_700_000_000n,
        validBefore: 1_700_000_060n,
        nonce: signed.authorization.nonce as `0x${string}`,
      },
      signature: signed.signature as `0x${string}`,
    });
    expect(recovered.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it("refuses another chain or another token", async () => {
    const payer = new ViemPayer({
      privateKey: KEY,
      assetAddress: ASSET,
      chainId: 84532,
    });
    const base = {
      chainId: 84532,
      asset: ASSET,
      domain: { name: "USDC", version: "2" },
      to: PAYTO as `0x${string}`,
      amount: 1n,
      validAfter: 1,
      validBefore: 2,
    };
    await expect(payer.signX402({ ...base, chainId: 8453 })).rejects.toThrow(/chain 8453/);
    await expect(
      payer.signX402({
        ...base,
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      }),
    ).rejects.toThrow(/different token/);
  });
});
