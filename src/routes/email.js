const express = require('express');
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const db = require('../db');
const emailService = require('../emailService');

const router = express.Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 1. Check email service configuration & optional live verification (Super Admin only)
router.get('/status', requireAuth, requireSuperAdmin, async (req, res) => {
  const configured = emailService.isConfigured();
  const mode = emailService.getTransportMode();
  const sender = (process.env.EMAIL || '').trim();

  if (req.query.verify === '1') {
    const result = await emailService.verifyConnection();
    return res.json(result);
  }

  res.json({
    configured,
    mode,
    sender: configured ? sender : ''
  });
});

// 2. Send custom/broadcast email (Super Admin only — protects sender Gmail account)
router.post('/send', requireAuth, requireSuperAdmin, async (req, res) => {
  if (!emailService.isConfigured()) {
    return res.status(503).json({ error: 'Email service is not configured on the server.' });
  }

  const { recipients, subject, message, quizPin, joinUrl } = req.body;
  try {
    const replyTo = req.user.email && req.user.email.includes('@') ? req.user.email : undefined;
    const result = await emailService.sendAdminEmail({
      recipients,
      subject,
      message,
      quizPin,
      joinUrl,
      replyTo
    });

    res.json({
      success: true,
      message: `Email sent to ${result.sentCount} recipient(s).`,
      ...result
    });
  } catch (err) {
    console.error('[Email] Send error:', err.message);
    const status = err.message.includes('Please provide') || err.message.includes('required') || err.message.includes('maximum')
      ? 400
      : 502;
    res.status(status).json({ error: err.message || 'Failed to send email' });
  }
});

// 3. Email a completed session report (Super Admin only)
router.post('/session-report/:sessionId', requireAuth, requireSuperAdmin, async (req, res) => {
  if (!emailService.isConfigured()) {
    return res.status(503).json({ error: 'Email service is not configured on the server.' });
  }

  const { sessionId } = req.params;
  const { recipients } = req.body;

  if (!UUID_REGEX.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }

  try {
    const sessionRes = await db.query(
      `SELECT s.*, q.title as quiz_title, q.user_id as quiz_owner_id
       FROM game_sessions s
       JOIN quizzes q ON q.id = s.quiz_id
       WHERE s.id = $1`,
      [sessionId]
    );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const session = sessionRes.rows[0];
    if (req.user.role !== 'superadmin' && session.quiz_owner_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized: You can only email reports for your own quizzes.' });
    }

    const playersRes = await db.query(
      `SELECT * FROM session_players WHERE session_id = $1 ORDER BY score DESC, nickname ASC`,
      [sessionId]
    );

    const result = await emailService.sendSessionReportEmail({
      recipients,
      session,
      players: playersRes.rows
    });

    res.json({
      success: true,
      message: `Session report sent to ${result.sentCount} recipient(s).`,
      ...result
    });
  } catch (err) {
    console.error('[Email] Session report send error:', err.message);
    const status = err.message.includes('Please provide') || err.message.includes('maximum') ? 400 : 502;
    res.status(status).json({ error: err.message || 'Failed to send session report email' });
  }
});

module.exports = router;
