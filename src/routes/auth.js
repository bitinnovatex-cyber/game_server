const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { getJwtSecret, requireAuth, requireSuperAdmin, invalidateUserStatusCache } = require('../middleware/auth');

function safeCompareStrings(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const router = express.Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 1. PUBLIC: User/Admin Signup (creates pending request for Super Admin approval)
router.post('/signup', async (req, res) => {
  try {
    const { email, password } = req.body || {};

    if (typeof email !== 'string' || !email.trim() || email.trim().length > 255 || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 6 and 128 characters' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
    if (cleanEmail === adminUsername) {
      return res.status(403).json({ error: 'This identifier is reserved.' });
    }

    // Check if email already registered
    const existing = await db.query('SELECT id FROM users WHERE email = $1', [cleanEmail]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    // Hash password with bcrypt
    const passwordHash = await bcrypt.hash(password, 10);

    // Insert user with status = 'pending'
    const result = await db.query(
      `INSERT INTO users (email, password_hash, role, status)
       VALUES ($1, $2, 'admin', 'pending')
       RETURNING id, email, role, status, created_at`,
      [cleanEmail, passwordHash]
    );

    const newUser = result.rows[0];

    res.status(201).json({
      success: true,
      message: 'Signup successful! Your account is waiting for Super Admin approval.',
      user: {
        id: newUser.id,
        email: newUser.email,
        status: newUser.status
      }
    });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ error: 'Failed to create user account' });
  }
});

// 2. PUBLIC: Login for Super Admin and Approved Users
router.post('/login', async (req, res) => {
  try {
    const { email, username, password } = req.body || {};
    const rawIdentifier = typeof email === 'string' ? email : (typeof username === 'string' ? username : '');
    const loginIdentifier = rawIdentifier.trim().toLowerCase();
    const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';

    if (!loginIdentifier || typeof password !== 'string' || !password || password.length > 128) {
      return res.status(400).json({ error: 'Email/Username and password are required' });
    }

    // A. Check Super Admin credentials from .env using constant-time comparison
    if (safeCompareStrings(loginIdentifier, adminUsername) && safeCompareStrings(password, adminPassword)) {
      const token = jwt.sign(
        { userId: 'superadmin', email: process.env.ADMIN_USERNAME || 'admin', role: 'superadmin', status: 'approved' },
        getJwtSecret(),
        { expiresIn: '7d' }
      );
      return res.json({
        success: true,
        token,
        user: { userId: 'superadmin', email: process.env.ADMIN_USERNAME || 'admin', role: 'superadmin', status: 'approved' }
      });
    }

    // B. Check Users from DB
    const uRes = await db.query(
      'SELECT id, email, password_hash, role, status, COALESCE(token_version, 1) AS token_version FROM users WHERE email = $1',
      [loginIdentifier]
    );

    if (uRes.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = uRes.rows[0];

    // Verify bcrypt password
    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Enforce approval status
    if (user.status === 'pending') {
      return res.status(403).json({
        error: 'Your account is waiting for Super Admin approval before you can log in.',
        status: 'pending'
      });
    }
    if (user.status === 'rejected') {
      return res.status(403).json({
        error: 'Your account access request was rejected by the Super Admin.',
        status: 'rejected'
      });
    }

    // Sign JWT token for approved user (includes token_version claim for revocation on password changes)
    const token = jwt.sign(
      { userId: user.id, email: user.email, role: user.role || 'admin', status: user.status, tv: Number(user.token_version || 1) },
      getJwtSecret(),
      { expiresIn: '7d' }
    );

    res.json({
      success: true,
      token,
      user: {
        userId: user.id,
        email: user.email,
        role: user.role || 'admin',
        status: user.status
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Authentication failed' });
  }
});

// 3. PROTECTED: Get current authenticated user profile
router.get('/me', requireAuth, (req, res) => {
  res.json({
    authenticated: true,
    user: {
      userId: req.user.userId,
      email: req.user.email,
      role: req.user.role,
      status: req.user.status
    }
  });
});

// 4. SUPER ADMIN: List all admin users (includes private admin_nickname visible ONLY to Super Admin)
router.get('/users', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, email, admin_nickname, role, status, created_at,
              (SELECT COUNT(*)::int FROM quizzes WHERE user_id = users.id) as quiz_count
       FROM users
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fetch users error:', err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// 5. SUPER ADMIN: Approve or Reject an admin user (optionally assigning private admin_nickname)
router.put('/users/:id/status', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, admin_nickname } = req.body || {};

    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ error: 'Invalid user ID format' });
    }

    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be approved, rejected, or pending' });
    }

    let result;
    if (typeof admin_nickname === 'string') {
      const cleanNick = admin_nickname.trim().slice(0, 100) || null;
      result = await db.query(
        `UPDATE users
         SET status = $1, admin_nickname = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING id, email, admin_nickname, role, status`,
        [status, cleanNick, id]
      );
    } else {
      result = await db.query(
        `UPDATE users
         SET status = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING id, email, admin_nickname, role, status`,
        [status, id]
      );
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    invalidateUserStatusCache(id);

    res.json({
      success: true,
      message: `User status updated to ${status}`,
      user: result.rows[0]
    });
  } catch (err) {
    console.error('Update user status error:', err);
    res.status(500).json({ error: 'Failed to update user status' });
  }
});

