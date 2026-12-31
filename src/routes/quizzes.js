const express = require('express');
const { requireAuth } = require('../middleware/auth');
const db = require('../db');
const { generateQuizQuestions, enhanceQuestion } = require('../utils/aiGenerator');

const router = express.Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePoints(val) {
  if (val === undefined || val === null || val === '') return 1000;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.min(Math.round(num), 10000) : 1000;
}

function parseTimeLimit(val) {
  const num = parseInt(val, 10);
  return Number.isFinite(num) && num >= 5 ? Math.min(num, 300) : 20;
}

function sanitizeSafeUrl(val) {
  if (typeof val !== 'string') return '';
  const clean = val.trim().slice(0, 2000);
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return clean;
    }
  } catch {}
  return '';
}

function normalizeQuestionType(val) {
  if (['quiz_2', 'quiz_4', 'multi_select', 'ordering', 'type_answer', 'poll'].includes(val)) return val;
  return 'quiz_4';
}

function sanitizeQuizTheme(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const hexOk = (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim());
  const presets = ['ember', 'ocean', 'forest', 'midnight', 'bronze', 'arctic', 'custom'];
  const cards = ['rounded', 'sharp', 'elevated', 'outlined'];
  const fonts = ['modern', 'editorial', 'technical'];
  const backdrops = ['solid', 'grid', 'gradient', 'spotlight'];
  const layouts = ['grid_2x2', 'list_stack'];
  const animations = ['smooth', 'snappy', 'cinematic', 'kinetic'];
  return {
    preset: presets.includes(src.preset) ? src.preset : 'ember',
    primaryColor: hexOk(src.primaryColor) ? src.primaryColor.trim() : '#c2410c',
    accentColor: hexOk(src.accentColor) ? src.accentColor.trim() : '#d97706',
    cardStyle: cards.includes(src.cardStyle) ? src.cardStyle : 'rounded',
    fontStyle: fonts.includes(src.fontStyle) ? src.fontStyle : 'modern',
    backdrop: backdrops.includes(src.backdrop) ? src.backdrop : 'grid',
    layout: layouts.includes(src.layout) ? src.layout : 'grid_2x2',
    animation: animations.includes(src.animation) ? src.animation : 'smooth'
  };
}

