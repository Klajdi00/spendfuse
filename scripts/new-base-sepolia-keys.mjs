// Generates two throwaway Base Sepolia keys for the live testnet run and
// writes them to .env.base-sepolia (gitignored, never printed, never
// committed):
//   BASE_SEPOLIA_OWNER_KEY     deployer / SpendVault owner (needs testnet ETH + USDC)
//   BASE_SEPOLIA_OPERATOR_KEY  the guard's on-chain operator key (needs only a little ETH for gas)
// Prints the two public addresses only. Run: node scripts/new-base-sepolia-keys.mjs

import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(root, ".env.base-sepolia");
const force = process.argv.includes("--force");

if (existsSync(file) && !force) {
  console.error(".env.base-sepolia already exists (pass --force to replace it).");
  process.exit(1);
}

const freshKey = () => `0x${randomBytes(32).toString("hex")}`;
const ownerKey = freshKey();
const operatorKey = freshKey();
const owner = privateKeyToAccount(ownerKey).address;
const operator = privateKeyToAccount(operatorKey).address;

writeFileSync(
  file,
  [
    "# Throwaway Base Sepolia keys for the SpendFuse testnet run. Never commit this file.",
    `BASE_SEPOLIA_OWNER_KEY=${ownerKey}`,
    `BASE_SEPOLIA_OPERATOR_KEY=${operatorKey}`,
    `BASE_SEPOLIA_OWNER_ADDRESS=${owner}`,
    `BASE_SEPOLIA_OPERATOR_ADDRESS=${operator}`,
    "",
  ].join("\n"),
  { encoding: "utf8", mode: 0o600 },
);

console.log("Generated two throwaway Base Sepolia keys in .env.base-sepolia (gitignored).");
console.log("");
console.log("  OWNER (deployer, vault owner — needs testnet ETH + testnet USDC):");
console.log(`    ${owner}`);
console.log("  OPERATOR (the guard's on-chain key — funded with a little ETH by the script):");
console.log(`    ${operator}`);
console.log("");
console.log("Send Base Sepolia ETH (about 0.01) and testnet USDC (8.5 or more) to the OWNER address,");
console.log("then run: node scripts/base-sepolia-live-test.mjs");