// 5.5 SUPER ADMIN: Set or update private admin_nickname (never exposed to standard users)
router.put('/users/:id/nickname', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { admin_nickname } = req.body || {};

    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ error: 'Invalid user ID format' });
    }

    const cleanNick = typeof admin_nickname === 'string' ? (admin_nickname.trim().slice(0, 100) || null) : null;
    const result = await db.query(
      `UPDATE users
       SET admin_nickname = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, email, admin_nickname, role, status`,
      [cleanNick, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      success: true,
      message: 'Private nickname updated',
      user: result.rows[0]
    });
  } catch (err) {
    console.error('Update user nickname error:', err);
    res.status(500).json({ error: 'Failed to update nickname' });
  }
});

// 6. PROTECTED: Change own password (for DB admin users)
router.put('/change-password', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(400).json({ error: 'Super Admin password is managed via server environment variables (ADMIN_PASSWORD).' });
  }

  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'Current password and new password are required' });
  }
  if (newPassword.length < 6 || newPassword.length > 128) {
    return res.status(400).json({ error: 'New password must be between 6 and 128 characters' });
  }

  try {
    const uRes = await db.query('SELECT id, password_hash FROM users WHERE id = $1', [req.user.userId]);
    if (uRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const match = await bcrypt.compare(currentPassword, uRes.rows[0].password_hash);
    if (!match) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    const updRes = await db.query(
      'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 1) + 1, updated_at = NOW() WHERE id = $2 RETURNING id, email, role, status, token_version',
      [nextHash, req.user.userId]
    );
    invalidateUserStatusCache(req.user.userId);
    const updatedUser = updRes.rows[0];
    const freshToken = jwt.sign(
      { userId: updatedUser.id, email: updatedUser.email, role: updatedUser.role || 'admin', status: updatedUser.status, tv: Number(updatedUser.token_version || 1) },
      getJwtSecret(),
      { expiresIn: '7d' }
    );
    res.json({ success: true, message: 'Password updated successfully', token: freshToken });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// 7. SUPER ADMIN: Create an admin user directly
router.post('/users', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { email, password, status = 'approved', admin_nickname } = req.body || {};
    if (typeof email !== 'string' || !email.trim() || email.trim().length > 255 || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 6 and 128 characters' });
    }
    if (!['approved', 'pending', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
    if (cleanEmail === adminUsername) {
      return res.status(403).json({ error: 'This identifier is reserved.' });
    }

    const existing = await db.query('SELECT id FROM users WHERE email = $1', [cleanEmail]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const cleanNick = typeof admin_nickname === 'string' ? (admin_nickname.trim().slice(0, 100) || null) : null;
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await db.query(
      `INSERT INTO users (email, password_hash, role, status, admin_nickname)
       VALUES ($1, $2, 'admin', $3, $4)
       RETURNING id, email, admin_nickname, role, status, created_at`,
      [cleanEmail, passwordHash, status, cleanNick]
    );

    res.status(201).json({
      success: true,
      message: 'User account created successfully',
      user: result.rows[0]
    });
  } catch (err) {
    console.error('Admin create user error:', err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// 8. SUPER ADMIN: Reset a user's password
router.put('/users/:id/password', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { newPassword } = req.body || {};
    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ error: 'Invalid user ID format' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: 'New password must be between 6 and 128 characters' });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    const result = await db.query(
      'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 1) + 1, updated_at = NOW() WHERE id = $2 RETURNING id, email',
      [nextHash, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    invalidateUserStatusCache(id);

    res.json({ success: true, message: `Password updated for ${result.rows[0].email}` });
  } catch (err) {
    console.error('Reset user password error:', err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// 9. SUPER ADMIN: Delete an admin user
router.delete('/users/:id', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ error: 'Invalid user ID format' });
    }

    const result = await db.query('DELETE FROM users WHERE id = $1 RETURNING id, email', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    invalidateUserStatusCache(id);
    res.json({ success: true, message: `User ${result.rows[0].email} deleted` });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

module.exports = router;
