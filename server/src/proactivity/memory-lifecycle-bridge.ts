import { randomUUID } from "node:crypto";
import { registerMemoryLifecycleBarrier, registerMemoryActorClearBarrier } from "../agentic-memory/memory-lifecycle-controller.js";
import type { ProactiveReviewStore } from "./review-store.js";

/** Register after the durable review store is open; unregister only after producers stop. */
export function attachProactiveMemoryLifecycle(store: ProactiveReviewStore, now = Date.now): () => void {
  const removeLifecycle = registerMemoryLifecycleBarrier((request) => {
    if (request.intent === "upsert") return;
    const target = request.target;
    const terms = target.kind === "fact_field" ? target.previousValues :
      target.kind === "field" || target.kind === "text" || target.kind === "keyword" ? [target.key] :
      target.kind === "source_ref" ? [target.sourceRef] : [];
    store.invalidate(request.actorId, request.opId!, terms.map((term) => term.trim()).filter(Boolean), now());
  });
  const removeClear = registerMemoryActorClearBarrier((actorId) => store.invalidate(actorId, `actor_clear:${randomUUID()}`, [], now()));
  return () => { removeLifecycle(); removeClear(); };
}
