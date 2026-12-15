// Live end-to-end proof on a real EVM chain, local and free: starts Anvil
// (chain id 84532 like Base Sepolia), deploys the MockUSDC token and the
// SpendVault contract, funds the vault, then drives the real SpendFuse guard
// in vault mode over HTTP with throwaway test keys. No real money, no
// network: every transaction here is a real EVM transaction.
//
// Needs Foundry (forge + anvil) on PATH or in ~/.foundry/bin, and once:
//   node scripts/vault-live-test.mjs
//
// What it proves:
// 1. On-chain limits hold even when the guard is bypassed: with the operator
//    key alone, a payment above the per-payment cap, above the approval line,
//    above the daily cap, to an unlisted address or while paused is refused
//    by the contract itself.
// 2. The guard in vault mode: an automatic payment goes through the operator
//    key; a payment above the approval line waits, then the admin's approval
//    is paid by the owner key (ownerPay); the daily cap stops the next one;
//    the guard's kill switch stops payments; and an on-chain pause by the
//    owner stops even a payment the guard's policy would allow (recorded as
//    failed with the contract's reason, nothing spent).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  parseEventLogs,
  parseUnits,
  stringToHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const contractsDir = join(root, "contracts");
const ANVIL_PORT = 8611;
const GUARD_PORT = 3399;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const HOME = homedir();

// Well-known Anvil development keys. They hold no real money, ever.
const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  operator: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  recipient: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  other: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
};

function findTool(name) {
  const names = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  const dirs = [
    process.env[`${name.toUpperCase()}_BIN`] ? dirname(process.env[`${name.toUpperCase()}_BIN`]) : null,
    join(HOME, ".foundry", "bin"),
    ...(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":"),
  ].filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const candidate = join(dir, n);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`${name} not found. Install Foundry (https://getfoundry.sh) and try again.`);
}

const forge = findTool("forge");
const anvil = findTool("anvil");

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) process.exitCode = 1;
}

const cleanups = [];
async function cleanup() {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort cleanup.
    }
  }
}
process.on("SIGINT", async () => {
  await cleanup();
  process.exit(130);
});