async function insertQuestionsAndOptions(client, quizId, questions) {
  const safeQuestions = questions.slice(0, 100);
  for (let i = 0; i < safeQuestions.length; i++) {
    const q = safeQuestions[i] || {};
    const qType = normalizeQuestionType(q.type);
    const qRes = await client.query(
      `INSERT INTO questions (quiz_id, question_text, type, time_limit, points, slide_order, media_url, explanation)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        quizId,
        String(q.question_text || 'Untitled Question').slice(0, 1000),
        qType,
        parseTimeLimit(q.time_limit),
        qType === 'poll' ? 0 : parsePoints(q.points),
        i,
        sanitizeSafeUrl(q.media_url),
        String(q.explanation || '').slice(0, 2000)
      ]
    );
    const questionId = qRes.rows[0].id;

    const opts = Array.isArray(q.options) ? q.options.slice(0, 4) : [];
    for (let j = 0; j < opts.length; j++) {
      const opt = opts[j] || {};
      const colorIndex = Number.isInteger(opt.color_index) && opt.color_index >= 0 && opt.color_index < 4 ? opt.color_index : j;
      await client.query(
        `INSERT INTO options (question_id, option_text, is_correct, color_index)
         VALUES ($1, $2, $3, $4)`,
        [questionId, String(opt.option_text || '').slice(0, 500), (qType === 'type_answer' || qType === 'ordering') ? true : !!opt.is_correct, colorIndex]
      );
    }
  }
}

// 1. Get all quizzes
router.get('/', requireAuth, async (req, res) => {
  try {
    if (req.user.role === 'superadmin') {
      // Super admin can see all quizzes across all users with creator email & private nickname
      const result = await db.query(`
        SELECT q.*, 
          COALESCE(u.email, 'Admin') as creator_email,
          u.admin_nickname as creator_nickname,
          (SELECT COUNT(*)::int FROM questions WHERE quiz_id = q.id) as question_count
        FROM quizzes q
        LEFT JOIN users u ON q.user_id = u.id
        ORDER BY q.updated_at DESC
      `);
      return res.json(result.rows);
    }

    // Standard admin/user can only view their own quizzes
    const result = await db.query(`
      SELECT q.*, 
        (SELECT COUNT(*)::int FROM questions WHERE quiz_id = q.id) as question_count
      FROM quizzes q
      WHERE q.user_id = $1
      ORDER BY q.updated_at DESC
    `, [req.user.userId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching quizzes:', err);
    res.status(500).json({ error: 'Failed to fetch quizzes' });
  }
});

// 2. Get single quiz with all slides and options
router.get('/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid quiz ID format' });
  }
  try {
    let quizResult;
    if (req.user.role === 'superadmin') {
      quizResult = await db.query(`
        SELECT q.*, COALESCE(u.email, 'Admin') as creator_email, u.admin_nickname as creator_nickname
        FROM quizzes q 
        LEFT JOIN users u ON q.user_id = u.id 
        WHERE q.id = $1
      `, [id]);
    } else {
      quizResult = await db.query('SELECT * FROM quizzes WHERE id = $1 AND user_id = $2', [id, req.user.userId]);
    }

    if (quizResult.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found or unauthorized' });
    }

    const quiz = quizResult.rows[0];

    // Fetch questions ordered by slide_order
    const questionsResult = await db.query(
      'SELECT * FROM questions WHERE quiz_id = $1 ORDER BY slide_order ASC',
      [id]
    );

    const questions = questionsResult.rows;

    // Fetch all options for these questions
    if (questions.length > 0) {
      const questionIds = questions.map(q => q.id);
      const optionsResult = await db.query(
        'SELECT * FROM options WHERE question_id = ANY($1::uuid[]) ORDER BY color_index ASC',
        [questionIds]
      );

      const optionsByQ = {};
      optionsResult.rows.forEach(opt => {
        if (!optionsByQ[opt.question_id]) optionsByQ[opt.question_id] = [];
        optionsByQ[opt.question_id].push(opt);
      });

      questions.forEach(q => {
        q.options = optionsByQ[q.id] || [];
      });
    }

    quiz.questions = questions;
    res.json(quiz);
  } catch (err) {
    console.error('Error fetching quiz details:', err);
    res.status(500).json({ error: 'Failed to fetch quiz details' });
  }
});

// 3. Create a new quiz with slides
router.post('/', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access to quizzes. Please use an Admin account to create quizzes.' });
  }

  const { title, description, cover_image, shuffle_options = false, shuffle_questions = false, theme = {}, questions = [] } = req.body || {};
  if (typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Title is required' });
  }
  const cleanTitle = title.trim().slice(0, 255);
  const cleanDesc = typeof description === 'string' ? description.slice(0, 2000) : '';
  const cleanCover = sanitizeSafeUrl(cover_image);
  const cleanTheme = sanitizeQuizTheme(theme);

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const quizRes = await client.query(
      `INSERT INTO quizzes (title, description, cover_image, shuffle_options, shuffle_questions, theme, user_id) 
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING *`,
      [cleanTitle, cleanDesc, cleanCover, !!shuffle_options, !!shuffle_questions, JSON.stringify(cleanTheme), req.user.userId]
    );
    const newQuiz = quizRes.rows[0];

    // Insert questions and options
    await insertQuestionsAndOptions(client, newQuiz.id, Array.isArray(questions) ? questions : []);

    await client.query('COMMIT');
    res.status(201).json({ success: true, quiz: newQuiz });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error creating quiz:', err);
    res.status(500).json({ error: 'Failed to create quiz' });
  } finally {
    client.release();
  }
});

// 4. Update an existing quiz with slides
router.put('/:id', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access to quizzes.' });
  }

  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid quiz ID format' });
  }
  const { title, description, cover_image, shuffle_options = false, shuffle_questions = false, theme = {}, questions = [] } = req.body || {};

  if (typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Title is required' });
  }
  const cleanTitle = title.trim().slice(0, 255);
  const cleanDesc = typeof description === 'string' ? description.slice(0, 2000) : '';
  const cleanCover = sanitizeSafeUrl(cover_image);
  const cleanTheme = sanitizeQuizTheme(theme);

  // Verify ownership
  const checkOwner = await db.query('SELECT user_id FROM quizzes WHERE id = $1', [id]);
  if (checkOwner.rows.length === 0) {
    return res.status(404).json({ error: 'Quiz not found' });
  }
  if (checkOwner.rows[0].user_id !== req.user.userId) {
    return res.status(403).json({ error: 'Unauthorized: You can only edit your own quizzes.' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `UPDATE quizzes SET title = $1, description = $2, cover_image = $3, shuffle_options = $4, shuffle_questions = $5, theme = $6::jsonb, updated_at = NOW()
       WHERE id = $7 AND user_id = $8`,
      [cleanTitle, cleanDesc, cleanCover, !!shuffle_options, !!shuffle_questions, JSON.stringify(cleanTheme), id, req.user.userId]
    );

    // Delete old questions (options cascade deleted)
    await client.query('DELETE FROM questions WHERE quiz_id = $1', [id]);

    // Reinsert updated questions & options
    await insertQuestionsAndOptions(client, id, Array.isArray(questions) ? questions : []);

    await client.query('COMMIT');
    res.json({ success: true, message: 'Quiz updated successfully' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error updating quiz:', err);
    res.status(500).json({ error: 'Failed to update quiz' });
  } finally {
    client.release();
  }
});

// 4.5 Duplicate an existing quiz (with all slides and options)
router.post('/:id/duplicate', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access to quizzes.' });
  }

  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid quiz ID format' });
  }

  const client = await db.pool.connect();
  try {
    const origRes = await client.query('SELECT * FROM quizzes WHERE id = $1 AND user_id = $2', [id, req.user.userId]);
    if (origRes.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found or unauthorized' });
    }
    const orig = origRes.rows[0];

    const qRes = await client.query('SELECT * FROM questions WHERE quiz_id = $1 ORDER BY slide_order ASC', [id]);
    const questions = qRes.rows;

    if (questions.length > 0) {
      const qIds = questions.map(q => q.id);
      const oRes = await client.query('SELECT * FROM options WHERE question_id = ANY($1::uuid[]) ORDER BY color_index ASC', [qIds]);
      const byQ = {};
      oRes.rows.forEach(o => {
        if (!byQ[o.question_id]) byQ[o.question_id] = [];
        byQ[o.question_id].push(o);
      });
      questions.forEach(q => { q.options = byQ[q.id] || []; });
    }

    await client.query('BEGIN');
    const copyTitle = `${orig.title} (Copy)`.slice(0, 255);
    const newQuizRes = await client.query(
      `INSERT INTO quizzes (title, description, cover_image, shuffle_options, shuffle_questions, theme, user_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING *`,
      [copyTitle, orig.description || '', orig.cover_image || '', !!orig.shuffle_options, !!orig.shuffle_questions, JSON.stringify(sanitizeQuizTheme(orig.theme)), req.user.userId]
    );
    const duplicated = newQuizRes.rows[0];

    await insertQuestionsAndOptions(client, duplicated.id, questions);
    await client.query('COMMIT');

    res.status(201).json({ success: true, quiz: duplicated });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error duplicating quiz:', err);
    res.status(500).json({ error: 'Failed to duplicate quiz' });
  } finally {
    client.release();
  }
});

// 5. Delete a quiz
router.delete('/:id', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access to quizzes.' });
  }

  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid quiz ID format' });
  }
  try {
    const checkOwner = await db.query('SELECT user_id FROM quizzes WHERE id = $1', [id]);
    if (checkOwner.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found' });
    }
    if (checkOwner.rows[0].user_id !== req.user.userId) {
      return res.status(403).json({ error: 'Unauthorized: You can only delete your own quizzes.' });
    }

    await db.query('DELETE FROM quizzes WHERE id = $1 AND user_id = $2', [id, req.user.userId]);
    res.json({ success: true, message: 'Quiz deleted successfully' });
  } catch (err) {
    console.error('Error deleting quiz:', err);
    res.status(500).json({ error: 'Failed to delete quiz' });
  }
});

// 6. Robust AI Question Generator (supports all 6 types + mixed, difficulty, tone, audience, language, source notes & batching)
router.post('/generate-ai', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access.' });
  }
  const apiKey = process.env.gemini_api_key;
  if (!apiKey) {
    return res.status(500).json({ error: 'Gemini API key is not configured in environment' });
  }

  const { topic, sourceText } = req.body || {};
  if ((!topic || !String(topic).trim()) && (!sourceText || !String(sourceText).trim())) {
    return res.status(400).json({ error: 'Topic prompt or source study notes are required' });
  }

  try {
    const questions = await generateQuizQuestions(req.body || {}, apiKey);
    if (!questions || questions.length === 0) {
      return res.status(502).json({ error: 'AI returned no valid questions. Try rephrasing your prompt.' });
    }
    res.json({ success: true, questions, count: questions.length });
  } catch (err) {
    console.error('Error generating AI questions:', err);
    res.status(502).json({ error: 'Failed to generate questions with AI: ' + err.message });
  }
});

// 6.5 AI Single-Question Enhance / Regenerate / Explanation / Distractors
router.post('/ai-enhance', requireAuth, async (req, res) => {
  if (req.user.role === 'superadmin') {
    return res.status(403).json({ error: 'Super Admin has read-only access.' });
  }
  const apiKey = process.env.gemini_api_key;
  if (!apiKey) {
    return res.status(500).json({ error: 'Gemini API key is not configured in environment' });
  }
  try {
    const result = await enhanceQuestion(req.body || {}, apiKey);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Error enhancing AI question:', err);
    res.status(400).json({ error: err.message || 'AI enhancement failed' });
  }
});

module.exports = router;
