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

function hashSignupOtp(email, otp) {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`${String(email).trim().toLowerCase()}:${String(otp).trim()}`)
    .digest('hex');
}

const router = express.Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REGEX = /^\d{6}$/;
const OTP_EXPIRY_MINUTES = 10;
const OTP_RESEND_COOLDOWN_SEC = 30;
const OTP_MAX_ATTEMPTS = 5;

// 1a. PUBLIC: Request Email Verification OTP before requesting account access
router.post('/signup/request-otp', async (req, res) => {
  try {
    const { email } = req.body || {};

    if (typeof email !== 'string' || !email.trim() || email.trim().length > 255 || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: 'A valid email address is required' });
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

    if (!emailService.isConfigured()) {
      return res.status(503).json({ error: 'Email service is not configured on the server.' });
    }

    const existingOtp = await db.query(
      'SELECT last_sent_at FROM signup_otps WHERE email = $1',
      [cleanEmail]
    );
    if (existingOtp.rows.length > 0 && existingOtp.rows[0].last_sent_at) {
      const elapsedSec = (Date.now() - new Date(existingOtp.rows[0].last_sent_at).getTime()) / 1000;
      if (elapsedSec < OTP_RESEND_COOLDOWN_SEC) {
        const waitSec = Math.ceil(OTP_RESEND_COOLDOWN_SEC - elapsedSec);
        return res.status(429).json({ error: `Please wait ${waitSec}s before requesting another OTP.` });
      }
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashSignupOtp(cleanEmail, otp);
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    await db.query(
      `INSERT INTO signup_otps (email, otp_hash, attempts, last_sent_at, expires_at)
       VALUES ($1, $2, 0, NOW(), $3)
       ON CONFLICT (email) DO UPDATE
       SET otp_hash = EXCLUDED.otp_hash,
           attempts = 0,
           last_sent_at = NOW(),
           expires_at = EXCLUDED.expires_at`,
      [cleanEmail, otpHash, expiresAt]
    );

    await emailService.sendSignupOtpEmail(cleanEmail, otp);

    res.json({
      success: true,
      message: `Verification OTP sent to ${cleanEmail}. Please enter it below to request access.`
    });
  } catch (err) {
    console.error('Request signup OTP error:', err);
    res.status(500).json({ error: 'Failed to send verification OTP email' });
  }
});

// 1b. PUBLIC: Verify Email OTP and Submit Access Request
router.post('/signup', async (req, res) => {
  try {
    const { email, password, otp } = req.body || {};

    if (typeof email !== 'string' || !email.trim() || email.trim().length > 255 || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 6 and 128 characters' });
    }

    const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
    if (!OTP_REGEX.test(cleanOtp)) {
      return res.status(400).json({ error: 'A valid 6-digit email verification OTP is required' });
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

    // Verify OTP before creating pending access request
    const otpRes = await db.query(
      'SELECT otp_hash, attempts, expires_at FROM signup_otps WHERE email = $1',
      [cleanEmail]
    );
    if (otpRes.rows.length === 0) {
      return res.status(400).json({ error: 'Please request an email verification OTP first' });
    }

    const otpRecord = otpRes.rows[0];
    if (new Date(otpRecord.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Your OTP has expired. Please request a new OTP.' });
    }

    if ((otpRecord.attempts || 0) >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many invalid OTP attempts. Please request a new OTP.' });
    }

    const expectedHash = hashSignupOtp(cleanEmail, cleanOtp);
    if (!safeCompareStrings(expectedHash, otpRecord.otp_hash)) {
      const nextAttempts = (otpRecord.attempts || 0) + 1;
      await db.query('UPDATE signup_otps SET attempts = $1 WHERE email = $2', [nextAttempts, cleanEmail]);
      const remaining = Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts);
      return res.status(400).json({
        error: remaining > 0
          ? `Invalid OTP code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
          : 'Too many invalid OTP attempts. Please request a new OTP.'
      });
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

    // Consume OTP and notify Admin + Applicant via email
    await db.query('DELETE FROM signup_otps WHERE email = $1', [cleanEmail]).catch(() => {});
    await emailService.sendAdminAccessRequestEmail(cleanEmail).catch((err) => {
      console.warn('[Email] Access request notification error:', err.message);
    });

    res.status(201).json({
      success: true,
      message: 'Email verified! Your access request has been sent to the Admin for approval.',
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
    await db.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [nextHash, req.user.userId]);
    res.json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// 7. SUPER ADMIN: Create an admin user directly
router.post('/users', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { email, password, status = 'approved' } = req.body || {};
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

    const passwordHash = await bcrypt.hash(password, 10);
    const result = await db.query(
      `INSERT INTO users (email, password_hash, role, status)
       VALUES ($1, $2, 'admin', $3)
       RETURNING id, email, role, status, created_at`,
      [cleanEmail, passwordHash, status]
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
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2 RETURNING id, email',
      [nextHash, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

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
