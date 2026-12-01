/** Wall-clock retention shared by heartbeat and nightly maintenance. */
export interface GraphRetentionNode {
  deletionStage: string;
  lastAccessedAt: string;
  timestamp?: string;
  correctness?: string;
  metadata?: Record<string, unknown>;
}

export interface GraphRetentionPolicy {
  coldStorageAfterDays: number;
  softDeleteAfterDays: number;
  hardDeleteAfterDays: number;
}

export function nextGraphRetentionStage(
  node: GraphRetentionNode,
  policy: GraphRetentionPolicy,
  now = Date.now(),
): string | null {
  if (node.correctness === "confirmed" || node.metadata?.pinned === true) return null;
  const lastAccess = Date.parse(node.lastAccessedAt || node.timestamp || "");
  const lastTransition = Date.parse(String(node.metadata?.retentionStageChangedAt ?? node.lastAccessedAt ?? ""));
  if (!Number.isFinite(lastAccess) || !Number.isFinite(lastTransition)) return null;
  const ageDays = Math.max(0, (now - lastAccess) / 86_400_000);
  // Repeated scheduling at the same time must be idempotent, even after restart.
  if (now - lastTransition < 86_400_000) return null;
  if (node.deletionStage === "active" && ageDays >= Math.min(7, policy.coldStorageAfterDays)) return "downranked";
  if (node.deletionStage === "downranked" && ageDays >= policy.coldStorageAfterDays) return "cold";
  if (node.deletionStage === "cold" && ageDays >= policy.softDeleteAfterDays) return "soft_deleted";
  if (node.deletionStage === "soft_deleted" && ageDays >= policy.hardDeleteAfterDays) return "hard_deleted";
  return null;
}
