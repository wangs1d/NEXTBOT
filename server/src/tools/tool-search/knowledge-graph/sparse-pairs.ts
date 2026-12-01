/** Deterministic bounded neighborhood: O(N*K), not a complete O(N^2) bucket graph. */
export function* sparseBucketPairs(members: readonly string[], neighbors = 8): Generator<[string, string]> {
  const sorted = [...new Set(members)].sort();
  const seen = new Set<string>();
  for (let i = 0; i < sorted.length; i++) {
    for (let offset = 1; offset <= Math.min(neighbors, sorted.length - 1); offset++) {
      const pair = [sorted[i], sorted[(i + offset) % sorted.length]].sort() as [string, string];
      const key = JSON.stringify(pair);
      if (!seen.has(key)) { seen.add(key); yield pair; }
    }
  }
}
