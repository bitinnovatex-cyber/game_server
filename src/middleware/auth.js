const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db');

// Short-lived in-memory cache so burst AdminDashboard requests don't hammer Supabase free tier
const userStatusCache = new Map();
const STATUS_CACHE_TTL_MS = 30000;

let ephemeralDevSecret = null;

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret && typeof secret === 'string' && secret.trim().length >= 16) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be configured with at least 16 characters in production');
  }
  if (!ephemeralDevSecret) {
    ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralDevSecret;
}

function invalidateUserStatusCache(userId) {
  if (userId) userStatusCache.delete(userId);
}

async function verifyAuthToken(token) {
  if (!token || typeof token !== 'string') {
    throw new Error('Missing or invalid token');
  }

  const decoded = jwt.verify(token, getJwtSecret());

  if (decoded.role !== 'superadmin' && decoded.userId) {
    const cached = userStatusCache.get(decoded.userId);
    let record = cached && cached.expiresAt > Date.now() ? cached : null;

    if (!record) {
      const userRes = await db.query(
        'SELECT status, COALESCE(token_version, 1) AS token_version FROM users WHERE id = $1',
        [decoded.userId]
      );
      record = {
        status: userRes.rows[0]?.status || 'missing',
        tokenVersion: Number(userRes.rows[0]?.token_version || 1),
        expiresAt: Date.now() + STATUS_CACHE_TTL_MS
      };
      userStatusCache.set(decoded.userId, record);
      if (userStatusCache.size > 1000) {
        userStatusCache.clear();
      }
    }

    if (record.status !== 'approved') {
      throw new Error('Account is no longer active or approved');
    }

    // Revoke stale tokens after password change / reset (legacy tokens without tv claim treated as 1)
    const tokenVersionClaim = Number.isInteger(decoded.tv) ? decoded.tv : 1;
    if (tokenVersionClaim !== record.tokenVersion) {
      throw new Error('Token revoked due to password update');
    }
  }

  return decoded;
}

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing or invalid token format' });
  }

  const token = authHeader.split(' ')[1];
  try {
    req.user = await verifyAuthToken(token);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Forbidden: Super Admin access required' });
  }
  next();
}

module.exports = {
  getJwtSecret,
  verifyAuthToken,
  requireAuth,
  requireSuperAdmin,
  invalidateUserStatusCache
};
