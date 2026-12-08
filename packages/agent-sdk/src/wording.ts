/**
 * Rule 8, enforced by the PLATFORM around every agent: data only. Nothing here can be turned off by an agent. Phrases that read as a recommendation, a call to
 * act, a forecast or a promise are refused; plain data vocabulary ("sell tax", "the pool holds 1,200 WETH") is fine, and a disclaimer ("no recommendations") is fine.
 */
const SIGNAL =
  /\b(recommend\w*|you should|should (?:you )?(?:buy|sell|hold|invest|ape)|price targets?|will (?:rise|fall|go up|go down|moon|pump|dump|increase|decrease|drop|reach|outperform)|going to (?:rise|fall|moon|pump|dump|go up|go down)|bullish|bearish|to the moon|(?:strong|must|good|great|best) (?:buy|sell)|buy now|sell now|buy (?:signal|opportunity|the dip)|sell signal|good (?:trade|investment|entry|deal)|safe bet|guaranteed (?:profit|return|gain)s?|undervalued|overvalued|outperform\w*|underperform\w*|take.profit|stop.?loss|entry point|worth (?:buying|selling|holding)|not to be missed|can.t lose|easy money|100x)\b/i;

const NEGATION = /\b(?:no|not|never|without|nor|neither)\s+(?:an?\s+|any\s+|the\s+)?$/i;

/** The advice-like phrases in a text (empty = clean). */
export function scanText(text: string): string[] {
  const found: string[] = [];
  const re = new RegExp(SIGNAL.source, "gi");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (NEGATION.test(text.slice(Math.max(0, m.index - 14), m.index))) continue; // "no recommendations" is a disclaimer, not advice
    found.push(m[0].toLowerCase());
  }
  return found;
}

export interface WordingHit {
  path: string;
  phrase: string;
}

/**
 * Walks an output and scans every string the AGENT wrote. Keys in `exempt` hold someone else's words (a token's name, a web page) and are skipped at any depth;
 * model text carries its own advice filter in the platform's llm backend.
 */
export function scanOutput(value: unknown, exempt: readonly string[] = [], path = ""): WordingHit[] {
  if (typeof value === "string") return scanText(value).map((phrase) => ({ path: path || "(root)", phrase }));
  if (Array.isArray(value)) return value.flatMap((v, i) => scanOutput(v, exempt, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (exempt.includes(k) ? [] : scanOutput(v, exempt, path ? `${path}.${k}` : k)));
  }
  return [];
}
