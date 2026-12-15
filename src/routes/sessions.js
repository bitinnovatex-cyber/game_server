const express = require('express');
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const db = require('../db');
const gameManager = require('../gameManager');

const router = express.Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 1. PUBLIC: Validate and lookup a live session by its 6-digit PIN or Session UUID
router.get(['/pin/:pin', '/lookup/:pin'], async (req, res) => {
  const { pin } = req.params;
  const cleanPin = (pin || '').trim();

  if (!cleanPin) {
    return res.status(400).json({ valid: false, error: 'Please provide a valid Game PIN or session link.' });
  }

  try {
    // 1. Check in-memory game engine by PIN or Session ID
    let memoryGame = gameManager.getGameByPin(cleanPin);
    if (!memoryGame) {
      memoryGame = gameManager.getGame(cleanPin);
    }

    if (memoryGame) {
      return res.json({
        valid: true,
        session: {
          id: memoryGame.id,
          pin: memoryGame.pin,
          status: memoryGame.state === 'podium' ? 'finished' : memoryGame.state,
          quizTitle: memoryGame.quiz?.title || 'Live Quiz',
          playerCount: memoryGame.players ? memoryGame.players.size : 0
        }
      });
    }

    // Single-instance optimization: all active WebSocket games live in gameManager memory.
    // Avoiding a PostgreSQL query on invalid PIN misses protects free-tier DB connections under high traffic.
    if (process.env.MULTI_INSTANCE !== 'true') {
      return res.status(404).json({ valid: false, error: 'No active quiz found with this PIN or link. Check the PIN and try again.' });
    }

    // 2. Optional multi-instance fallback to active DB sessions
    const result = await db.query(`
      SELECT s.id, s.pin, s.status,
             q.title as quiz_title,
             (SELECT COUNT(*)::int FROM session_players WHERE session_id = s.id) as player_count
      FROM game_sessions s
      JOIN quizzes q ON q.id = s.quiz_id
      WHERE (s.pin = $1 OR s.id::text = $1) AND s.status IN ('lobby', 'active')
      ORDER BY s.started_at DESC
      LIMIT 1
    `, [cleanPin]);

    if (result.rows.length === 0) {
      return res.status(404).json({ valid: false, error: 'No active quiz found with this PIN or link. Check the PIN and try again.' });
    }

    const session = result.rows[0];
    res.json({
      valid: true,
      session: {
        id: session.id,
        pin: session.pin,
        status: session.status,
        quizTitle: session.quiz_title,
        playerCount: session.player_count
      }
    });
  } catch (err) {
    console.error('Error looking up session by PIN/link:', err.message);
    res.status(500).json({ valid: false, error: 'Server error checking quiz link' });
  }
});


// 1.1 SUPER ADMIN: Check if any active quiz exists (never expose PINs publicly)
router.get('/active', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const memoryGame = gameManager.getActiveGame();
    if (memoryGame) {
      return res.json({
        active: true,
        session: {
          id: memoryGame.id,
          pin: memoryGame.pin,
          status: memoryGame.state === 'podium' ? 'finished' : 'active',
          quizTitle: memoryGame.quiz?.title || 'Live Quiz',
          playerCount: memoryGame.players ? memoryGame.players.size : 0
        }
      });
    }

    if (process.env.MULTI_INSTANCE !== 'true') {
      return res.json({ active: false });
    }

    const result = await db.query(`
      SELECT s.id, s.pin, s.status, s.current_question_index, s.started_at,
             q.title as quiz_title,
             (SELECT COUNT(*)::int FROM session_players WHERE session_id = s.id) as player_count
      FROM game_sessions s
      JOIN quizzes q ON q.id = s.quiz_id
      WHERE s.status IN ('lobby', 'active')
      ORDER BY s.started_at DESC
      LIMIT 1
    `);

    if (result.rows.length === 0) {
      return res.json({ active: false });
    }

    const session = result.rows[0];
    res.json({
      active: true,
      session: {
        id: session.id,
        pin: session.pin,
        status: session.status,
        quizTitle: session.quiz_title,
        playerCount: session.player_count
      }
    });
  } catch (err) {
    console.error('Error checking active session:', err.message);
    res.json({ active: false });
  }
});

