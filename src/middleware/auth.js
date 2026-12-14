const jwt = require('jsonwebtoken');
const db = require('../db');

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing or invalid token format' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'fallback_secret');

    if (decoded.role !== 'superadmin' && decoded.userId) {
      const userRes = await db.query('SELECT status FROM users WHERE id = $1', [decoded.userId]);
      if (userRes.rows.length === 0 || userRes.rows[0].status !== 'approved') {
        return res.status(401).json({ error: 'Unauthorized: Account is no longer active or approved' });
      }
    }

    req.user = decoded;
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

module.exports = { requireAuth, requireSuperAdmin };
