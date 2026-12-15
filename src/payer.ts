// The only part that touches money: sending an ERC-20 transfer for an
// approved payment. Two implementations:
// - SimulationPayer: no key, no funds, deterministic fake tx hashes; the
//   default so the guard can be tried safely and tested end to end.
// - ViemPayer: signs and sends the transfer with the guard's own key (which
//   the agent never sees), waits for it to be confirmed, fails on revert.

import { createHash } from "node:crypto";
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

export interface Payer {
  readonly mode: "simulation" | "live";
  readonly network: string;
  pay(instruction: PaymentInstruction): Promise<PaymentResult>;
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
  constructor(private readonly config: LivePayerConfig) {
    const chain = supportedChain(config.chainId);
    this.network = chain.name;
    const transport = http(config.rpcUrl && config.rpcUrl.length > 0 ? config.rpcUrl : undefined);
    const account = privateKeyToAccount(config.privateKey);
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
}
