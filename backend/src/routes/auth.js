import { Router } from 'express';
import { User } from '../models/User.js';
import {
  authenticateRequest,
  clearSessionCookie,
  createUserSession,
  hashPassword,
  revokeSessionById,
  sanitizeUser,
  setSessionCookie,
  verifyPassword,
} from '../services/authService.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { disconnectSessionSockets } from '../ws/wsRouter.js';

export const authRouter = Router();

const authRateLimit = createRateLimiter({
  windowMs: 15 * 60_000,
  maxRequests: Number.parseInt(process.env.AUTH_RATE_LIMIT_MAX || '20', 10),
});

function validateEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    return null;
  }
  return email;
}

authRouter.post('/register', authRateLimit, async (req, res, next) => {
  try {
    const email = validateEmail(req.body?.email);
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');

    if (!email) {
      return res.status(400).json({ error: 'Valid email is required' });
    }
    if (!name || name.length > 80) {
      return res.status(400).json({ error: 'Name is required (max 80 chars)' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be 8-128 characters' });
    }

    const existing = await User.findOne({ email }).lean();
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const passwordHash = await hashPassword(password);
    const userDoc = await User.create({ email, name, passwordHash });
    const session = await createUserSession(userDoc._id);
    setSessionCookie(res, session.token);

    return res.status(201).json({ user: sanitizeUser(userDoc) });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    return next(err);
  }
});

authRouter.post('/login', authRateLimit, async (req, res, next) => {
  try {
    const email = validateEmail(req.body?.email);
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const userDoc = await User.findOne({ email });
    if (!userDoc) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const valid = await verifyPassword(password, userDoc.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const session = await createUserSession(userDoc._id);
    setSessionCookie(res, session.token);
    return res.json({ user: sanitizeUser(userDoc) });
  } catch (err) {
    return next(err);
  }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const auth = await authenticateRequest(req);
    if (auth?.sid) {
      await revokeSessionById(auth.sid);
      disconnectSessionSockets(auth.sid);
    }
    clearSessionCookie(res);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

authRouter.get('/me', requireAuth, (req, res) => {
  return res.json({ user: req.user });
});
