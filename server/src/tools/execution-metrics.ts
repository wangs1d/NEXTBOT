/** Bounded process-local execution observations. No raw inputs or actor identifiers. */
type Samples = { values: number[]; calls: number; failures: number; lastAt: number };
const samples = new Map<string, Samples>();
const MAX_KEYS = 2048;
const MAX_SAMPLES = 256;

export function recordToolExecution(name: string, ok: boolean, durationMs: number): void {
  const entry = samples.get(name) ?? { values: [], calls: 0, failures: 0, lastAt: 0 };
  entry.calls++;
  if (!ok) entry.failures++;
  entry.values.push(Math.max(0, durationMs));
  if (entry.values.length > MAX_SAMPLES) entry.values.shift();
  entry.lastAt = Date.now();
  samples.delete(name);
  samples.set(name, entry);
  while (samples.size > MAX_KEYS) samples.delete(samples.keys().next().value!);
}

export function toolExecutionMetrics(name: string): { calls: number; failures: number; p50: number; p95: number; p99: number } | null {
  const entry = samples.get(name);
  if (!entry || Date.now() - entry.lastAt > 3_600_000) return null;
  const sorted = [...entry.values].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
  return { calls: entry.calls, failures: entry.failures, p50: q(0.5), p95: q(0.95), p99: q(0.99) };
}

export function observedToolLatency(name: string, prior: number): number {
  const entry = toolExecutionMetrics(name);
  if (!entry) return prior;
  const weight = Math.min(entry.calls, MAX_SAMPLES) / (Math.min(entry.calls, MAX_SAMPLES) + 20);
  return prior * (1 - weight) + entry.p50 * weight;
}
