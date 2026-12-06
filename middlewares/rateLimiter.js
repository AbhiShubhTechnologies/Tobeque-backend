/**
 * Lightweight in-memory sliding-window rate limiter middleware.
 * Avoids adding external dependencies while protecting login and OTP endpoints.
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, keyPrefix = 'rl', message = 'Too many requests. Please try again later.' } = {}) {
  const hits = new Map();

  // Periodic cleanup of expired buckets
  const timer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, fresh);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return function rateLimiter(req, res, next) {
    const ip = req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const existing = (hits.get(key) || []).filter((t) => t > cutoff);
    if (existing.length >= max) {
      const oldest = existing[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: message
      });
    }

    existing.push(now);
    hits.set(key, existing);
    next();
  };
}

module.exports = { createRateLimiter };
