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
  type Chain,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  http,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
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
  readonly network: string;
  pay(instruction: PaymentInstruction): Promise<PaymentResult>;
  /** Signs an EIP-3009 transferWithAuthorization for an x402 exact payment. */
  signX402(request: X402SignRequest): Promise<X402Signed>;
}

export class SimulationPayer implements Payer {
  readonly mode = "simulation" as const;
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

export function supportedChain(chainId: number): Chain {
  if (chainId === base.id) return base;
  if (chainId === baseSepolia.id) return baseSepolia;
  throw new Error(
    `Live payments support Base (8453) and Base Sepolia (84532) only; policy.asset.chainId is ${chainId}.`,
  );
}

export class ViemPayer implements Payer {
  readonly mode = "live" as const;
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
