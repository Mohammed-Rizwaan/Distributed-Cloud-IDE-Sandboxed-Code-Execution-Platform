import { env } from '../config/env.js';
import { authenticateRequest } from '../services/authService.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Protects against cross-site state-changing requests by verifying Origin/Referer
 * against the strict allowlist whenever a browser sends them.
 */
export function enforceSameSiteOrigin(req, res, next) {
  if (!MUTATING_METHODS.has(req.method)) return next();

  const origin = req.headers.origin;
  if (origin) {
    if (!env.allowedOrigins.includes(origin)) {
      return res.status(403).json({ error: 'Cross-site request blocked (Origin not allowed)' });
    }
    return next();
  }

  const referer = req.headers.referer;
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!env.allowedOrigins.includes(refOrigin)) {
        return res.status(403).json({ error: 'Cross-site request blocked (Referer not allowed)' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid Referer header' });
    }
  }

  return next();
}

/**
 * Express middleware requiring an authenticated, non-expired, non-revoked session cookie.
 */
export async function requireAuth(req, res, next) {
  try {
    const auth = await authenticateRequest(req);
    if (!auth) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = auth.user;
    req.sessionId = auth.sid;
    req.sessionExpiresAt = auth.expiresAt;
    return next();
  } catch (err) {
    return next(err);
  }
}
