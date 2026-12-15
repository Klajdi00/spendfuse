// Exact stablecoin amounts, as whole base units (bigint): no floating point
// anywhere near money. "12.5" USDC (6 decimals) is 12_500_000n.

/** "12.5" → 12500000n (6 decimals). Null for anything that isn't a positive amount. */
export function parseAmount(input: unknown, decimals = 6): bigint | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) return null;
  const base = 10n ** BigInt(decimals);
  const fraction = BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  const value = BigInt(whole) * base + fraction;
  return value > 0n ? value : null;
}

/** 12500000n → "12.5" (no grouping, so it can be read back). */
export function formatAmount(base: bigint, decimals = 6): string {
  if (decimals <= 0) return base.toString();
  const digits = base.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const frac = digits.slice(-decimals).replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole;
}
