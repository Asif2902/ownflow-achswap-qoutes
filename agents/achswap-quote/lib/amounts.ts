/** Amount helpers. Amounts sent to the API stay exact integers (bigint); floats are only used for display numbers. */

/** "1.5" with 6 decimals -> "1500000". Returns null when the text is not a plain positive decimal or has too many decimals. */
export function toUnits(amount: string, decimals: number): string | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) return null;
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  const units = BigInt(whole + frac.padEnd(decimals, "0"));
  return units > 0n ? units.toString() : null;
}

/** "1500000" with 6 decimals -> 1.5 (a display number). */
export function fromUnits(units: string, decimals: number): number {
  const v = BigInt(units);
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, 12);
  return Number(`${whole}.${frac || "0"}`);
}

/** Rounds a display number to 8 significant digits. */
export const sig = (n: number) => Number(n.toPrecision(8));
