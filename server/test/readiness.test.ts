import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { beginBoot, markBootDone, markBootStopping, measureBootStage, bootSnapshot } from "../src/bootstrap/boot-readiness.js";
import { registerReadinessGate } from "../src/bootstrap/readiness-hook.js";
import { registerSystemRoutes } from "../src/routes/http/system.js";

test("boot gate returns prompt 503, never partially loaded business data", async () => {
  const app = Fastify(); registerReadinessGate(app);
  registerSystemRoutes(app, {upstreamSearchService: {} as never, brainCenter: null});
  app.get("/private", async () => ({secret:"must not be read during boot"}));
  beginBoot();
  try {
    assert.equal((await app.inject("/health/live")).statusCode, 200);
    assert.equal((await app.inject("/health/ready")).statusCode, 503);
    const response = await app.inject("/private");
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers["retry-after"], "2");
    await measureBootStage("storage", async () => {});
    assert.equal(bootSnapshot().stages.storage.status, "ready");
    await assert.rejects(measureBootStage("failed", async () => {throw new Error("failed");}));
    assert.equal(bootSnapshot().stages.failed.status, "failed");
    markBootDone();
    assert.equal((await app.inject("/health/ready")).statusCode, 200);
    assert.equal((await app.inject("/private")).statusCode, 200);
    markBootStopping();
    assert.equal(bootSnapshot().phase, "stopping");
    assert.equal((await app.inject("/health/ready")).statusCode, 503);
    assert.equal((await app.inject("/private")).statusCode, 503);
  } finally { markBootDone(); await app.close(); }
});
