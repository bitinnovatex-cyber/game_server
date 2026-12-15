const express = require('express');
const { requireAuth } = require('../middleware/auth');
const db = require('../db');

const router = express.Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePoints(val) {
  if (val === undefined || val === null || val === '') return 1000;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 1000;
}

function parseTimeLimit(val) {
  const num = parseInt(val, 10);
  return Number.isFinite(num) && num > 0 ? num : 20;
}

async function insertQuestionsAndOptions(client, quizId, questions) {
  const safeQuestions = questions.slice(0, 100);
  for (let i = 0; i < safeQuestions.length; i++) {
    const q = safeQuestions[i] || {};
    const qRes = await client.query(
      `INSERT INTO questions (quiz_id, question_text, type, time_limit, points, slide_order, media_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        quizId,
        String(q.question_text || 'Untitled Question').slice(0, 1000),
        q.type === 'quiz_2' ? 'quiz_2' : 'quiz_4',
        parseTimeLimit(q.time_limit),
        parsePoints(q.points),
        i,
        String(q.media_url || '').slice(0, 2000)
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
        [questionId, String(opt.option_text || '').slice(0, 500), !!opt.is_correct, colorIndex]
      );
    }
  }
}

// 1. Get all quizzes
router.get('/', requireAuth, async (req, res) => {
  try {
    if (req.user.role === 'superadmin') {
      // Super admin can see all quizzes across all users with creator email
      const result = await db.query(`
        SELECT q.*, 
          COALESCE(u.email, 'Admin') as creator_email,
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
        SELECT q.*, COALESCE(u.email, 'Admin') as creator_email 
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

  const { title, description, cover_image, shuffle_options = false, questions = [] } = req.body || {};
  if (typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Title is required' });
  }
  const cleanTitle = title.trim().slice(0, 255);
  const cleanDesc = typeof description === 'string' ? description.slice(0, 2000) : '';
  const cleanCover = typeof cover_image === 'string' ? cover_image.slice(0, 2000) : '';

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const quizRes = await client.query(
      `INSERT INTO quizzes (title, description, cover_image, shuffle_options, user_id) 
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [cleanTitle, cleanDesc, cleanCover, !!shuffle_options, req.user.userId]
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
  const { title, description, cover_image, shuffle_options = false, questions = [] } = req.body || {};

  if (typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: 'Title is required' });
  }
  const cleanTitle = title.trim().slice(0, 255);
  const cleanDesc = typeof description === 'string' ? description.slice(0, 2000) : '';
  const cleanCover = typeof cover_image === 'string' ? cover_image.slice(0, 2000) : '';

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
      `UPDATE quizzes SET title = $1, description = $2, cover_image = $3, shuffle_options = $4, updated_at = NOW()
       WHERE id = $5 AND user_id = $6`,
      [cleanTitle, cleanDesc, cleanCover, !!shuffle_options, id, req.user.userId]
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
      `INSERT INTO quizzes (title, description, cover_image, shuffle_options, user_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [copyTitle, orig.description || '', orig.cover_image || '', !!orig.shuffle_options, req.user.userId]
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

// 6. AI Question Generator using Gemini API
router.post('/generate-ai', requireAuth, async (req, res) => {
  const { topic, count = 5, type = 'quiz_4' } = req.body || {};
  const apiKey = process.env.gemini_api_key;

  if (!apiKey) {
    return res.status(500).json({ error: 'Gemini API key is not configured in environment' });
  }
  if (typeof topic !== 'string' || !topic.trim()) {
    return res.status(400).json({ error: 'Topic or content prompt is required' });
  }
  const cleanTopic = topic.trim().slice(0, 5000);

  const numQuestions = Math.min(Math.max(parseInt(count, 10) || 5, 1), 50);
  const prompt = `You are a quiz master creating an engaging, high-energy live quiz for PS SkillSift.
Topic/Source Material: "${cleanTopic}".
Generate ${numQuestions} engaging, accurate questions.
Question Type: ${type === 'quiz_2' ? 'True/False (2 choices)' : 'Multiple Choice (4 choices)'}.

Return ONLY a pure JSON array (no markdown code blocks, no backticks, no explanations) where each item has this exact schema:
[
  {
    "question_text": "The question text here",
    "type": "${type}",
    "time_limit": 20,
    "points": 1000,
    "options": [
      { "option_text": "Choice 1", "is_correct": true },
      { "option_text": "Choice 2", "is_correct": false },
      ${type === 'quiz_4' ? '{ "option_text": "Choice 3", "is_correct": false },\n      { "option_text": "Choice 4", "is_correct": false }' : ''}
    ]
  }
]
Rules:
- For 4-choice questions, provide exactly 4 distinct options with exactly one correct option.
- For 2-choice questions, provide "True" and "False" as the two options with one marked correct.
- Make the questions fun, educational, and clear.`;

  try {
    const models = ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-lite-latest'];
    let aiRes = null;
    let lastErrText = '';

    for (const model of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      aiRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            responseMimeType: 'application/json'
          }
        })
      });
      if (aiRes.ok) break;
      lastErrText = await aiRes.text();
    }

    if (!aiRes || !aiRes.ok) {
      console.error('Gemini API call failed:', lastErrText);
      return res.status(502).json({ error: 'AI generation service failed. Check API key.' });
    }

    const aiData = await aiRes.json();
    let text = aiData.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      return res.status(500).json({ error: 'Empty response from Gemini AI' });
    }

    // Clean up potential markdown wrapper
    text = text.trim();
    if (text.startsWith('```json')) {
      text = text.substring(7);
    } else if (text.startsWith('```')) {
      text = text.substring(3);
    }
    if (text.endsWith('```')) {
      text = text.substring(0, text.length - 3);
    }

    const parsed = JSON.parse(text.trim());
    const rawQuestions = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.questions) ? parsed.questions : []);

    const qType = type === 'quiz_2' ? 'quiz_2' : 'quiz_4';
    const questions = rawQuestions.map((q) => {
      const rawOpts = Array.isArray(q.options) ? q.options : [];
      const expectedLen = qType === 'quiz_2' ? 2 : 4;
      const normalizedOpts = rawOpts.slice(0, expectedLen).map((o, idx) => ({
        option_text: String(o.option_text || (qType === 'quiz_2' ? (idx === 0 ? 'True' : 'False') : `Choice ${idx + 1}`)),
        is_correct: !!o.is_correct,
        color_index: Number.isInteger(o.color_index) ? o.color_index : (qType === 'quiz_2' ? (idx === 0 ? 1 : 0) : idx)
      }));
      if (normalizedOpts.length > 0 && !normalizedOpts.some(o => o.is_correct)) {
        normalizedOpts[0].is_correct = true;
      }
      return {
        question_text: String(q.question_text || 'Untitled Question'),
        type: qType,
        time_limit: parseTimeLimit(q.time_limit),
        points: parsePoints(q.points),
        media_url: '',
        options: normalizedOpts
      };
    });

    res.json({ success: true, questions });
  } catch (err) {
    console.error('Error generating AI questions:', err);
    res.status(500).json({ error: 'Failed to generate questions with AI: ' + err.message });
  }
});

module.exports = router;
