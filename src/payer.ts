// The only part that touches money: sending an ERC-20 transfer for an
// approved payment, or signing an EIP-3009 authorization for an x402 payment.
// Two implementations:
// - SimulationPayer: no key, no funds, fake signatures and tx hashes; the
//   default so the guard can be tried safely and tested end to end.
// - ViemPayer: signs and sends with the guard's own key (which the agent
//   never sees), waits for confirmation, fails on revert. EIP-3009
//   signatures are real EIP-712 signatures the guard's account can make.

import { createHash, randomBytes } from "node:crypto";
import {
  type Address,
  BaseError,
  type Chain,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  erc20Abi,
  http,
  type Hex,
  keccak256,
  parseEventLogs,
  stringToHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { formatAmount } from "./money.ts";
import { SPEND_VAULT_ABI } from "./vault.ts";
import {
  type Eip3009Domain,
  TRANSFER_WITH_AUTHORIZATION_TYPES,
  type X402Signed,
} from "./x402.ts";

export interface PaymentInstruction {
  requestId: string;
  to: string;
  /** Base units of the asset. */
  amount: bigint;
  memo: string;
}

export interface PaymentResult {
  txHash: string;
  simulated: boolean;
}

export interface X402SignRequest {
  chainId: number;
  asset: `0x${string}`;
  /** The token's EIP-712 domain, as the x402 challenge names it. */
  domain: Eip3009Domain;
  to: `0x${string}`;
  amount: bigint;
  /** Unix seconds. */
  validAfter: number;
  /** Unix seconds. */
  validBefore: number;
}

export interface Payer {
  readonly mode: "simulation" | "live";
  /** "vault": funds sit in SpendVault and the contract enforces the caps. */
  readonly rail?: "eoa" | "vault";
  readonly network: string;
  /** Set in vault mode: the SpendVault contract holding the funds. */
  readonly vaultAddress?: string;
  /** Vault mode: true when the owner key (for approvals above the line) is configured. */
  readonly ownerConfigured?: boolean;
  pay(instruction: PaymentInstruction): Promise<PaymentResult>;
  /**
   * A payment a person approved (above the approval line). Vault mode uses
   * the owner key (SpendVault.ownerPay); an EOA pays the same way as pay().
   */
  payApproved?(instruction: PaymentInstruction): Promise<PaymentResult>;
  /**
   * Vault mode: checks that an on-chain transaction is the owner's payment
   * for this request (a SpendVault Paid event with byOwner=true, this
   * recipient, amount and request id). Used when the human approved with
   * their own wallet and handed the guard the transaction hash.
   */
  verifyApprovedTx?(
    instruction: { requestId: string; to: string; amount: bigint },
    txHash: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Signs an EIP-3009 transferWithAuthorization for an x402 exact payment. */
  signX402(request: X402SignRequest): Promise<X402Signed>;
}

export class SimulationPayer implements Payer {
  readonly mode = "simulation" as const;
  readonly rail = "eoa" as const;
  readonly network: string;
  constructor(network = "simulation") {
    this.network = network;
  }
  async pay({ requestId, to, amount }: PaymentInstruction): Promise<PaymentResult> {
    const txHash =
      "0x" +
      createHash("sha256")
        .update(`simulation:${requestId}:${to.toLowerCase()}:${amount}`)
        .digest("hex");
    return { txHash, simulated: true };
  }
  async signX402(request: X402SignRequest): Promise<X402Signed> {
    // Not a real signature: simulation cannot pay a real x402 server.
    const nonce = `0x${randomBytes(32).toString("hex")}`;
    const signature = `0x${randomBytes(65).toString("hex")}`;
    return {
      signature,
      authorization: {
        from: `0x${"51".repeat(20)}`,
        to: request.to,
        value: request.amount.toString(),
        validAfter: String(request.validAfter),
        validBefore: String(request.validBefore),
        nonce,
      },
    };
  }
}

export interface LivePayerConfig {
  privateKey: Hex;
  /** Optional: a private RPC; the chain's public RPC is the fallback. */
  rpcUrl?: string;
  assetAddress: Address;
  chainId: number;
}

export interface VaultPayerConfig {
  /** The guard's operator key (SpendVault.pay: inside every on-chain limit). */
  operatorKey: Hex;
  /** The human owner's key (SpendVault.ownerPay: approvals above the line). Optional. */
  ownerKey?: Hex;
  rpcUrl?: string;
  chainId: number;
  vaultAddress: Address;
  /** For plain messages: the token's symbol and decimals. */
  symbol: string;
  decimals: number;
}

export function supportedChain(chainId: number): Chain {
  if (chainId === base.id) return base;
  if (chainId === baseSepolia.id) return baseSepolia;
  throw new Error(
    `Live payments support Base (8453) and Base Sepolia (84532) only; policy.asset.chainId is ${chainId}.`,
  );
}

export class ViemPayer implements Payer {
  readonly mode = "live" as const;
  readonly rail = "eoa" as const;
  readonly network: string;
  private readonly wallet;
  private readonly publicClient;
  private readonly account;
  private readonly chain;
  constructor(private readonly config: LivePayerConfig) {
    const chain = supportedChain(config.chainId);
    this.chain = chain;
    this.network = chain.name;
    const transport = http(
      config.rpcUrl && config.rpcUrl.length > 0 ? config.rpcUrl : undefined,
    );
    const account = privateKeyToAccount(config.privateKey);
    this.account = account;
    this.wallet = createWalletClient({ account, chain, transport });
    this.publicClient = createPublicClient({ chain, transport });
  }

  async pay({ to, amount }: PaymentInstruction): Promise<PaymentResult> {
    const hash = await this.wallet.writeContract({
      address: this.config.assetAddress,
      abi: erc20Abi,
      functionName: "transfer",
      args: [to as Address, amount],
    });
    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash,
      timeout: 60_000,
    });
    if (receipt.status !== "success") {
      throw new Error(`The transfer reverted on-chain (transaction ${hash}).`);
    }
    return { txHash: hash, simulated: false };
  }

  async signX402(request: X402SignRequest): Promise<X402Signed> {
    if (request.chainId !== this.chain.id) {
      throw new Error(
        `This x402 payment is on chain ${request.chainId}; the guard's wallet is on ${this.network} (${this.chain.id}).`,
      );
    }
    if (request.asset.toLowerCase() !== this.config.assetAddress.toLowerCase()) {
      throw new Error(
        "This x402 payment asks for a different token than the one the guard pays.",
      );
    }
    const nonce = `0x${randomBytes(32).toString("hex")}` as const;
    const signature = await this.wallet.signTypedData({
      account: this.account,
      domain: {
        name: request.domain.name,
        version: request.domain.version,
        chainId: request.chainId,
        verifyingContract: request.asset,
      },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: this.account.address,
        to: request.to,
        value: request.amount,
        validAfter: BigInt(request.validAfter),
        validBefore: BigInt(request.validBefore),
        nonce,
      },
    });
    return {
      signature,
      authorization: {
        from: this.account.address,
        to: request.to,
        value: request.amount.toString(),
        validAfter: String(request.validAfter),
        validBefore: String(request.validBefore),
        nonce,
      },
    };
  }
}

