const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('../db');
const emailService = require('../emailService');
const { getJwtSecret, requireAuth, requireSuperAdmin, invalidateUserStatusCache } = require('../middleware/auth');

function safeCompareStrings(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const router = express.Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 1. PUBLIC: User/Admin Signup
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
    // Fire-and-forget confirmation & super admin alert emails
    emailService.sendSignupEmails(newUser.email).catch(() => {});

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
      'SELECT id, email, password_hash, role, status FROM users WHERE email = $1',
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

    // Sign JWT token for approved user
    const token = jwt.sign(
      { userId: user.id, email: user.email, role: user.role || 'admin', status: user.status },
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

// 4. SUPER ADMIN: List all admin users for approval/rejection
router.get('/users', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, email, role, status, created_at,
              (SELECT COUNT(*)::int FROM quizzes WHERE user_id = users.id) as quiz_count
       FROM users
       ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fetch users error:', err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// 5. SUPER ADMIN: Approve or Reject an admin user
router.put('/users/:id/status', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ error: 'Invalid user ID format' });
    }

    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be approved, rejected, or pending' });
    }

    const result = await db.query(
      `UPDATE users
       SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, email, role, status`,
      [status, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    invalidateUserStatusCache(id);
    emailService.sendAccountStatusEmail(result.rows[0].email, status).catch(() => {});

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

module.exports = router;
