import assert from "node:assert/strict";
import test from "node:test";

const previousTimeout = process.env.COVER_ART_REQUEST_TIMEOUT_MS;
process.env.COVER_ART_REQUEST_TIMEOUT_MS = "30";
const {
  CoverArtServiceError,
  fetchCoverArtImage,
} = await import("../src/coverArt.js");
restoreEnvironmentVariable("COVER_ART_REQUEST_TIMEOUT_MS", previousTimeout);

const RELEASE_GROUP_ID = "00000000-0000-4000-8000-000000000000";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

test("cancels a rejected cover art response immediately", async () => {
  let canceled = false;

  await withMockFetch(async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
        cancel() {
          canceled = true;
        },
      }),
      { headers: { "Content-Type": "text/plain" } },
    ), async () => {
      await assert.rejects(
        fetchCoverArtImage(RELEASE_GROUP_ID),
        (error: unknown) =>
          error instanceof CoverArtServiceError && error.status === 502,
      );
    });

  assert.equal(canceled, true);
});

test("stops an oversized image without relying on Content-Length", async () => {
  let canceled = false;

  await withMockFetch(async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(MAX_IMAGE_BYTES + 1));
        },
        cancel() {
          canceled = true;
        },
      }),
      { headers: { "Content-Type": "image/jpeg" } },
    ), async () => {
      await assert.rejects(
        fetchCoverArtImage(RELEASE_GROUP_ID),
        (error: unknown) =>
          error instanceof CoverArtServiceError && error.status === 413,
      );
    });

  assert.equal(canceled, true);
});

test("times out while reading a stalled response body", async () => {
  await withMockFetch(async (_input, init) => {
    const signal = init?.signal;

    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          });
        },
        pull() {
          return new Promise<void>(() => undefined);
        },
      }),
      { headers: { "Content-Type": "image/jpeg" } },
    );
  }, async () => {
    await assert.rejects(
      fetchCoverArtImage(RELEASE_GROUP_ID),
      (error: unknown) =>
        error instanceof CoverArtServiceError && error.status === 504,
    );
  });
});

async function withMockFetch(
  mockFetch: typeof fetch,
  operation: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;

  try {
    await operation();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}