function makeVaultWallet(key: Hex, chain: Chain, transport: ReturnType<typeof http>) {
  return createWalletClient({ account: privateKeyToAccount(key), chain, transport });
}

type VaultWallet = ReturnType<typeof makeVaultWallet>;

/** A SpendVault refusal, in plain words; null when the error is not one. */
function explainVaultRevert(
  error: unknown,
  meta: { symbol: string; decimals: number },
): string | null {
  let name: string | null = null;
  let args: readonly unknown[] = [];
  if (error instanceof BaseError) {
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      if (reverted.data?.errorName) {
        name = reverted.data.errorName;
        args = reverted.data.args ?? [];
      }
    }
  }
  if (!name && error && typeof error === "object") {
    const data = (error as { cause?: { data?: unknown } }).cause?.data;
    if (typeof data === "string" && data.startsWith("0x")) {
      try {
        const decoded = decodeErrorResult({ abi: SPEND_VAULT_ABI, data: data as Hex });
        name = decoded.errorName;
        args = decoded.args ?? [];
      } catch {
        // Not a SpendVault error: fall through to null.
      }
    }
  }
  if (!name) return null;
  const amount = (v: unknown) =>
    formatAmount(typeof v === "bigint" ? v : 0n, meta.decimals);
  switch (name) {
    case "VaultPaused":
      return "on-chain: the SpendVault is paused (the owner's kill switch). Nothing was paid.";
    case "NotOperator":
      return "on-chain: this key is not the SpendVault's operator. Nothing was paid.";
    case "NotOwner":
      return "on-chain: this key is not the SpendVault's owner (only the owner can approve payments above the line). Nothing was paid.";
    case "BadRecipient":
      return `on-chain: the SpendVault refused that recipient (${String(args[0])}). Nothing was paid.`;
    case "ZeroAmount":
      return "on-chain: the SpendVault refused a zero amount. Nothing was paid.";
    case "ZeroAddress":
      return "on-chain: the SpendVault refused a zero address. Nothing was paid.";
    case "BadPolicy":
      return "on-chain: the SpendVault refused that policy change. Nothing was paid.";
    case "RecipientDenied":
      return `on-chain: ${String(args[0])} is on the SpendVault's deny list. Nothing was paid.`;
    case "RecipientNotAllowed":
      return `on-chain: ${String(args[0])} is not on the SpendVault's allowlist. Nothing was paid.`;
    case "OverPerTransactionCap":
      return `on-chain: ${amount(args[0])} ${meta.symbol} is above the SpendVault's per-payment cap of ${amount(args[1])} ${meta.symbol}. Nothing was paid.`;
    case "OverDailyCap":
      return `on-chain: today's spending (${amount(args[0])} ${meta.symbol}) plus ${amount(args[1])} ${meta.symbol} would exceed the SpendVault's daily cap of ${amount(args[2])} ${meta.symbol}. Nothing was paid.`;
    case "ApprovalRequired":
      return `on-chain: the SpendVault requires the owner's approval above ${amount(args[1])} ${meta.symbol} (this payment is ${amount(args[0])} ${meta.symbol}). Nothing was paid.`;
    case "TransferFailed":
      return `on-chain: the SpendVault could not transfer ${amount(args[1])} ${meta.symbol} (is its balance too low?). Nothing was paid.`;
    default:
      return `on-chain: the SpendVault refused the payment (${name}). Nothing was paid.`;
  }
}