async function main() {
  // 1. Build the contracts with Foundry.
  console.log("Building the contracts with forge…");
  const built = spawnSync(forge, ["build"], { cwd: contractsDir, encoding: "utf8" });
  if (built.status !== 0) {
    console.error(built.stdout, built.stderr);
    throw new Error("forge build failed");
  }
  const vaultArtifact = JSON.parse(
    readFileSync(join(contractsDir, "out", "SpendVault.sol", "SpendVault.json"), "utf8"),
  );
  const tokenArtifact = JSON.parse(
    readFileSync(join(contractsDir, "out", "MockUSDC.sol", "MockUSDC.json"), "utf8"),
  );
  const vaultAbi = vaultArtifact.abi;
  const tokenAbi = tokenArtifact.abi;

  // 2. Start Anvil (a real EVM, chain id 84532 like Base Sepolia).
  console.log(`Starting anvil on ${RPC} (chain id 84532, throwaway test keys)…`);
  const anvilProc = spawn(
    anvil,
    ["--port", String(ANVIL_PORT), "--chain-id", "84532", "--silent"],
    { stdio: "ignore" },
  );
  cleanups.push(() => {
    if (!anvilProc.killed) anvilProc.kill();
  });
  const publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(RPC, { timeout: 15_000 }),
  });
  for (let i = 0; i < 60; i++) {
    try {
      await publicClient.getBlockNumber();
      break;
    } catch {
      if (anvilProc.exitCode !== null) throw new Error("anvil stopped before it was ready");
      await new Promise((r) => setTimeout(r, 250));
    }
    if (i === 59) throw new Error("anvil did not answer in time");
  }

  const walletOf = (key) =>
    createWalletClient({
      account: privateKeyToAccount(key),
      chain: baseSepolia,
      transport: http(RPC, { timeout: 15_000 }),
    });
  const owner = walletOf(KEYS.owner);
  const operator = walletOf(KEYS.operator);
  const recipient = privateKeyToAccount(KEYS.recipient).address;
  const other = privateKeyToAccount(KEYS.other).address;

  const revertName = (error) => {
    if (error instanceof BaseError) {
      const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
      if (reverted instanceof ContractFunctionRevertedError) {
        return reverted.data?.errorName ?? null;
      }
    }
    return null;
  };

  // Sends a contract call after a simulation; returns { ok, hash } or { ok:false, errorName }.
  const call = async (wallet, address, abi, functionName, args) => {
    try {
      const { request } = await publicClient.simulateContract({
        account: wallet.account,
        address,
        abi,
        functionName,
        args,
      });
      const hash = await wallet.writeContract(request);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
      if (receipt.status !== "success") return { ok: false, errorName: "RevertedReceipt" };
      return { ok: true, hash };
    } catch (error) {
      const name = revertName(error);
      if (name) return { ok: false, errorName: name };
      throw error;
    }
  };
  const deploy = async (wallet, artifact, args) => {
    const hash = await wallet.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
    if (!receipt.contractAddress) throw new Error("deployment failed");
    return receipt.contractAddress;
  };

  // 3. Deploy the mock USDC and the first vault.
  console.log("Deploying MockUSDC and SpendVault…");
  const usdc = await deploy(owner, tokenArtifact, []);
  await call(owner, usdc, tokenAbi, "mint", [owner.account.address, parseUnits("200", 6)]);

  const vaultArgs = [usdc, owner.account.address, operator.account.address, 5_000_000n, 8_000_000n, 2_000_000n];
  const vault = await deploy(owner, vaultArtifact, vaultArgs);
  await call(owner, usdc, tokenAbi, "approve", [vault, parseUnits("50", 6)]);
  // MockUSDC.transferFrom is used by nothing; move funds with transfer from the owner.
  await call(owner, usdc, tokenAbi, "transfer", [vault, parseUnits("50", 6)]);
  const vaultBalance = async (v) =>
    publicClient.readContract({
      address: usdc,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [v],
    });

  // ---------------------------------------------------------- part A ----
  // On-chain limits, bypassing the guard completely: the operator key alone
  // cannot break the rules.
  console.log("\nA. On-chain limits with the operator key alone (no guard involved)");
  const payAsOperator = (to, amount) => call(operator, vault, vaultAbi, "pay", [to, parseUnits(amount, 6), `0x${"11".repeat(32)}`]);

  let r = await payAsOperator(recipient, "1");
  check("operator pays 1 USDC within the limits", r.ok, r.hash?.slice(0, 12) + "…");
  const spentAfterOne = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "spentToday" });
  check("on-chain spentToday is 1 USDC", spentAfterOne === 1_000_000n, `${spentAfterOne}`);

  r = await payAsOperator(recipient, "6");
  check("operator bypass blocked: 6 USDC is over the per-payment cap", !r.ok && r.errorName === "OverPerTransactionCap", r.errorName);

  r = await payAsOperator(recipient, "3");
  check("operator bypass blocked: 3 USDC needs the owner's approval", !r.ok && r.errorName === "ApprovalRequired", r.errorName);

  r = await call(owner, vault, vaultAbi, "ownerPay", [recipient, parseUnits("3", 6), `0x${"22".repeat(32)}`]);
  check("owner pays 3 USDC above the approval line (ownerPay)", r.ok, r.hash?.slice(0, 12) + "…");

  r = await payAsOperator(recipient, "2");
  check("operator pays 2 USDC (at the approval line; daily total 6)", r.ok, r.ok ? r.hash.slice(0, 12) + "…" : r.errorName);

  r = await call(owner, vault, vaultAbi, "ownerPay", [recipient, parseUnits("2", 6), `0x${"23".repeat(32)}`]);
  check("owner pays 2 USDC (daily total reaches 8)", r.ok, r.ok ? r.hash.slice(0, 12) + "…" : r.errorName);

  r = await payAsOperator(recipient, "0.5");
  check("operator bypass blocked: 0.5 USDC more passes the daily cap", !r.ok && r.errorName === "OverDailyCap", r.ok ? "paid?!" : r.errorName);

  // A fresh vault for the allowlist and pause checks (today's cap is used up).
  const vaultB = await deploy(owner, vaultArtifact, vaultArgs);
  await call(owner, usdc, tokenAbi, "transfer", [vaultB, parseUnits("50", 6)]);
  await call(owner, vaultB, vaultAbi, "setAllowlist", [recipient, true]);
  r = await call(operator, vaultB, vaultAbi, "pay", [other, parseUnits("1", 6), `0x${"33".repeat(32)}`]);
  check("operator bypass blocked: recipient not on the allowlist", !r.ok && r.errorName === "RecipientNotAllowed", r.errorName);
  await call(owner, vaultB, vaultAbi, "setPaused", [true]);
  r = await call(operator, vaultB, vaultAbi, "pay", [recipient, parseUnits("1", 6), `0x${"44".repeat(32)}`]);
  check("operator bypass blocked: the owner paused the vault on-chain", !r.ok && r.errorName === "VaultPaused", r.errorName);
  r = await call(owner, vaultB, vaultAbi, "ownerPay", [recipient, parseUnits("1", 6), `0x${"45".repeat(32)}`]);
  check("even the owner cannot pay while the vault is paused", !r.ok && r.errorName === "VaultPaused", r.ok ? "paid?!" : r.errorName);
  await call(owner, vaultB, vaultAbi, "setPaused", [false]);

  // ---------------------------------------------------------- part B ----
  // The real SpendFuse guard in vault mode, over HTTP.
  console.log(
    "\nB. SpendFuse guard in vault mode (operator key in the guard; the owner signs approvals in their wallet)",
  );
  const policy = {
    asset: { symbol: "USDC", address: usdc, decimals: 6, chainId: 84532, network: "base-sepolia (local anvil)", explorerTx: "" },
    perTransactionMax: "5",
    dailyMax: "8",
    approvalAbove: "2",
    allowRecipients: [],
    denyRecipients: [],
    allowHosts: [],
    approvalExpirySeconds: 300,
  };
  const workDir = mkdtempSync(join(tmpdir(), "spendfuse-vault-live-"));
  writeFileSync(join(workDir, "policy.json"), JSON.stringify(policy, null, 2));
  const AGENT_TOKEN = "live-agent-token-1234567890";
  const ADMIN_TOKEN = "live-admin-token-1234567890";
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
        FUSE_PRIVATE_KEY: KEYS.operator,
        // No FUSE_VAULT_OWNER_KEY: approvals above the line are signed by
        // the owner's wallet and verified on-chain by the guard.
        FUSE_VAULT_ADDRESS: vaultB,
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
  for (let i = 0; i < 80; i++) {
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
    await new Promise((res) => setTimeout(res, 250));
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
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  };
  const pay = (amount, reason) =>
    api("/api/payments", { method: "POST", body: { to: recipient, amount, reason } });
  const spentOnChain = () =>
    publicClient.readContract({ address: vaultB, abi: vaultAbi, functionName: "spentToday" });
  const recipientBalance = () =>
    publicClient.readContract({ address: usdc, abi: tokenAbi, functionName: "balanceOf", args: [recipient] });

  const status0 = await api("/api/status", { token: ADMIN_TOKEN });
  check("guard is live in vault mode", status0.body.mode === "live" && status0.body.vaultAddress?.toLowerCase() === vaultB.toLowerCase(), `mode=${status0.body.mode}, vault=${status0.body.vaultAddress}`);
  check("the guard holds no owner key (vaultOwnerKey false)", status0.body.vaultOwnerKey === false, `vaultOwnerKey=${status0.body.vaultOwnerKey}`);

  const balanceBefore = await recipientBalance();
  let res = await pay("1", "vault live: automatic");
  check("automatic payment 1 USDC settled through the operator key", res.body.status === "settled" && /^0x[0-9a-f]{64}$/i.test(res.body.txHash ?? "") && res.body.simulated === false, `tx ${res.body.txHash?.slice(0, 14)}…`);
  check("chain shows 1 USDC spent", (await spentOnChain()) === 1_000_000n, `${await spentOnChain()}`);

  // The human's wallet signs SpendVault.ownerPay with the calldata the guard
  // prepared, and hands the transaction hash back to the guard.
  const sendOwnerPay = async (data) => {
    const hash = await owner.sendTransaction({ to: vaultB, data });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
    if (receipt.status !== "success") throw new Error(`ownerPay reverted: ${hash}`);
    return hash;
  };
  const approve = (id, body) =>
    api(`/api/admin/approvals/${id}`, { method: "POST", token: ADMIN_TOKEN, body });

  res = await pay("3", "vault live: pending A (no owner key)");
  const pendingA = res.body;
  check("payment 3 USDC above the approval line waits as pending", pendingA.status === "pending", `id ${pendingA.id}`);
  check("pending request carries ownerPay calldata for the owner's wallet", /^0x[0-9a-f]+$/i.test(pendingA.ownerPayData ?? ""), (pendingA.ownerPayData ?? "").slice(0, 18) + "…");
  res = await pay("3", "vault live: pending B (wallet approval)");
  const pendingB = res.body;
  check("a second pending request fits the daily budget (1 + 3 + 3 <= 8)", pendingB.status === "pending", `id ${pendingB.id}`);
  check("no on-chain spend while pending", (await spentOnChain()) === 1_000_000n, `${await spentOnChain()}`);

  // On-chain pause by the owner (not through the guard): even a payment the
  // guard's policy allows is stopped by the contract and recorded as failed.
  await call(owner, vaultB, vaultAbi, "setPaused", [true]);
  res = await pay("0.5", "vault live: while owner paused on-chain");
  check("owner's on-chain pause stops a guard-allowed payment", res.body.status === "failed" && /SpendVault is paused/.test(res.body.denyMessage ?? ""), res.body.denyMessage);
  check("nothing spent on-chain while paused", (await spentOnChain()) === 1_000_000n, `${await spentOnChain()}`);
  await call(owner, vaultB, vaultAbi, "setPaused", [false]);

  // Without an owner key in the guard and without a wallet signature, an
  // approval cannot pay: refused with a clear message, budget released.
  res = await approve(pendingA.id, { decision: "approve" });
  check("approving with the guard key is refused when no owner key is configured", res.body.status === "failed" && /no owner key is configured/.test(res.body.denyMessage ?? ""), res.body.denyMessage);
  check("nothing paid on-chain for the refused approval", (await spentOnChain()) === 1_000_000n, `${await spentOnChain()}`);

  const hashB = await sendOwnerPay(pendingB.ownerPayData);
  res = await approve(pendingB.id, { decision: "approve", txHash: hashB });
  check("wallet-signed approval verified on-chain and recorded as settled", res.body.status === "settled" && res.body.txHash === hashB && res.body.simulated === false, res.body.status === "settled" ? `tx ${hashB.slice(0, 14)}…` : `HTTP ${res.status} ${res.body.error ?? ""}: ${res.body.message ?? res.body.denyMessage ?? JSON.stringify(res.body).slice(0, 160)}`);
  check("chain shows 4 USDC spent", (await spentOnChain()) === 4_000_000n, `${await spentOnChain()}`);

  // A different transaction cannot be passed off as this request's payment.
  res = await pay("3", "vault live: pending C (wrong then right tx)");
  const pendingC = res.body;
  check("third pending request created (4 + 3 <= 8)", pendingC.status === "pending", `id ${pendingC.id}`);
  const wrong = await approve(pendingC.id, { decision: "approve", txHash: hashB });
  check("the guard refuses a transaction that is not this request's payment", wrong.status === 422 && wrong.body.error === "tx_not_verified" && /does not contain the owner's payment/.test(wrong.body.message ?? ""), `${wrong.status} ${wrong.body.error}`);
  check("the request stays pending and nothing extra was spent", (await api(`/api/payments/${pendingC.id}`)).body.status === "pending" && (await spentOnChain()) === 4_000_000n, `chain spent ${await spentOnChain()}`);
  const hashC = await sendOwnerPay(pendingC.ownerPayData);
  res = await approve(pendingC.id, { decision: "approve", txHash: hashC });
  check("the right wallet transaction is verified and recorded", res.body.status === "settled" && res.body.txHash === hashC, res.body.status === "settled" ? `tx ${hashC.slice(0, 14)}…` : `HTTP ${res.status} ${res.body.error ?? ""}: ${res.body.message ?? res.body.denyMessage ?? JSON.stringify(res.body).slice(0, 160)}`);
  check("chain shows 7 USDC spent", (await spentOnChain()) === 7_000_000n, `${await spentOnChain()}`);

  res = await pay("1", "vault live: last 1 USDC of the day");
  check("operator payment 1 USDC settled automatically (daily total reaches 8)", res.body.status === "settled", `tx ${res.body.txHash?.slice(0, 14)}…`);
  check("chain shows 8 USDC spent", (await spentOnChain()) === 8_000_000n, `${await spentOnChain()}`);

  res = await pay("0.5", "vault live: over daily cap");
  check("next payment denied by the daily cap before signing", res.body.status === "denied" && res.body.denyReason === "over_daily_cap", res.body.denyMessage);
  check("chain still shows 8 USDC spent", (await spentOnChain()) === 8_000_000n, `${await spentOnChain()}`);

  res = await api("/api/admin/kill", { method: "POST", token: ADMIN_TOKEN, body: { on: true } });
  res = await pay("0.5", "vault live: frozen by guard");
  check("guard kill switch denies payments", res.body.status === "denied" && res.body.denyReason === "kill_switch", res.body.denyMessage);
  await api("/api/admin/kill", { method: "POST", token: ADMIN_TOKEN, body: { on: false } });

  const finalBalance = await recipientBalance();
  check("recipient received exactly 8 USDC on-chain", finalBalance - balanceBefore === 8_000_000n, `${(finalBalance - balanceBefore)} base units`);

  const ledger = await api("/api/admin/ledger", { token: ADMIN_TOKEN });
  check("audit ledger intact", ledger.body.verify?.ok === true, `${ledger.body.verify?.entries} entries`);
  const settled = ledger.body.entries.filter((e) => e.event.type === "payment_settled");
  check("every settled ledger entry has a real on-chain transaction", settled.length === 4 && settled.every((e) => /^0x[0-9a-f]{64}$/i.test(e.event.txHash) && e.event.simulated === false), `${settled.length} settlements`);

  // Transaction events: the vault's Paid events carry keccak256(request id),
  // so every on-chain payment can be matched to its ledger entry.
  const paidEvents = parseEventLogs({
    abi: vaultAbi,
    eventName: "Paid",
    logs: await publicClient.getLogs({ address: vaultB, fromBlock: 0n }),
  });
  const refs = new Set(paidEvents.map((e) => e.args.ref));
  check(
    "the chain's Paid events match the guard's request ids",
    paidEvents.length === 4 && settled.every((e) => refs.has(keccak256(stringToHex(e.event.id)))),
    `${paidEvents.length} Paid events, ${settled.length} settled requests`,
  );
  check(
    "both operator (pay) and owner (ownerPay) keys were used on-chain",
    paidEvents.some((e) => e.args.byOwner === false) && paidEvents.some((e) => e.args.byOwner === true),
    paidEvents.map((e) => (e.args.byOwner ? "owner" : "operator")).join(", "),
  );
}

try {
  await main();
} catch (error) {
  console.error("Live test failed:", error);
  process.exitCode = 1;
} finally {
  await cleanup();
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\n${checks.length - failed}/${checks.length} checks passed.`);
}
