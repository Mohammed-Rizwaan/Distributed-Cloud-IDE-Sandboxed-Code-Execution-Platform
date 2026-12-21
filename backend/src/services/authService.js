import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { Session } from '../models/Session.js';
import { User } from '../models/User.js';

export const SESSION_COOKIE_NAME = 'cloudide_sid';
const BCRYPT_ROUNDS = 10;

export function sanitizeUser(userDoc) {
  if (!userDoc) return null;
  return {
    id: String(userDoc._id),
    email: userDoc.email,
    name: userDoc.name,
  };
}

export async function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export async function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

function signPayload(payloadB64) {
  return crypto
    .createHmac('sha256', env.sessionSecret)
    .update(payloadB64)
    .digest('base64url');
}

export function encodeSignedSession(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signPayload(body);
  return `${body}.${sig}`;
}

export function decodeSignedSession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = signPayload(body);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed?.sid || !parsed?.sub || typeof parsed?.exp !== 'number') return null;
    if (Date.now() >= parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export async function createUserSession(userId, ttlMs = env.sessionTtlMs) {
  const sid = crypto.randomUUID();
  const exp = Date.now() + ttlMs;
  await Session.create({
    sid,
    userId: String(userId),
    expiresAt: new Date(exp),
  });
  const token = encodeSignedSession({ sid, sub: String(userId), exp });
  return { sid, exp, token };
}

export function setSessionCookie(res, token, ttlMs = env.sessionTtlMs) {
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: false, // 127.0.0.1 / localhost HTTP dev & Nginx
    path: '/',
    maxAge: ttlMs,
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
  });
}

export async function revokeSessionById(sid) {
  if (!sid) return;
  await Session.deleteOne({ sid });
}

/**
 * Verifies the signed cookie against MongoDB Session + User.
 * Returns `{ user, sid, expiresAt }` or `null`.
 */
export async function authenticateRequest(req) {
  const cookies = parseCookies(req.headers?.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  const decoded = decodeSignedSession(rawToken);
  if (!decoded) return null;

  const sessionDoc = await Session.findOne({ sid: decoded.sid }).lean();
  if (!sessionDoc || new Date(sessionDoc.expiresAt).getTime() <= Date.now()) {
    return null;
  }
  if (String(sessionDoc.userId) !== String(decoded.sub)) return null;

  const userDoc = await User.findById(sessionDoc.userId).lean();
  if (!userDoc) return null;

  return {
    user: sanitizeUser(userDoc),
    sid: decoded.sid,
    expiresAt: new Date(sessionDoc.expiresAt).getTime(),
  };
}
