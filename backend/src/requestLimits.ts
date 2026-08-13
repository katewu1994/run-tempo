import type { RequestHandler } from "express";

type FixedWindowRateLimitOptions = {
  maxRequests: number;
  windowMs: number;
  maxClients?: number;
  message: string;
};

type RateLimitBucket = {
  count: number;
  resetAt: number;
};

export function createFixedWindowRateLimit(
  options: FixedWindowRateLimitOptions,
): RequestHandler {
  const maxClients = options.maxClients ?? 10_000;
  const buckets = new Map<string, RateLimitBucket>();
  let nextCleanupAt = Date.now() + options.windowMs;

  return (req, res, next) => {
    const now = Date.now();

    if (now >= nextCleanupAt) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) {
          buckets.delete(key);
        }
      }
      nextCleanupAt = now + options.windowMs;
    }

    const clientKey = req.ip || req.socket.remoteAddress || "unknown";
    let bucket = buckets.get(clientKey);

    if (!bucket || bucket.resetAt <= now) {
      if (buckets.size >= maxClients) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }

      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(clientKey, bucket);
    }

    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader("X-RateLimit-Limit", String(options.maxRequests));
    res.setHeader(
      "X-RateLimit-Remaining",
      String(Math.max(0, options.maxRequests - bucket.count - 1)),
    );
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count >= options.maxRequests) {
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ error: options.message });
      return;
    }

    bucket.count += 1;
    next();
  };
}

export function createConcurrencyLimiter(maxConcurrent: number): {
  tryAcquire: () => (() => void) | null;
} {
  let activeCount = 0;

  return {
    tryAcquire: () => {
      if (activeCount >= maxConcurrent) {
        return null;
      }

      activeCount += 1;
      let released = false;

      return () => {
        if (!released) {
          released = true;
          activeCount -= 1;
        }
      };
    },
  };
}

export function createReleaseOnce(release: () => void): () => void {
  let released = false;

  return () => {
    if (!released) {
      released = true;
      release();
    }
  };
}

export function readPositiveInteger(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
