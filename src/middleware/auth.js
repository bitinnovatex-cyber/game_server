const jwt = require('jsonwebtoken');
const db = require('../db');

// Short-lived in-memory cache so burst AdminDashboard requests don't hammer Supabase free tier
const userStatusCache = new Map();
const STATUS_CACHE_TTL_MS = 30000;

function getJwtSecret() {
  return process.env.JWT_SECRET || 'fallback_secret';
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
    let status = cached && cached.expiresAt > Date.now() ? cached.status : null;

    if (!status) {
      const userRes = await db.query('SELECT status FROM users WHERE id = $1', [decoded.userId]);
      status = userRes.rows[0]?.status || 'missing';
      userStatusCache.set(decoded.userId, {
        status,
        expiresAt: Date.now() + STATUS_CACHE_TTL_MS
      });
      if (userStatusCache.size > 1000) {
        userStatusCache.clear();
      }
    }

    if (status !== 'approved') {
      throw new Error('Account is no longer active or approved');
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
