// Lightweight zero-dependency in-memory rate limiter for free-tier stability
function createRateLimiter({ windowMs = 60000, max = 60, message = 'Too many requests. Please slow down.' } = {}) {
  const hits = new Map();

  // Periodic sweep so stale IP keys never grow unbounded in 512MB RAM
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, Math.max(windowMs, 30000));
  if (sweepTimer.unref) sweepTimer.unref();

  return function rateLimiter(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = hits.get(ip);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 1, resetAt: now + windowMs };
      hits.set(ip, entry);
      return next();
    }

    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: message });
    }

    next();
  };
}

module.exports = { createRateLimiter };
