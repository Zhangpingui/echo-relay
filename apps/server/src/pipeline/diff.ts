/**
 * Computes normalized Levenshtein edit distance ratio in [0, 1].
 * Returns 0.0 when both strings are identical, up to 1.0 when completely rewritten.
 */
export function computeEditDistanceRatio(a: string, b: string): number {
  const charsA = Array.from(a);
  const charsB = Array.from(b);
  const m = charsA.length;
  const n = charsB.length;

  if (m === 0 && n === 0) return 0;
  if (m === 0 || n === 0) return 1;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j += 1) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const chA = charsA[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const cost = chA === charsB[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }

  const dist = prev[n];
  const ratio = dist / Math.max(m, n);
  return Math.min(1, Math.max(0, Number(ratio.toFixed(4))));
}
