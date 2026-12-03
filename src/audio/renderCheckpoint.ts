export function createRenderCheckpoint(signal?: AbortSignal) {
  let last = performance.now();
  return async () => {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    if (performance.now() - last < 24) return;
    const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    await (scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0)));
    last = performance.now();
  };
}
