// Live testnet run on Base Sepolia (chain id 84532) with real testnet USDC
// and throwaway keys. No real money: Base Sepolia ETH and USDC are test
// tokens from a faucet.
//
//   1. node scripts/new-base-sepolia-keys.mjs     (once: writes .env.base-sepolia)
//   2. send Base Sepolia ETH (about 0.01) and testnet USDC (8.5 or more) to
//      the OWNER address it prints — from a faucet, your wallet, anywhere
//   3. node scripts/base-sepolia-live-test.mjs
//
// What it does once the owner address is funded:
// - sends a little testnet ETH to the operator address (gas for the guard);
// - deploys SpendVault (owner = the owner key, operator = the guard's key,
//   limits 5 / 8 / 2 USDC) on Base Sepolia and funds it with 8.5 testnet USDC;
// - starts the real SpendFuse guard in vault mode with ONLY the operator key
//   (no owner key in the guard), over HTTP on 127.0.0.1:3399;
// - runs real payments: 1 USDC automatic (operator transaction), 3 USDC held
//   for approval, paid by the owner's wallet (ownerPay) and verified on-chain
//   by the guard from its transaction hash, then 2 + 2 USDC automatic to the
//   8 USDC daily cap, the next payment denied, the kill switch, the ledger.
// Prints Basescan links for the transactions. Keys are never printed.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  http,
  parseEventLogs,
  parseUnits,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const contractsDir = join(root, "contracts");
const GUARD_PORT = 3398;
const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const EXPLORER = "https://sepolia.basescan.org/tx/";
const ONE = 1_000_000n;

function readEnvFile(file) {
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const fileEnv = readEnvFile(join(root, ".env.base-sepolia"));
const OWNER_KEY = process.env.BASE_SEPOLIA_OWNER_KEY || fileEnv.BASE_SEPOLIA_OWNER_KEY;
const OPERATOR_KEY = process.env.BASE_SEPOLIA_OPERATOR_KEY || fileEnv.BASE_SEPOLIA_OPERATOR_KEY;
if (!OWNER_KEY || !OPERATOR_KEY) {
  console.error(
    "No testnet keys found. Run: node scripts/new-base-sepolia-keys.mjs (it writes .env.base-sepolia).",
  );
  process.exit(1);
}

const publicClient = createPublicClient({ chain: baseSepolia, transport: http(RPC, { timeout: 30_000 }) });
const walletOf = (key) =>
  createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport: http(RPC, { timeout: 30_000 }) });
const owner = walletOf(OWNER_KEY);
const operator = walletOf(OPERATOR_KEY);
const ownerAddress = owner.account.address;
const operatorAddress = operator.account.address;

const tokenAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
];

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) process.exitCode = 1;
}

const cleanups = [];
async function cleanup() {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Best effort.
    }
  }
}

