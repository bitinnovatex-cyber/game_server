const express = require('express');
const crypto = require('crypto');
const { requireAuth, requireSuperAdmin, getJwtSecret } = require('../middleware/auth');
const db = require('../db');
const gameManager = require('../gameManager');
const playgroundManager = require('../playgroundManager');
const { gradeAnswer, applyWager, scrambleOrderingOptions } = require('../utils/grading');

const router = express.Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function signSelfPacedToken(sessionId, playerId) {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`sp:${sessionId}:${playerId}`)
    .digest('hex');
}

function verifySelfPacedToken(sessionId, playerId, token) {
  if (!token || typeof token !== 'string') return false;
  const expected = signSelfPacedToken(sessionId, playerId);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(token, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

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
          mode: memoryGame.mode || 'live',
          status: memoryGame.state === 'podium' ? 'finished' : memoryGame.state,
          quizTitle: memoryGame.quiz?.title || 'Live Quiz',
          playerCount: memoryGame.players ? memoryGame.players.size : 0
        }
      });
    }

    // 1.5 Check in-memory Playground Arena rooms
    const pgRoom = playgroundManager.getRoomByPin(cleanPin) || playgroundManager.getRoom(cleanPin);
    if (pgRoom) {
      return res.json({
        valid: true,
        session: {
          id: pgRoom.id,
          pin: pgRoom.pin,
          mode: 'playground',
          playgroundMode: pgRoom.playgroundMode,
          status: pgRoom.state,
          quizTitle: pgRoom.quiz?.title || 'Playground Arena',
          playerCount: pgRoom.players ? pgRoom.players.size : 0
        }
      });
    }

    // Check active self-paced DB sessions (survives server restarts)
    const spResult = await db.query(`
      SELECT s.id, s.pin, s.status, s.mode,
             q.title as quiz_title,
             (SELECT COUNT(*)::int FROM session_players WHERE session_id = s.id) as player_count
      FROM game_sessions s
      JOIN quizzes q ON q.id = s.quiz_id
      WHERE (s.pin = $1 OR s.id::text = $1) AND s.status = 'active' AND s.mode = 'self_paced'
      ORDER BY s.started_at DESC
      LIMIT 1
    `, [cleanPin]);

    if (spResult.rows.length > 0) {
      const sp = spResult.rows[0];
      return res.json({
        valid: true,
        session: {
          id: sp.id,
          pin: sp.pin,
          mode: 'self_paced',
          status: sp.status,
          quizTitle: sp.quiz_title,
          playerCount: sp.player_count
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

// 2. ADMIN: Launch a new live or self-paced quiz session
router.post('/launch', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access. Please log in with an Admin account to host quizzes.' });
  }

  const { quiz_id, mode = 'live', settings = {} } = req.body;
  const cleanMode = mode === 'self_paced' ? 'self_paced' : (mode === 'playground' ? 'playground' : 'live');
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
    const initialStatus = cleanMode === 'self_paced' ? 'active' : 'lobby';
    const safeSettings = cleanMode === 'playground' && settings && typeof settings === 'object' ? settings : {};
    const sessionRes = await db.query(
      `INSERT INTO game_sessions (quiz_id, pin, status, mode, settings, current_question_index)
       VALUES ($1, $2, $3, $4, $5::jsonb, -1) RETURNING *`,
      [quiz_id, pin, initialStatus, cleanMode, JSON.stringify(safeSettings)]
    );
    const session = sessionRes.rows[0];

    let playgroundMode = null;
    if (cleanMode === 'live') {
      // Initialize in-memory Game Engine for synchronous WebSocket play
      gameManager.createGame(session.id, {
        id: session.id,
        pin,
        mode: 'live',
        quiz,
        questions
      });
    } else if (cleanMode === 'playground') {
      const room = playgroundManager.createRoom(session.id, {
        pin,
        quiz,
        questions,
        settings: safeSettings
      });
      playgroundMode = room.playgroundMode;
    }

    res.json({
      success: true,
      session: {
        id: session.id,
        pin,
        mode: cleanMode,
        playgroundMode,
        title: quiz.title,
        status: initialStatus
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
    await playgroundManager.endRoom(id);
    res.json({ success: true, message: 'Session ended' });
  } catch (err) {
    console.error('Error ending session:', err);
    res.status(500).json({ error: 'Failed to end session' });
  }
});

// 4. ADMIN: Get past & paused session history (optionally filtered by quiz_id)
router.get('/history', requireAuth, async (req, res) => {
  try {
    const rawQuizId = typeof req.query.quiz_id === 'string' ? req.query.quiz_id.trim() : '';
    if (rawQuizId && !UUID_REGEX.test(rawQuizId)) {
      return res.status(400).json({ error: 'Invalid quiz_id format' });
    }

    let result;
    if (req.user.role === 'superadmin') {
      const params = rawQuizId ? [rawQuizId] : [];
      const quizFilter = rawQuizId ? 'AND s.quiz_id = $1' : '';
      result = await db.query(`
        SELECT s.id, s.quiz_id, s.pin, s.status, s.mode, s.started_at, s.ended_at, s.current_question_index,
               q.title as quiz_title,
               COALESCE(u.email, 'Admin') as creator_email,
               u.admin_nickname as creator_nickname,
               COUNT(p.id)::int as total_players,
               COALESCE(MAX(p.score), 0)::int as top_score,
               COALESCE(AVG(p.score), 0)::int as avg_score
        FROM game_sessions s
        JOIN quizzes q ON q.id = s.quiz_id
        LEFT JOIN users u ON q.user_id = u.id
        LEFT JOIN session_players p ON p.session_id = s.id
        WHERE (s.status IN ('finished', 'paused') OR (s.mode = 'self_paced' AND s.status = 'active')) ${quizFilter}
        GROUP BY s.id, s.quiz_id, q.title, u.email, u.admin_nickname
        ORDER BY CASE WHEN s.status = 'paused' THEN 0 WHEN s.status = 'active' THEN 0 ELSE 1 END, s.started_at DESC
        LIMIT 50
      `, params);
    } else {
      const params = rawQuizId ? [req.user.userId, rawQuizId] : [req.user.userId];
      const quizFilter = rawQuizId ? 'AND s.quiz_id = $2' : '';
      result = await db.query(`
        SELECT s.id, s.quiz_id, s.pin, s.status, s.mode, s.started_at, s.ended_at, s.current_question_index,
               q.title as quiz_title,
               COUNT(p.id)::int as total_players,
               COALESCE(MAX(p.score), 0)::int as top_score,
               COALESCE(AVG(p.score), 0)::int as avg_score
        FROM game_sessions s
        JOIN quizzes q ON q.id = s.quiz_id
        LEFT JOIN session_players p ON p.session_id = s.id
        WHERE (s.status IN ('finished', 'paused') OR (s.mode = 'self_paced' AND s.status = 'active')) AND q.user_id = $1 ${quizFilter}
        GROUP BY s.id, s.quiz_id, q.title
        ORDER BY CASE WHEN s.status = 'paused' THEN 0 WHEN s.status = 'active' THEN 0 ELSE 1 END, s.started_at DESC
        LIMIT 50
      `, params);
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
      'SELECT id, nickname, avatar, score, streak, rank FROM session_players WHERE session_id = $1 ORDER BY score DESC',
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
      SELECT pa.*, p.nickname, q.question_text, q.slide_order, COALESCE(o.option_text, pa.answer_text) as chosen_option_text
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

// 6. PUBLIC: Join or resume a Self-Paced Challenge session
router.post('/:id/self-paced/join', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }

  const { nickname, avatar = '🎯', playerId, reconnectToken } = req.body || {};
  const cleanNick = (typeof nickname === 'string' ? nickname : 'Player').trim().slice(0, 30) || 'Player';
  const cleanAvatar = (typeof avatar === 'string' && avatar.trim()) ? avatar.trim().slice(0, 12) : '🎯';

  try {
    const sessRes = await db.query(
      `SELECT s.*, q.title as quiz_title, q.shuffle_options, q.shuffle_questions, q.theme as quiz_theme
       FROM game_sessions s
       JOIN quizzes q ON q.id = s.quiz_id
       WHERE s.id = $1 AND s.mode = 'self_paced' AND s.status = 'active'`,
      [id]
    );
    if (sessRes.rows.length === 0) {
      return res.status(404).json({ error: 'Self-paced challenge not found or has ended.' });
    }
    const sess = sessRes.rows[0];

    let player = null;
    if (playerId && UUID_REGEX.test(playerId) && verifySelfPacedToken(id, playerId, reconnectToken)) {
      const pRes = await db.query(
        'SELECT id, nickname, avatar, score, streak, power_ups, active_powerups FROM session_players WHERE id = $1 AND session_id = $2',
        [playerId, id]
      );
      if (pRes.rows.length > 0) player = pRes.rows[0];
    }

    if (!player) {
      const dupRes = await db.query(
        'SELECT id FROM session_players WHERE session_id = $1 AND LOWER(nickname) = LOWER($2)',
        [id, cleanNick]
      );
      if (dupRes.rows.length > 0) {
        return res.status(409).json({ error: 'That nickname is already taken in this challenge. Please choose another.' });
      }
      const newId = crypto.randomUUID();
      const insRes = await db.query(
        `INSERT INTO session_players (id, session_id, nickname, avatar, score, streak)
         VALUES ($1, $2, $3, $4, 0, 0)
         RETURNING id, nickname, avatar, score, streak, power_ups, active_powerups`,
        [newId, id, cleanNick, cleanAvatar]
      );
      player = insRes.rows[0];
    }

    const questionsRes = await db.query(
      'SELECT * FROM questions WHERE quiz_id = $1 ORDER BY slide_order ASC',
      [sess.quiz_id]
    );
    const questions = questionsRes.rows;
    if (questions.length > 0) {
      const qIds = questions.map(q => q.id);
      const optsRes = await db.query(
        'SELECT id, question_id, option_text, color_index FROM options WHERE question_id = ANY($1::uuid[]) ORDER BY color_index ASC',
        [qIds]
      );
      const byQ = {};
      optsRes.rows.forEach(o => {
        if (!byQ[o.question_id]) byQ[o.question_id] = [];
        byQ[o.question_id].push(o);
      });
      questions.forEach(q => { q.options = byQ[q.id] || []; });
    }

    const answeredRes = await db.query(
      'SELECT question_id, is_correct, redemption_used FROM player_answers WHERE session_id = $1 AND player_id = $2',
      [id, player.id]
    );
    const answeredQuestionIds = answeredRes.rows.map(r => r.question_id);
    const usedRedemptions = answeredRes.rows.filter(r => r.redemption_used).length;
    const redemptionsRemaining = Math.max(0, 2 - usedRedemptions);
    const missedQuestionIds = answeredRes.rows
      .filter(r => !r.is_correct && !r.redemption_used)
      .map(r => r.question_id);

    const sanitizedQuestions = questions.map((q, idx) => ({
      id: q.id,
      questionIndex: idx,
      questionText: q.question_text,
      type: q.type,
      timeLimit: q.time_limit || 20,
      points: q.points ?? 1000,
      mediaUrl: q.media_url || '',
      options: q.type === 'type_answer'
        ? []
        : q.type === 'ordering'
          ? scrambleOrderingOptions(q.options || [])
          : (q.options || [])
    }));

    res.json({
      success: true,
      player: {
        id: player.id,
        nickname: player.nickname,
        avatar: player.avatar || cleanAvatar,
        sessionId: sess.id,
        pin: sess.pin,
        reconnectToken: signSelfPacedToken(id, player.id)
      },
      quizTitle: sess.quiz_title,
      quizTheme: sess.quiz_theme || {},
      score: player.score || 0,
      streak: player.streak || 0,
      powerUps: player.power_ups || { fifty_fifty: 1, double_points: 1, streak_shield: 1 },
      activePowerUps: player.active_powerups || {},
      answeredQuestionIds,
      missedQuestionIds,
      redemptionsRemaining,
      questions: sanitizedQuestions
    });
  } catch (err) {
    console.error('Self-paced join error:', err);
    res.status(500).json({ error: 'Failed to join self-paced challenge' });
  }
});

// 6.5 PUBLIC: Activate a Power-Up in Self-Paced Challenge
router.post('/:id/self-paced/powerup', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }

  const { playerId, reconnectToken, questionId, type } = req.body || {};
  if (!playerId || !UUID_REGEX.test(playerId) || !verifySelfPacedToken(id, playerId, reconnectToken)) {
    return res.status(401).json({ error: 'Unauthorized player action' });
  }
  const VALID = ['fifty_fifty', 'double_points', 'streak_shield'];
  if (!VALID.includes(type)) {
    return res.status(400).json({ error: 'Unknown power-up' });
  }
  if (type === 'fifty_fifty' && (!questionId || !UUID_REGEX.test(questionId))) {
    return res.status(400).json({ error: 'Valid questionId is required for 50/50' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const sessRes = await client.query(
      `SELECT id, quiz_id FROM game_sessions WHERE id = $1 AND mode = 'self_paced' AND status = 'active'`,
      [id]
    );
    if (sessRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Challenge not active' });
    }

    const pRes = await client.query(
      'SELECT power_ups, active_powerups FROM session_players WHERE id = $1 AND session_id = $2 FOR UPDATE',
      [playerId, id]
    );
    if (pRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Player not found' });
    }

    const powerUps = { fifty_fifty: 1, double_points: 1, streak_shield: 1, ...(pRes.rows[0].power_ups || {}) };
    const activePowerUps = { ...(pRes.rows[0].active_powerups || {}) };

    if ((powerUps[type] || 0) <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No charges remaining for this power-up' });
    }
    if (activePowerUps[type]) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Power-up already active for this question' });
    }

    let eliminatedOptionIds = [];
    if (type === 'fifty_fifty') {
      const qRes = await client.query('SELECT type FROM questions WHERE id = $1 AND quiz_id = $2', [questionId, sessRes.rows[0].quiz_id]);
      if (qRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Question not found' });
      }
      if (qRes.rows[0].type === 'type_answer' || qRes.rows[0].type === 'poll' || qRes.rows[0].type === 'ordering') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '50/50 only applies to multiple choice questions' });
      }
      const optsRes = await client.query('SELECT id, is_correct FROM options WHERE question_id = $1', [questionId]);
      const wrongOpts = optsRes.rows.filter(o => !o.is_correct);
      if (optsRes.rows.length < 3 || wrongOpts.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '50/50 requires at least 3 options' });
      }
      const shuffled = [...wrongOpts].sort(() => Math.random() - 0.5);
      eliminatedOptionIds = shuffled.slice(0, Math.min(2, wrongOpts.length)).map(o => o.id);
    }

    powerUps[type] -= 1;
    activePowerUps[type] = true;

    await client.query(
      'UPDATE session_players SET power_ups = $1::jsonb, active_powerups = $2::jsonb WHERE id = $3',
      [JSON.stringify(powerUps), JSON.stringify(activePowerUps), playerId]
    );
    await client.query('COMMIT');

    res.json({
      success: true,
      type,
      powerUps,
      activePowerUps,
      eliminatedOptionIds
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Self-paced powerup error:', err);
    res.status(500).json({ error: 'Failed to activate power-up' });
  } finally {
    client.release();
  }
});

// 7. PUBLIC: Submit an answer in a Self-Paced Challenge
router.post('/:id/self-paced/answer', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }

  const {
    playerId,
    reconnectToken,
    questionId,
    optionId,
    optionIds,
    orderedIds,
    answerText,
    wagerTier,
    isRedemption = false,
    timeTakenMs = 0
  } = req.body || {};
  if (!playerId || !UUID_REGEX.test(playerId) || !verifySelfPacedToken(id, playerId, reconnectToken)) {
    return res.status(401).json({ error: 'Unauthorized player submission' });
  }
  if (!questionId || !UUID_REGEX.test(questionId)) {
    return res.status(400).json({ error: 'Valid questionId is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const sessRes = await client.query(
      `SELECT id, quiz_id FROM game_sessions WHERE id = $1 AND mode = 'self_paced' AND status = 'active'`,
      [id]
    );
    if (sessRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Challenge has ended or does not exist' });
    }
    const quizId = sessRes.rows[0].quiz_id;

    // Lock player row first so parallel duplicate requests serialize cleanly
    const playerRes = await client.query(
      'SELECT score, streak, power_ups, active_powerups FROM session_players WHERE id = $1 AND session_id = $2 FOR UPDATE',
      [playerId, id]
    );
    if (playerRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Player not found in session' });
    }

    const alreadyRes = await client.query(
      'SELECT id, is_correct, redemption_used FROM player_answers WHERE session_id = $1 AND player_id = $2 AND question_id = $3',
      [id, playerId, questionId]
    );

    if (isRedemption) {
      if (alreadyRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'You must answer a question before redeeming it' });
      }
      if (alreadyRes.rows[0].is_correct) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Question was already answered correctly' });
      }
      if (alreadyRes.rows[0].redemption_used) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Redemption already used for this question' });
      }
      const usedRes = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM player_answers WHERE session_id = $1 AND player_id = $2 AND redemption_used = true',
        [id, playerId]
      );
      if ((usedRes.rows[0]?.cnt || 0) >= 2) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Maximum of 2 redemption chances used' });
      }
    } else if (alreadyRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Question already answered' });
    }

    const qRes = await client.query(
      'SELECT * FROM questions WHERE id = $1 AND quiz_id = $2',
      [questionId, quizId]
    );
    if (qRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Question not found' });
    }
    const q = qRes.rows[0];

    const optsRes = await client.query(
      'SELECT * FROM options WHERE question_id = $1 ORDER BY color_index ASC',
      [questionId]
    );
    const options = optsRes.rows;

    let currentScore = playerRes.rows[0].score || 0;
    let currentStreak = playerRes.rows[0].streak || 0;
    const powerUps = { fifty_fifty: 1, double_points: 1, streak_shield: 1, ...(playerRes.rows[0].power_ups || {}) };
    const activePowerUps = isRedemption ? {} : (playerRes.rows[0].active_powerups || {});
    const doubleUsed = !isRedemption && !!activePowerUps.double_points;
    let shieldUsed = false;
    let bonusPowerUp = null;

    const graded = gradeAnswer({ ...q, options }, { optionId, optionIds, orderedIds, answerText });
    if (graded.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: graded.error });
    }

    const { isCorrect, closeMatch, creditFactor, optionId: chosenOptionId, answerText: storedAnswerText, answerJson } = graded;
    const isPoll = q.type === 'poll';
    const safeTimeMs = Math.max(0, Math.min(parseInt(timeTakenMs, 10) || 0, (q.time_limit || 20) * 1000));
    let pointsAwarded = 0;
    let appliedWagerTier = 'normal';
    let wagerPenalty = 0;

    if (!isPoll) {
      if (isRedemption) {
        if (isCorrect || creditFactor > 0) {
          const basePoints = Number.isFinite(Number(q.points)) ? Number(q.points) : 1000;
          pointsAwarded = Math.round(basePoints * 0.5 * creditFactor);
          currentScore += pointsAwarded;
        }
      } else {
        if (isCorrect) {
          currentStreak += 1;
        } else if (creditFactor > 0) {
          currentStreak = currentStreak || 0;
        } else if (activePowerUps.streak_shield && currentStreak > 0) {
          shieldUsed = true;
        } else {
          currentStreak = 0;
        }

        const basePoints = Number.isFinite(Number(q.points)) ? Number(q.points) : 1000;
        let rawPoints = 0;
        if (basePoints > 0 && creditFactor > 0) {
          const timeLimitMs = (q.time_limit || 20) * 1000;
          const speedFactor = Math.max(0.5, 1 - (safeTimeMs / (timeLimitMs * 2)));
          rawPoints = Math.round(basePoints * speedFactor * creditFactor);
          if (isCorrect && currentStreak > 1) {
            rawPoints += Math.min(currentStreak * 50, 500);
          }
          if (doubleUsed) {
            rawPoints *= 2;
          }
        }

        const wagerRes = applyWager(rawPoints, creditFactor > 0, isPoll, wagerTier, currentScore);
        pointsAwarded = wagerRes.pointsDelta;
        appliedWagerTier = wagerRes.wagerTier;
        wagerPenalty = wagerRes.wagerPenalty;
        currentScore = Math.max(0, currentScore + pointsAwarded);

        if (isCorrect && currentStreak > 0 && currentStreak % 3 === 0) {
          const pool = ['fifty_fifty', 'double_points', 'streak_shield'];
          bonusPowerUp = pool[Math.floor(Math.random() * pool.length)];
          powerUps[bonusPowerUp] = (powerUps[bonusPowerUp] || 0) + 1;
        }
      }
    }

    if (isRedemption) {
      await client.query(
        `UPDATE player_answers
         SET option_id = $1, answer_text = $2, answer_json = $3::jsonb,
             is_correct = $4, points_awarded = points_awarded + $5,
             redemption_used = true, answered_at = NOW()
         WHERE id = $6`,
        [chosenOptionId, storedAnswerText, answerJson ? JSON.stringify(answerJson) : null, isCorrect, pointsAwarded, alreadyRes.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO player_answers (session_id, player_id, question_id, option_id, answer_text, answer_json, is_correct, time_taken_ms, points_awarded)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [id, playerId, questionId, chosenOptionId, storedAnswerText, answerJson ? JSON.stringify(answerJson) : null, isCorrect, safeTimeMs, pointsAwarded]
      );
    }

    await client.query(
      `UPDATE session_players SET score = $1, streak = $2, power_ups = $3::jsonb, active_powerups = '{}'::jsonb WHERE id = $4`,
      [currentScore, currentStreak, JSON.stringify(powerUps), playerId]
    );
    await client.query('COMMIT');

    const correctOptions = isPoll
      ? []
      : q.type === 'ordering'
        ? [...options].sort((a, b) => (a.color_index ?? 0) - (b.color_index ?? 0)).map(o => ({ id: o.id, option_text: o.option_text }))
        : options.filter(o => o.is_correct || q.type === 'type_answer').map(o => ({ id: o.id, option_text: o.option_text }));

    res.json({
      success: true,
      isCorrect,
      closeMatch: !!closeMatch,
      creditFactor,
      isPoll,
      isRedemption: !!isRedemption,
      pointsAwarded,
      wagerTier: appliedWagerTier,
      wagerPenalty,
      doubleUsed,
      shieldUsed,
      bonusPowerUp,
      powerUps,
      totalScore: currentScore,
      streak: currentStreak,
      explanation: q.explanation || '',
      correctOptionIds: correctOptions.map(o => o.id),
      correctOptions
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Question already answered' });
    }
    console.error('Self-paced answer error:', err);
    res.status(500).json({ error: 'Failed to submit answer' });
  } finally {
    client.release();
  }
});