// 2. ADMIN: Launch a new live quiz session
router.post('/launch', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access. Please log in with an Admin account to host quizzes.' });
  }

  const { quiz_id } = req.body;
  if (!quiz_id || !UUID_REGEX.test(quiz_id)) {
    return res.status(400).json({ error: 'A valid quiz_id is required' });
  }

  try {
    // Check quiz exists and user is owner
    const quizRes = await db.query('SELECT * FROM quizzes WHERE id = $1', [quiz_id]);
    if (quizRes.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found' });
    }

    const quiz = quizRes.rows[0];
    if (quiz.user_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized: You can only host your own quizzes.' });
    }

    const questionsRes = await db.query(
      'SELECT * FROM questions WHERE quiz_id = $1 ORDER BY slide_order ASC',
      [quiz_id]
    );

    if (questionsRes.rows.length === 0) {
      return res.status(400).json({ error: 'Cannot host a quiz with no questions/slides!' });
    }

    const questions = questionsRes.rows;
    const questionIds = questions.map(q => q.id);

    const optionsRes = await db.query(
      'SELECT * FROM options WHERE question_id = ANY($1::uuid[]) ORDER BY color_index ASC',
      [questionIds]
    );

    const optionsByQ = {};
    if (optionsRes && optionsRes.rows) {
      optionsRes.rows.forEach(opt => {
        if (!optionsByQ[opt.question_id]) optionsByQ[opt.question_id] = [];
        optionsByQ[opt.question_id].push(opt);
      });
    }

    questions.forEach(q => {
      q.options = optionsByQ[q.id] || [];
    });

    // Close any previous open session for THIS quiz only (allowing other hosts to run concurrently)
    const closedPrev = await db.query(
      `UPDATE game_sessions SET status = 'finished', ended_at = NOW() WHERE quiz_id = $1 AND status IN ('lobby', 'active') RETURNING id`,
      [quiz_id]
    );
    for (const row of closedPrev.rows) {
      await gameManager.endGame(row.id);
    }

    // Generate unique 6-digit game PIN (non-colliding)
    let pin = '';
    let isUnique = false;
    for (let attempts = 0; attempts < 10; attempts++) {
      const candidatePin = Math.floor(100000 + Math.random() * 900000).toString();
      if (!gameManager.getGameByPin(candidatePin)) {
        const check = await db.query(`SELECT id FROM game_sessions WHERE pin = $1 AND status IN ('lobby', 'active')`, [candidatePin]);
        if (check.rows.length === 0) {
          pin = candidatePin;
          isUnique = true;
          break;
        }
      }
    }
    if (!isUnique) {
      pin = Math.floor(100000 + Math.random() * 900000).toString();
    }

    // Insert new game_session
    const sessionRes = await db.query(
      `INSERT INTO game_sessions (quiz_id, pin, status, current_question_index)
       VALUES ($1, $2, 'lobby', -1) RETURNING *`,
      [quiz_id, pin]
    );
    const session = sessionRes.rows[0];

    // Initialize in-memory Game Engine
    gameManager.createGame(session.id, {
      id: session.id,
      pin,
      quiz,
      questions
    });

    res.json({
      success: true,
      session: {
        id: session.id,
        pin,
        title: quiz.title,
        status: 'lobby'
      }
    });
  } catch (err) {
    console.error('Error launching session:', err);
    res.status(500).json({ error: 'Failed to launch quiz session' });
  }
});

// 3. ADMIN: End an active session
router.post('/:id/end', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access.' });
  }

  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }

  try {
    const ownerRes = await db.query(
      `SELECT q.user_id FROM game_sessions s JOIN quizzes q ON q.id = s.quiz_id WHERE s.id = $1`,
      [id]
    );
    if (ownerRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (ownerRes.rows[0].user_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized: You can only end your own quiz sessions.' });
    }

    await db.query(`UPDATE game_sessions SET status = 'finished', ended_at = NOW() WHERE id = $1`, [id]);
    await gameManager.endGame(id);
    res.json({ success: true, message: 'Session ended' });
  } catch (err) {
    console.error('Error ending session:', err);
    res.status(500).json({ error: 'Failed to end session' });
  }
});

