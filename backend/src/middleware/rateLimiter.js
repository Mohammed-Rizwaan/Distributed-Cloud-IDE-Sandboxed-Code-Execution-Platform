/**
 * Lightweight in-memory sliding-window rate limiter per client IP.
 *
 * @param {{ windowMs?: number, maxRequests?: number }} [options]
 */
export function createRateLimiter({ windowMs = 60_000, maxRequests = 240 } = {}) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const buckets = new Map();

  // Periodic cleanup of expired buckets so memory stays bounded
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(key);
    }
  }, windowMs);
  if (cleanup.unref) cleanup.unref();

  return function rateLimiter(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = buckets.get(ip);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, entry);
    }

    entry.count += 1;
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - entry.count)));

    if (entry.count > maxRequests) {
      return res.status(429).json({
        error: 'Rate limit exceeded. Please retry shortly.',
        retryAfterMs: Math.max(0, entry.resetAt - now),
      });
    }

    return next();
  };
}