/**
 * Vault mode: the money sits in the SpendVault contract, which enforces the
 * per-payment cap, the daily cap, both lists and the pause on-chain. `pay`
 * uses the operator key (refused above the approval line by the contract);
 * `payApproved` uses the owner key (ownerPay) after a person approved.
 */
export class VaultPayer implements Payer {
  readonly mode = "live" as const;
  readonly rail = "vault" as const;
  readonly network: string;
  readonly vaultAddress: `0x${string}`;
  readonly ownerConfigured: boolean;
  private readonly publicClient;
  private readonly operatorWallet: VaultWallet;
  private readonly ownerWallet: VaultWallet | null;
  private readonly meta: { symbol: string; decimals: number };

  constructor(config: VaultPayerConfig) {
    const chain = supportedChain(config.chainId);
    this.network = chain.name;
    this.vaultAddress = config.vaultAddress;
    this.meta = { symbol: config.symbol, decimals: config.decimals };
    const transport = http(
      config.rpcUrl && config.rpcUrl.length > 0 ? config.rpcUrl : undefined,
    );
    this.publicClient = createPublicClient({ chain, transport });
    this.operatorWallet = makeVaultWallet(config.operatorKey, chain, transport);
    this.ownerWallet = config.ownerKey
      ? makeVaultWallet(config.ownerKey, chain, transport)
      : null;
    this.ownerConfigured = this.ownerWallet !== null;
  }

