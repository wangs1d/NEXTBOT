import Database from 'better-sqlite3';
import { buildResidentCoreProfile } from '../server/dist/agent/resident-profile.js';
const db = new Database(process.argv[2], { readonly: true });
const rows = db.prepare("select * from memory_facts where actor_id=? and status='active' and temporal='current'").all('2378709729@qq.com');
const facts = rows.map(r => ({
  id: r.id, actorId: r.actor_id, entity: r.entity, predicate: r.predicate, value: r.value,
  category: r.category ?? undefined, temporal: r.temporal, status: r.status,
  usagePolicy: r.usage_policy, confidence: r.confidence,
  metadata: r.metadata_json ? JSON.parse(r.metadata_json) : {},
  observedAt: r.observed_at, updatedAt: r.updated_at,
}));
const p = buildResidentCoreProfile(facts);
console.log('revision', p.revision, 'len', p.block?.length);
console.log(p.block);