import assert from "node:assert/strict";
import test from "node:test";
import {
  createConcurrencyLimiter,
  createReleaseOnce,
} from "../src/requestLimits.js";

test("holds a concurrency slot until send completion and releases it once", () => {
  const limiter = createConcurrencyLimiter(1);
  const acquiredSlot = limiter.tryAcquire();

  assert.notEqual(acquiredSlot, null);
  assert.equal(limiter.tryAcquire(), null);

  const releaseAfterSend = createReleaseOnce(acquiredSlot!);
  assert.equal(limiter.tryAcquire(), null);

  releaseAfterSend();
  const nextSlot = limiter.tryAcquire();
  assert.notEqual(nextSlot, null);

  releaseAfterSend();
  assert.equal(limiter.tryAcquire(), null);

  nextSlot?.();
  assert.notEqual(limiter.tryAcquire(), null);
});
