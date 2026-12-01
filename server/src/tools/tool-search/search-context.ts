import { randomUUID } from "node:crypto";

export type SearchSnapshot = { id: string; query: string; matches: string[]; at: number };

/** A turn owns this object. It must never be attached to a cached/shared catalog. */
export class ToolSearchRunContext {
  private readonly searches: SearchSnapshot[] = [];
  private readonly observed = new Set<string>();

  record(query: string, matches: readonly string[]): SearchSnapshot {
    const snapshot = { id: randomUUID(), query, matches: [...matches], at: Date.now() };
    this.searches.push(snapshot);
    if (this.searches.length > 16) this.searches.shift();
    return snapshot;
  }

  observe(chosen: string, callId: string): { snapshot: SearchSnapshot; rank: number } | null {
    if (this.observed.has(callId) || !this.searches.length) return null;
    this.observed.add(callId);
    // Retain only a bounded dedup window even in unusually long turns.
    while (this.observed.size > 256) this.observed.delete(this.observed.values().next().value!);
    const snapshot = [...this.searches].reverse().find((s) => s.matches.includes(chosen)) ?? this.searches[this.searches.length - 1];
    return { snapshot, rank: snapshot.matches.indexOf(chosen) };
  }
}