  async pay(instruction: PaymentInstruction): Promise<PaymentResult> {
    return this.send(this.operatorWallet, "pay", instruction);
  }

  async payApproved(instruction: PaymentInstruction): Promise<PaymentResult> {
    if (!this.ownerWallet) {
      throw new Error(
        "This payment needs the owner's approval on-chain, but no owner key is configured on the guard (FUSE_VAULT_OWNER_KEY). Have the owner call SpendVault.ownerPay directly. Nothing was paid.",
      );
    }
    return this.send(this.ownerWallet, "ownerPay", instruction);
  }

  private async send(
    wallet: VaultWallet,
    functionName: "pay" | "ownerPay",
    instruction: PaymentInstruction,
  ): Promise<PaymentResult> {
    const ref = keccak256(stringToHex(instruction.requestId));
    const args = [instruction.to as Address, instruction.amount, ref] as const;
    let hash: Hex;
    try {
      // Simulate first: a revert is explained in plain words and costs no gas.
      const { request } = await this.publicClient.simulateContract({
        account: wallet.account,
        address: this.vaultAddress,
        abi: SPEND_VAULT_ABI,
        functionName,
        args,
      });
      hash = await wallet.writeContract(request);
    } catch (error) {
      const explained = explainVaultRevert(error, this.meta);
      if (explained) throw new Error(explained);
      throw error;
    }
    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash,
      timeout: 60_000,
    });
    if (receipt.status !== "success") {
      throw new Error(
        `on-chain: the SpendVault transaction reverted (${hash}). Nothing was paid.`,
      );
    }
    return { txHash: hash, simulated: false };
  }

  async verifyApprovedTx(
    { requestId, to, amount }: { requestId: string; to: string; amount: bigint },
    txHash: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return { ok: false, reason: "That is not a transaction hash." };
    }
    let receipt;
    try {
      receipt = await this.publicClient.waitForTransactionReceipt({
        hash: txHash as Hex,
        timeout: 60_000,
      });
    } catch {
      return {
        ok: false,
        reason:
          "That transaction was not found on-chain (yet). Wait a moment and try again.",
      };
    }
    if (receipt.status !== "success") {
      return { ok: false, reason: "That transaction reverted on-chain; nothing was paid." };
    }
    if (receipt.to?.toLowerCase() !== this.vaultAddress.toLowerCase()) {
      return { ok: false, reason: "That transaction did not call the SpendVault contract." };
    }
    const ref = keccak256(stringToHex(requestId));
    let match: unknown;
    try {
      const paid = parseEventLogs({
        abi: SPEND_VAULT_ABI,
        eventName: "Paid",
        logs: receipt.logs,
      });
      match = paid.find((log) => {
        const args = log.args as unknown as {
          byOwner?: boolean;
          to?: string;
          amount?: bigint;
          ref?: string;
        };
        return (
          log.address.toLowerCase() === this.vaultAddress.toLowerCase() &&
          args.byOwner === true &&
          typeof args.to === "string" &&
          args.to.toLowerCase() === to.toLowerCase() &&
          args.amount === amount &&
          args.ref === ref
        );
      });
    } catch {
      match = undefined;
    }
    if (!match) {
      return {
        ok: false,
        reason:
          "That transaction does not contain the owner's payment for this request (no matching SpendVault Paid event with byOwner=true). Nothing was recorded.",
      };
    }
    return { ok: true };
  }

  async signX402(): Promise<X402Signed> {
    throw new Error(
      "x402 payments are not available in vault mode yet: the money sits in the SpendVault contract, while x402 needs a wallet that signs EIP-3009 itself. Use an EOA guard key for x402. Nothing was paid.",
    );
  }
}