// 4. ADMIN: Get past & paused session history
router.get('/history', requireAuth, async (req, res) => {
  try {
    let result;
    if (req.user.role === 'superadmin') {
      result = await db.query(`
        SELECT s.id, s.pin, s.status, s.started_at, s.ended_at, s.current_question_index,
               q.title as quiz_title,
               COALESCE(u.email, 'Admin') as creator_email,
               COUNT(p.id)::int as total_players,
               COALESCE(MAX(p.score), 0)::int as top_score,
               COALESCE(AVG(p.score), 0)::int as avg_score
        FROM game_sessions s
        JOIN quizzes q ON q.id = s.quiz_id
        LEFT JOIN users u ON q.user_id = u.id
        LEFT JOIN session_players p ON p.session_id = s.id
        WHERE s.status IN ('finished', 'paused')
        GROUP BY s.id, q.title, u.email
        ORDER BY CASE WHEN s.status = 'paused' THEN 0 ELSE 1 END, s.started_at DESC
        LIMIT 50
      `);
    } else {
      result = await db.query(`
        SELECT s.id, s.pin, s.status, s.started_at, s.ended_at, s.current_question_index,
               q.title as quiz_title,
               COUNT(p.id)::int as total_players,
               COALESCE(MAX(p.score), 0)::int as top_score,
               COALESCE(AVG(p.score), 0)::int as avg_score
        FROM game_sessions s
        JOIN quizzes q ON q.id = s.quiz_id
        LEFT JOIN session_players p ON p.session_id = s.id
        WHERE s.status IN ('finished', 'paused') AND q.user_id = $1
        GROUP BY s.id, q.title
        ORDER BY CASE WHEN s.status = 'paused' THEN 0 ELSE 1 END, s.started_at DESC
        LIMIT 50
      `, [req.user.userId]);
    }
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching history:', err);
    res.status(500).json({ error: 'Failed to fetch history' });
  }
});

// 4.5 ADMIN: Resume a paused session from Dashboard
router.post('/:id/resume', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access.' });
  }

  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }

  try {
    const sessRes = await db.query(
      `SELECT s.*, q.id as q_id, q.title as quiz_title, q.user_id as quiz_owner_id, q.shuffle_options
       FROM game_sessions s
       JOIN quizzes q ON q.id = s.quiz_id
       WHERE s.id = $1`,
      [id]
    );
    if (sessRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const sess = sessRes.rows[0];
    if (sess.quiz_owner_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized: You can only resume your own quiz sessions.' });
    }
    if (sess.status !== 'paused' && !gameManager.getGame(id)) {
      return res.status(400).json({ error: 'Only paused sessions can be resumed.' });
    }

    // If already in memory (live pause), return immediately
    if (gameManager.getGame(id)) {
      return res.json({ success: true, session: { id: sess.id, pin: sess.pin, title: sess.quiz_title } });
    }

    const questionsRes = await db.query(
      'SELECT * FROM questions WHERE quiz_id = $1 ORDER BY slide_order ASC',
      [sess.quiz_id]
    );
    const questions = questionsRes.rows;
    if (questions.length > 0) {
      const qIds = questions.map(q => q.id);
      const optsRes = await db.query(
        'SELECT * FROM options WHERE question_id = ANY($1::uuid[]) ORDER BY color_index ASC',
        [qIds]
      );
      const byQ = {};
      optsRes.rows.forEach(o => {
        if (!byQ[o.question_id]) byQ[o.question_id] = [];
        byQ[o.question_id].push(o);
      });
      questions.forEach(q => { q.options = byQ[q.id] || []; });
    }

    const playersRes = await db.query(
      'SELECT id, nickname, score, streak, rank FROM session_players WHERE session_id = $1 ORDER BY score DESC',
      [id]
    );

    const pausedSnapshot = sess.paused_state || {};
    gameManager.createGame(sess.id, {
      id: sess.id,
      pin: sess.pin,
      quiz: { id: sess.quiz_id, title: sess.quiz_title, user_id: sess.quiz_owner_id, shuffle_options: sess.shuffle_options },
      questions,
      currentQIndex: Number.isInteger(pausedSnapshot.currentQIndex) ? pausedSnapshot.currentQIndex : sess.current_question_index,
      state: 'paused',
      isLocked: !!pausedSnapshot.isLocked,
      pausedFromState: pausedSnapshot.pausedFromState || 'leaderboard',
      pausedTimeLeft: pausedSnapshot.pausedTimeLeft || 0,
      players: playersRes.rows
    });

    await db.query(`UPDATE game_sessions SET status = 'active' WHERE id = $1`, [id]);

    res.json({
      success: true,
      session: { id: sess.id, pin: sess.pin, title: sess.quiz_title }
    });
  } catch (err) {
    console.error('Error resuming paused session:', err);
    res.status(500).json({ error: 'Failed to resume session' });
  }
});