// 8. PUBLIC: Self-Paced Leaderboard
router.get('/:id/self-paced/leaderboard', async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }
  try {
    const playersRes = await db.query(
      `SELECT id, nickname, avatar, score, streak
       FROM session_players
       WHERE session_id = $1
       ORDER BY score DESC, joined_at ASC`,
      [id]
    );
    const ranked = playersRes.rows.map((p, idx) => ({ ...p, rank: idx + 1 }));
    const playerId = req.query.playerId;
    const myRank = playerId ? ranked.find(p => p.id === playerId) || null : null;
    res.json({
      leaderboard: ranked.slice(0, 50),
      totalPlayers: ranked.length,
      myRank
    });
  } catch (err) {
    console.error('Self-paced leaderboard error:', err);
    res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

// 9. ADMIN: Monitor active Self-Paced Challenge
router.get('/:id/self-paced/host-status', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid session ID format' });
  }
  try {
    const sessRes = await db.query(
      `SELECT s.*, q.title as quiz_title, q.user_id as quiz_owner_id,
              (SELECT COUNT(*)::int FROM questions WHERE quiz_id = q.id) as total_questions
       FROM game_sessions s
       JOIN quizzes q ON q.id = s.quiz_id
       WHERE s.id = $1`,
      [id]
    );
    if (sessRes.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const sess = sessRes.rows[0];
    if (req.user.role !== 'superadmin' && sess.quiz_owner_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    const playersRes = await db.query(
      `SELECT sp.id, sp.nickname, sp.avatar, sp.score, sp.streak,
              (SELECT COUNT(*)::int FROM player_answers pa WHERE pa.player_id = sp.id AND pa.session_id = $1) as answered_count
       FROM session_players sp
       WHERE sp.session_id = $1
       ORDER BY sp.score DESC, sp.joined_at ASC`,
      [id]
    );
    res.json({
      session: {
        id: sess.id,
        pin: sess.pin,
        status: sess.status,
        mode: sess.mode || 'self_paced',
        title: sess.quiz_title,
        totalQuestions: sess.total_questions
      },
      players: playersRes.rows.map((p, idx) => ({ ...p, rank: idx + 1 }))
    });
  } catch (err) {
    console.error('Self-paced host status error:', err);
    res.status(500).json({ error: 'Failed to load challenge status' });
  }
});

module.exports = router;