async function main() {
  console.log(`Network: Base Sepolia (84532) via ${RPC}`);
  console.log(`Owner (pays, signs approvals): ${ownerAddress}`);
  console.log(`Operator (the guard's on-chain key): ${operatorAddress}`);

  const [ownerEth, operatorEth, ownerUsdc, operatorUsdc] = await Promise.all([
    publicClient.getBalance({ address: ownerAddress }),
    publicClient.getBalance({ address: operatorAddress }),
    publicClient.readContract({ address: USDC, abi: tokenAbi, functionName: "balanceOf", args: [ownerAddress] }),
    publicClient.readContract({ address: USDC, abi: tokenAbi, functionName: "balanceOf", args: [operatorAddress] }),
  ]);
  const fmtEth = (v) => (Number(v) / 1e18).toFixed(5);
  console.log(`Balances: owner ${fmtEth(ownerEth)} ETH + ${Number(ownerUsdc) / 1e6} USDC · operator ${fmtEth(operatorEth)} ETH + ${Number(operatorUsdc) / 1e6} USDC`);

  const NEED_OWNER_ETH = 4_000_000_000_000_000n; // 0.004 ETH: deploy + transfers + ownerPay + operator gas
  const NEED_OWNER_USDC = 8_600_000n; // 8.6 USDC: 8.5 into the vault + a margin
  if (ownerEth < NEED_OWNER_ETH || ownerUsdc < NEED_OWNER_USDC) {
    console.log("");
    console.log("Waiting for testnet funds — nothing was sent or deployed.");
    if (ownerEth < NEED_OWNER_ETH) console.log(`  Send Base Sepolia ETH to ${ownerAddress} (at least 0.004 ETH; 0.01 is comfortable).`);
    if (ownerUsdc < NEED_OWNER_USDC) console.log(`  Send Base Sepolia USDC (${USDC}) to ${ownerAddress} (at least 8.6 USDC).`);
    console.log("  Faucets need your own login (e.g. Coinbase Developer Platform, Alchemy, Circle, Chainlink).");
    console.log("  Then run this script again.");
    process.exitCode = 2;
    return;
  }

  // Build the contract artifacts (Forge).
  const forge = process.env.FORGE_BIN || (process.platform === "win32" ? join(process.env.USERPROFILE, ".foundry", "bin", "forge.exe") : "forge");
  const built = spawnSyncSafe(forge, ["build"], contractsDir);
  if (!built) throw new Error("forge build failed");
  const vaultArtifact = JSON.parse(readFileSync(join(contractsDir, "out", "SpendVault.sol", "SpendVault.json"), "utf8"));
  const vaultAbi = vaultArtifact.abi;

  const revertName = (error) => {
    if (error instanceof BaseError) {
      const r = error.walk((e) => e instanceof ContractFunctionRevertedError);
      if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? null;
    }
    return null;
  };
  const call = async (wallet, address, abi, functionName, args) => {
    try {
      const { request } = await publicClient.simulateContract({ account: wallet.account, address, abi, functionName, args });
      const hash = await wallet.writeContract(request);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") return { ok: false, errorName: "RevertedReceipt" };
      return { ok: true, hash };
    } catch (error) {
      const name = revertName(error);
      if (name) return { ok: false, errorName: name };
      throw error;
    }
  };

  // 1. A little testnet ETH for the operator's gas.
  if (operatorEth < 800_000_000_000_000n) {
    const hash = await owner.sendTransaction({ to: operatorAddress, value: 1_000_000_000_000_000n });
    await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
    console.log(`Funded the operator with 0.001 testnet ETH: ${EXPLORER}${hash}`);
  }

  // 2. Deploy SpendVault and fund it with 8.5 testnet USDC.
  const deployHash = await owner.deployContract({
    abi: vaultAbi,
    bytecode: vaultArtifact.bytecode.object,
    args: [USDC, ownerAddress, operatorAddress, 5n * ONE, 8n * ONE, 2n * ONE],
  });
  const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash, timeout: 120_000 });
  if (!deployReceipt.contractAddress) throw new Error("SpendVault deployment failed");
  const vault = deployReceipt.contractAddress;
  console.log(`SpendVault deployed: ${vault} (${EXPLORER}${deployHash})`);
  check("SpendVault deployed on Base Sepolia", /^0x[0-9a-fA-F]{40}$/.test(vault), vault);

  const fund = await call(owner, USDC, tokenAbi, "transfer", [vault, 8_500_000n]);
  check("vault funded with 8.5 testnet USDC", fund.ok, fund.ok ? `${EXPLORER}${fund.hash}` : fund.errorName);

  // 3. Start the guard: operator key only, no owner key.
  const policy = {
    asset: { symbol: "USDC", address: USDC, decimals: 6, chainId: 84532, network: "base-sepolia", explorerTx: EXPLORER },
    perTransactionMax: "5",
    dailyMax: "8",
    approvalAbove: "2",
    allowRecipients: [],
    denyRecipients: [],
    allowHosts: [],
    approvalExpirySeconds: 600,
  };
  const workDir = mkdtempSync(join(tmpdir(), "spendfuse-base-sepolia-"));
  writeFileSync(join(workDir, "policy.json"), JSON.stringify(policy, null, 2));
  const AGENT_TOKEN = `agent-${Date.now().toString(36)}-token-1234567890`;
  const ADMIN_TOKEN = `admin-${Date.now().toString(36)}-token-1234567890`;
  const guard = spawn(
    process.execPath,
    [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "server.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        FUSE_POLICY: join(workDir, "policy.json"),
        FUSE_DATA_DIR: join(workDir, "data"),
        FUSE_PORT: String(GUARD_PORT),
        FUSE_HOST: "127.0.0.1",
        FUSE_RPC_URL: RPC,
        FUSE_PRIVATE_KEY: OPERATOR_KEY,
        FUSE_VAULT_ADDRESS: vault,
        FUSE_AGENT_TOKEN: AGENT_TOKEN,
        FUSE_ADMIN_TOKEN: ADMIN_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let guardLog = "";
  guard.stdout.on("data", (d) => (guardLog += d.toString()));
  guard.stderr.on("data", (d) => (guardLog += d.toString()));
  cleanups.push(() => {
    if (!guard.killed) guard.kill();
    rmSync(workDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${GUARD_PORT}`;
  let healthy = false;
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // not up yet
    }
    if (guard.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!healthy) {
    console.error(guardLog);
    throw new Error("the guard did not start");
  }

  const api = async (path, options = {}) => {
    const headers = { Authorization: `Bearer ${options.token ?? AGENT_TOKEN}` };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(base + path, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const pay = (amount, reason) =>
    api("/api/payments", { method: "POST", body: { to: ownerAddress, amount, reason } });
  const approve = (id, body) => api(`/api/admin/approvals/${id}`, { method: "POST", token: ADMIN_TOKEN, body });
  const spentOnChain = () => publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "spentToday" });

  const status0 = await api("/api/status", { token: ADMIN_TOKEN });
  check("guard live in vault mode on Base Sepolia, no owner key", status0.body.mode === "live" && status0.body.vaultAddress?.toLowerCase() === vault.toLowerCase() && status0.body.vaultOwnerKey === false, `vaultOwnerKey=${status0.body.vaultOwnerKey}`);

  // 4. Automatic payment: the guard's operator key sends the tx.
  let res = await pay("1", "base sepolia live: automatic");
  check("automatic 1 USDC settled on Base Sepolia (operator tx)", res.body.status === "settled" && res.body.simulated === false && /^0x[0-9a-f]{64}$/i.test(res.body.txHash ?? ""), `${EXPLORER}${res.body.txHash}`);
  check("chain shows 1 USDC spent", (await spentOnChain()) === ONE, `${await spentOnChain()}`);

  // 5. Above the approval line: pending; the owner's wallet signs ownerPay.
  res = await pay("3", "base sepolia live: needs the owner's wallet");
  const pending = res.body;
  check("3 USDC above the approval line waits as pending", pending.status === "pending" && /^0x[0-9a-f]+$/i.test(pending.ownerPayData ?? ""), `id ${pending.id}`);
  check("nothing spent on-chain while pending", (await spentOnChain()) === ONE, `${await spentOnChain()}`);

  const ownerTxHash = await owner.sendTransaction({ to: vault, data: pending.ownerPayData });
  const ownerReceipt = await publicClient.waitForTransactionReceipt({ hash: ownerTxHash, timeout: 120_000 });
  check("the owner's wallet sent SpendVault.ownerPay", ownerReceipt.status === "success", `${EXPLORER}${ownerTxHash}`);

  const wrong = await approve(pending.id, { decision: "approve", txHash: `0x${"12".repeat(32)}` });
  check("the guard refuses a transaction it cannot find on-chain", wrong.status === 422 && wrong.body.error === "tx_not_verified", `${wrong.status} ${wrong.body.error}`);

  res = await approve(pending.id, { decision: "approve", txHash: ownerTxHash });
  check("the guard verifies the owner's transaction on-chain and records it", res.body.status === "settled" && res.body.txHash === ownerTxHash, `${EXPLORER}${ownerTxHash}`);
  check("chain shows 4 USDC spent", (await spentOnChain()) === 4n * ONE, `${await spentOnChain()}`);

  // 6. Two more automatic payments reach the 8 USDC daily cap.
  res = await pay("2", "base sepolia live: 2 of the day");
  check("2 USDC settled automatically", res.body.status === "settled", `${EXPLORER}${res.body.txHash}`);
  res = await pay("2", "base sepolia live: last 2 of the day");
  check("2 more USDC settled automatically (daily total reaches 8)", res.body.status === "settled", `${EXPLORER}${res.body.txHash}`);
  check("chain shows 8 USDC spent", (await spentOnChain()) === 8n * ONE, `${await spentOnChain()}`);

  res = await pay("0.5", "base sepolia live: over the daily cap");
  check("next payment denied by the guard's daily cap before signing", res.body.status === "denied" && res.body.denyReason === "over_daily_cap", res.body.denyMessage);

  // 7. Kill switch, ledger, and the chain's Paid events.
  await api("/api/admin/kill", { method: "POST", token: ADMIN_TOKEN, body: { on: true } });
  res = await pay("0.5", "base sepolia live: frozen");
  check("guard kill switch denies payments", res.body.status === "denied" && res.body.denyReason === "kill_switch");
  await api("/api/admin/kill", { method: "POST", token: ADMIN_TOKEN, body: { on: false } });

  const ledger = await api("/api/admin/ledger", { token: ADMIN_TOKEN });
  const settled = ledger.body.entries.filter((e) => e.event.type === "payment_settled");
  check("audit ledger intact on testnet", ledger.body.verify?.ok === true && settled.length === 4 && settled.every((e) => /^0x[0-9a-f]{64}$/i.test(e.event.txHash) && e.event.simulated === false), `${ledger.body.verify?.entries} entries, ${settled.length} settlements`);
  const paidEvents = parseEventLogs({
    abi: vaultAbi,
    eventName: "Paid",
    logs: await publicClient.getLogs({ address: vault, fromBlock: deployReceipt.blockNumber }),
  });
  check("the chain's Paid events match the ledger (operator + owner)", paidEvents.length === 4 && paidEvents.some((e) => e.args.byOwner === false) && paidEvents.some((e) => e.args.byOwner === true), `${paidEvents.length} Paid events`);
  console.log(`\nSpendVault on Base Sepolia: https://sepolia.basescan.org/address/${vault}`);
}

function spawnSyncSafe(command, args, cwd) {
  const r = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) console.error(r.stdout, r.stderr);
  return r.status === 0;
}

process.on("SIGINT", async () => {
  await cleanup();
  process.exit(130);
});

try {
  await main();
} catch (error) {
  console.error("Base Sepolia live test failed:", error);
  process.exitCode = 1;
} finally {
  await cleanup();
  const failed = checks.filter((c) => !c.ok).length;
  if (checks.length > 0) console.log(`\n${checks.length - failed}/${checks.length} checks passed.`);
}