// 5. ADMIN: Get detailed report of a completed session (with per-question analytics & paginated answers)
router.get('/:id/report', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const offset = (page - 1) * limit;

  try {
    const sessionRes = await db.query(`
      SELECT s.*, q.title as quiz_title, q.user_id as quiz_owner_id
      FROM game_sessions s
      JOIN quizzes q ON q.id = s.quiz_id
      WHERE s.id = $1
    `, [id]);

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const session = sessionRes.rows[0];
    if (req.user.role !== 'superadmin' && session.quiz_owner_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized: You can only view reports for your own quizzes.' });
    }
    delete session.quiz_owner_id;

    // Players in this session ordered by score
    const playersRes = await db.query(`
      SELECT * FROM session_players
      WHERE session_id = $1
      ORDER BY score DESC, nickname ASC
    `, [id]);

    // Per-question aggregated accuracy & response time analytics
    const questionStatsRes = await db.query(`
      SELECT q.id as question_id,
             q.slide_order,
             q.question_text,
             COUNT(pa.id)::int as total_answers,
             COALESCE(SUM(CASE WHEN pa.is_correct THEN 1 ELSE 0 END), 0)::int as correct_count,
             CASE
               WHEN COUNT(pa.id) > 0
               THEN ROUND((SUM(CASE WHEN pa.is_correct THEN 1 ELSE 0 END)::numeric / COUNT(pa.id)) * 100, 1)::float
               ELSE 0
             END as accuracy_percent,
             COALESCE(ROUND(AVG(pa.time_taken_ms)), 0)::int as avg_time_ms
      FROM questions q
      LEFT JOIN player_answers pa ON pa.question_id = q.id AND pa.session_id = $1
      WHERE q.quiz_id = $2
      GROUP BY q.id, q.slide_order, q.question_text
      ORDER BY q.slide_order ASC
    `, [id, session.quiz_id]);

    const countRes = await db.query(
      `SELECT COUNT(*)::int as total FROM player_answers WHERE session_id = $1`,
      [id]
    );
    const totalAnswers = countRes.rows[0]?.total || 0;

    // Paginated student answers with question and option details
    const answersRes = await db.query(`
      SELECT pa.*, p.nickname, q.question_text, q.slide_order, o.option_text as chosen_option_text
      FROM player_answers pa
      JOIN session_players p ON p.id = pa.player_id
      JOIN questions q ON q.id = pa.question_id
      LEFT JOIN options o ON o.id = pa.option_id
      WHERE pa.session_id = $1
      ORDER BY q.slide_order ASC, pa.points_awarded DESC
      LIMIT $2 OFFSET $3
    `, [id, limit, offset]);

    res.json({
      session,
      players: playersRes.rows,
      questionStats: questionStatsRes.rows,
      answers: answersRes.rows,
      answersPagination: {
        page,
        limit,
        totalAnswers,
        totalPages: Math.max(1, Math.ceil(totalAnswers / limit))
      }
    });
  } catch (err) {
    console.error('Error fetching session report:', err);
    res.status(500).json({ error: 'Failed to fetch report' });
  }
});

module.exports = router;
