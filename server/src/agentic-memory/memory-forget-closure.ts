import type { MemoryIndex, MemoryIndexItem } from "./memory-index.js";

/** Full actor-scoped scan. Legacy adapters cannot promise paging: never silently
 * declare deletion complete after hitting their hard snapshot ceiling. */
export async function listActorIndex(memory: Pick<MemoryIndex, "getAll" | "provider">, actorId: string): Promise<MemoryIndexItem[]> {
  const results: MemoryIndexItem[] = [];
  const seen = new Set<string>();
  const size = memory.provider === "sqlite" ? 512 : 10000;
  for (let offset = 0; ; offset += size) {
    const page = (await memory.getAll({ filters: { user_id: actorId }, topK: size, offset })).results ?? [];
    for (const item of page) {
      if (seen.has(item.id)) throw new Error("Index pagination is not reliable; deletion requires an explicit snapshot");
      seen.add(item.id);
      if (item.metadata?.actorId && item.metadata.actorId !== actorId) continue;
      results.push(item);
    }
    if (page.length < size) return results;
    if (memory.provider !== "sqlite") throw new Error("Index snapshot ceiling reached; refusing incomplete deletion");
  }
}

export function memorySourceRefs(metadata?: Record<string, unknown>): string[] {
  const record = metadata?.memoryRecord as { sourceRef?: unknown } | undefined;
  return [...new Set([metadata?.sourceRef, record?.sourceRef,
    ...(Array.isArray(metadata?.sourceRefs) ? metadata.sourceRefs : [])]
    .filter((value): value is string => typeof value === "string" && value.length > 0))];
}

export interface ForgetClosure {
  actorId: string;
  sourceRefs: string[];
  memoryIds: string[];
  graphNodeIds: string[];
  factFields?: string[];
  factIds?: string[];
  /** Unlinked historical data is never guessed away by fuzzy text matching. */
  limitations: string[];
}

interface ClosureNode { id: string; source?: string; metadata?: Record<string, unknown> }
interface ClosureEdge { actorId: string; derivedKind: string; derivedId: string }
export function resolveForgetClosure(input: {
  actorId: string; target: { ids: string[] } | { sourceRef: string };
  items: MemoryIndexItem[]; nodes: ClosureNode[];
  sourcesOf: (id: string) => Array<ClosureEdge & { sourceRef: string }>;
  derivations: (sourceRef: string) => ClosureEdge[];
}): ForgetClosure {
  const memories = new Set("ids" in input.target ? input.target.ids.filter(Boolean) : []);
  const refs = new Set("sourceRef" in input.target ? [input.target.sourceRef] : []);
  const nodes = new Set<string>();
  const owned = new Set(input.items.map((item) => item.id));
  for (const node of input.nodes) for (const id of Array.isArray(node.metadata?.mem0Ids) ? node.metadata.mem0Ids : []) {
    if (typeof id === "string") owned.add(id);
  }
  for (const id of memories) {
    const edges = input.sourcesOf(id).filter((edge) => edge.actorId === input.actorId);
    if (!owned.has(id) && !edges.length) throw new Error("Memory ID is not owned by this actor or cannot be verified");
    for (const edge of edges) refs.add(edge.sourceRef);
    for (const item of input.items.filter((item) => item.id === id)) for (const ref of memorySourceRefs(item.metadata)) refs.add(ref);
  }
  for (const ref of refs) for (const edge of input.derivations(ref)) {
    if (edge.actorId !== input.actorId) continue;
    if (edge.derivedKind === "mem0") memories.add(edge.derivedId);
    if (edge.derivedKind === "graph") nodes.add(edge.derivedId);
  }
  for (const item of input.items) if (memorySourceRefs(item.metadata).some((ref) => refs.has(ref))) memories.add(item.id);
  for (const node of input.nodes) {
    const linked = Array.isArray(node.metadata?.mem0Ids) ? node.metadata.mem0Ids : [];
    if (refs.has(node.source ?? "") || memorySourceRefs(node.metadata).some((ref) => refs.has(ref)) || linked.some((id) => typeof id === "string" && memories.has(id))) nodes.add(node.id);
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const node of input.nodes) {
      const parents = [node.metadata?.derivedFrom, node.metadata?.promotedFromNodeIds].flatMap((value) => Array.isArray(value) ? value : []);
      if (!nodes.has(node.id) && parents.some((id) => typeof id === "string" && nodes.has(id))) { nodes.add(node.id); expanded = true; }
    }
  }
  for (const node of input.nodes.filter((node) => nodes.has(node.id))) {
    for (const id of Array.isArray(node.metadata?.mem0Ids) ? node.metadata.mem0Ids : []) if (typeof id === "string") memories.add(id);
  }
  return { actorId: input.actorId, sourceRefs: [...refs].sort(), memoryIds: [...memories].sort(), graphNodeIds: [...nodes].sort(),
    limitations: ["Historical profile text, logs, backups and LifeModel records without exact source links require a separate erasure inventory"] };
}
