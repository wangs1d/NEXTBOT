import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createMemoryWriteService,
  type MemoryCandidate,
} from "../src/services/memory-write-service.js";

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-memory-write-"));
  return join(dir, "memory-write.db");
}

function groundedOp(line: string) {
  return {
    op: "ADD" as const,
    section: "basic" as const,
    line,
    evidenceQuote: `我叫${line.slice(3)}`,
    metadata: {
      epistemicStatus: "self_reported" as const,
      verification: "grounded" as const,
      evidence: [{
        id: "ev-1",
        sourceRef: "turn:1",
        sourceEventId: "turn:1",
        quote: `我叫${line.slice(3)}`,
        start: 0,
        end: line.length + 2,
      }],
    },
  };
}

test("候选队列按幂等键去重，并只调用一次画像落位适配器", async () => {
  const filePath = tempDb();
  try {
    let writes = 0;
    const service = createMemoryWriteService({
      filePath,
      applyProfileCandidate: async () => {
        writes += 1;
        return { success: true, claimId: "claim-1" };
      },
    });
    const candidates = service.convertFromProfileOps("actor-1", [groundedOp("姓名：小王")], [{
      sourceId: "turn:1",
      quote: "我叫小王",
      observedAt: new Date().toISOString(),
      sourceType: "user_text",
    }]);
    const otherActorCandidates = service.convertFromProfileOps("actor-2", [groundedOp("姓名：小王")], [{
      sourceId: "turn:1",
      quote: "我叫小王",
      observedAt: new Date().toISOString(),
      sourceType: "user_text",
    }]);
    assert.notEqual(candidates[0]!.idempotencyKey, otherActorCandidates[0]!.idempotencyKey);

    const first = await service.submitCandidates(candidates);
    const second = await service.submitCandidates(candidates);
    assert.deepEqual(second, first);
    const result = await service.processCandidateQueue("actor-1");

    assert.equal(writes, 1);
    assert.equal(result.counts.autoCommitted, 1);
    assert.deepEqual(result.claimIds, ["claim-1"]);
    assert.equal((await service.getUserCandidateStatus("actor-1")).pending.length, 0);
  } finally {
    rmSync(filePath.replace(/\\[^\\]+$/, ""), { recursive: true, force: true });
  }
});

test("敏感候选先进入待确认，确认后才写入", async () => {
  const filePath = tempDb();
  try {
    let writes = 0;
    const service = createMemoryWriteService({
      filePath,
      applyProfileCandidate: async () => {
        writes += 1;
        return { success: true, claimId: "claim-private" };
      },
    });
    const candidate: MemoryCandidate = {
      candidateId: "candidate-private",
      actorId: "actor-2",
      kind: "profile_fact",
      field: "健康",
      value: "对青霉素过敏",
      operation: "add",
      evidence: [{
        sourceId: "turn:2",
        quote: "请记住我对青霉素过敏",
        observedAt: new Date().toISOString(),
        sourceType: "user_text",
      }],
      confidence: 0.99,
      sensitivity: "restricted",
      idempotencyKey: "private-key",
      source: "unified-extractor",
      createdAt: new Date().toISOString(),
      extractorRevision: "test-v1",
    };

    await service.submitCandidates([candidate]);
    const result = await service.processCandidateQueue("actor-2");
    assert.equal(result.counts.pendingConfirmation, 1);
    assert.equal(writes, 0);
    assert.equal((await service.getUserCandidateStatus("actor-2")).pendingConfirmation.length, 1);

    const confirmed = await service.userConfirmCandidate("actor-2", candidate.candidateId, "confirm");
    assert.deepEqual(confirmed, { success: true, claimId: "claim-private" });
    assert.equal(writes, 1);
  } finally {
    rmSync(filePath.replace(/\\[^\\]+$/, ""), { recursive: true, force: true });
  }
});
