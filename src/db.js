const { Pool } = require('pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Use pooler host if configured for reliable IPv4 connections
const host = process.env.POOLER_HOST || process.env.host;
const user = process.env.POOLER_USER || process.env.user;
const port = parseInt(process.env.DB_PORT || process.env.db_port || '5432', 10);
const database = process.env.database || 'postgres';
const password = process.env.password;

console.log(`[DB] Initializing PostgreSQL pool to ${host}:${port} as ${user}...`);

const pool = new Pool({
  host,
  port,
  database,
  user,
  password,
  ssl: {
    rejectUnauthorized: false
  },
  max: 20,
  idleTimeoutMillis: 60000,
  connectionTimeoutMillis: 15000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000
});

pool.on('error', (err) => {
  console.error('[DB] Pool idle connection warning:', err.message);
});

async function safeQuery(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    if (err.message && (err.message.includes('Connection terminated') || err.message.includes('timeout'))) {
      console.warn('[DB] Connection dropped, retrying query once...');
      return await pool.query(text, params);
    }
    throw err;
  }
}

async function initDb() {
  const client = await pool.connect();
  try {
    console.log('[DB] Running database migrations & schema setup...');
    
    // Enable uuid extension if available
    await client.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);

    // 0. Users table (Multi-admin & Super Admin accounts)
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role VARCHAR(50) DEFAULT 'admin',
        status VARCHAR(50) DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // 1. Quizzes table
    await client.query(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        cover_image TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Ensure user_id column exists on quizzes if table was created previously
    await client.query(`
      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
    `);

    // 2. Questions table
    await client.query(`
      CREATE TABLE IF NOT EXISTS questions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        quiz_id UUID NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        question_text TEXT NOT NULL,
        type VARCHAR(20) DEFAULT 'quiz_4',
        time_limit INT DEFAULT 20,
        points INT DEFAULT 1000,
        slide_order INT NOT NULL,
        media_url TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // 3. Options table
    await client.query(`
      CREATE TABLE IF NOT EXISTS options (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        option_text TEXT NOT NULL,
        is_correct BOOLEAN DEFAULT false,
        color_index INT NOT NULL
      );
    `);

    // 4. Game sessions table
    await client.query(`
      CREATE TABLE IF NOT EXISTS game_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        quiz_id UUID NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        pin VARCHAR(8) NOT NULL,
        status VARCHAR(20) DEFAULT 'lobby',
        current_question_index INT DEFAULT -1,
        started_at TIMESTAMPTZ DEFAULT NOW(),
        ended_at TIMESTAMPTZ
      );
    `);

    // 5. Session players table
    await client.query(`
      CREATE TABLE IF NOT EXISTS session_players (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES game_sessions(id) ON DELETE CASCADE,
        nickname VARCHAR(100) NOT NULL,
        score INT DEFAULT 0,
        streak INT DEFAULT 0,
        rank INT DEFAULT 0,
        joined_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // 6. Player answers table (detailed history tracking with foreign keys as requested)
    await client.query(`
      CREATE TABLE IF NOT EXISTS player_answers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES game_sessions(id) ON DELETE CASCADE,
        player_id UUID NOT NULL REFERENCES session_players(id) ON DELETE CASCADE,
        question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        option_id UUID REFERENCES options(id) ON DELETE SET NULL,
        is_correct BOOLEAN DEFAULT false,
        time_taken_ms INT DEFAULT 0,
        points_awarded INT DEFAULT 0,
        answered_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Create helpful indices
    await client.query(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_quizzes_user_id ON quizzes(user_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_questions_quiz_id ON questions(quiz_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_options_question_id ON options(question_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sessions_status ON game_sessions(status);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_player_answers_session ON player_answers(session_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_player_answers_player ON player_answers(player_id);`);

    console.log('[DB] Database schema and tables verified successfully!');
  } catch (err) {
    console.error('[DB] Schema init error:', err);
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================
// HIGH-THROUGHPUT BATCH OPERATIONS FOR 1000+ CONCURRENT USERS
// ============================================================
const answerBuffer = [];
let answerFlushTimer = null;

function queueAnswer(answer) {
  answerBuffer.push(answer);
  // Auto-flush immediately if buffer reaches 50, otherwise flush every 1 second
  if (answerBuffer.length >= 50) {
    flushAnswers();
  } else if (!answerFlushTimer) {
    answerFlushTimer = setTimeout(() => {
      answerFlushTimer = null;
      flushAnswers();
    }, 1000);
  }
}

async function flushAnswers() {
  if (answerFlushTimer) {
    clearTimeout(answerFlushTimer);
    answerFlushTimer = null;
  }
  if (answerBuffer.length === 0) return;

  const batch = answerBuffer.splice(0, 100);
  const valueClauses = [];
  const params = [];
  let paramIdx = 1;

  for (const item of batch) {
    valueClauses.push(`($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6})`);
    params.push(
      item.sessionId,
      item.playerId,
      item.questionId,
      item.optionId || null,
      item.isCorrect,
      item.timeTakenMs || 0,
      item.pointsAwarded || 0
    );
    paramIdx += 7;
  }

  const queryText = `
    INSERT INTO player_answers (session_id, player_id, question_id, option_id, is_correct, time_taken_ms, points_awarded)
    VALUES ${valueClauses.join(', ')}
  `;

  try {
    await safeQuery(queryText, params);
  } catch (err) {
    console.error('[DB] Batch answer insert error:', err.message);
  }

  // If more remain in queue, flush next chunk
  if (answerBuffer.length > 0) {
    setImmediate(flushAnswers);
  }
}

// Bulk update scores and ranks for up to 1000 players in a single SQL operation
async function batchUpdateSessionPlayers(playersList) {
  if (!playersList || playersList.length === 0) return;

  // Process in chunks of 200 to stay well within Postgres parameter limits
  const chunkSize = 200;
  for (let i = 0; i < playersList.length; i += chunkSize) {
    const chunk = playersList.slice(i, i + chunkSize);
    const valueClauses = [];
    const params = [];
    let paramIdx = 1;

    for (const p of chunk) {
      valueClauses.push(`($${paramIdx}::uuid, $${paramIdx + 1}::int, $${paramIdx + 2}::int, $${paramIdx + 3}::int)`);
      params.push(p.id, p.score || 0, p.streak || 0, p.rank || 0);
      paramIdx += 4;
    }

    const queryText = `
      UPDATE session_players AS sp
      SET score = v.score, streak = v.streak, rank = v.rank
      FROM (VALUES ${valueClauses.join(', ')}) AS v(id, score, streak, rank)
      WHERE sp.id = v.id
    `;

    try {
      await safeQuery(queryText, params);
    } catch (err) {
      console.error('[DB] Batch player update error:', err.message);
    }
  }
}

module.exports = {
  pool,
  query: safeQuery,
  initDb,
  queueAnswer,
  flushAnswers,
  batchUpdateSessionPlayers
};

