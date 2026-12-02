const { query } = require('../config/database');

/**
 * Serverless-safe PostgreSQL-backed rate limiter (suitable for Vercel Functions).
 * Tracks request counts per (action + client IP) and (action + email/identifier)
 * inside the `auth_rate_limits` table so limits persist across cold starts.
 */
function createDbRateLimiter({ action, maxRequests = 10, windowMs = 15 * 60 * 1000 }) {
  const windowSeconds = Math.ceil(windowMs / 1000);

  return async function dbRateLimitMiddleware(req, res, next) {
    try {
      const forwarded = req.headers['x-forwarded-for'];
      const clientIp = (Array.isArray(forwarded) ? forwarded[0] : (forwarded || req.ip || 'unknown'))
        .toString()
        .split(',')[0]
        .trim();

      const rawIdentifier = (req.body?.email || req.body?.identifier || req.body?.username || '')
        .toString()
        .trim()
        .toLowerCase();

      const keys = [`${action}:ip:${clientIp}`];
      if (rawIdentifier) {
        keys.push(`${action}:id:${rawIdentifier}`);
      }

      for (const key of keys) {
        const result = await query(
          `INSERT INTO auth_rate_limits (rate_key, count, window_start)
           VALUES ($1, 1, NOW())
           ON CONFLICT (rate_key) DO UPDATE SET
             count = CASE
               WHEN auth_rate_limits.window_start < NOW() - ($2 * INTERVAL '1 second') THEN 1
               ELSE auth_rate_limits.count + 1
             END,
             window_start = CASE
               WHEN auth_rate_limits.window_start < NOW() - ($2 * INTERVAL '1 second') THEN NOW()
               ELSE auth_rate_limits.window_start
             END
           RETURNING count`,
          [key, windowSeconds]
        );

        const currentCount = result.rows[0]?.count ?? 1;
        if (currentCount > maxRequests) {
          return res.status(429).json({
            error: 'Terlalu banyak percobaan. Silakan coba lagi beberapa menit lagi.',
          });
        }
      }

      next();
    } catch (error) {
      // Fail-open only if DB table is unreachable, never crash auth flow
      console.error('Rate limiter DB error:', error.message);
      next();
    }
  };
}

module.exports = { createDbRateLimiter };
