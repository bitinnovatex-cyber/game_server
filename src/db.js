const { Pool } = require('pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Use DATABASE_URL if provided, otherwise use pooler/direct host settings
const connectionString = process.env.DATABASE_URL;
const host = process.env.POOLER_HOST || process.env.host;
const user = process.env.POOLER_USER || process.env.user;
const port = parseInt(process.env.DB_PORT || process.env.db_port || '5432', 10);
const database = process.env.database || 'postgres';
const password = process.env.password;

console.log(
  connectionString
    ? '[DB] Initializing PostgreSQL pool via DATABASE_URL...'
    : `[DB] Initializing PostgreSQL pool to ${host}:${port} as ${user}...`
);

const poolConfig = connectionString
  ? { connectionString }
  : { host, port, database, user, password };

const pool = new Pool({
  ...poolConfig,
  ssl: {
    rejectUnauthorized: false
  },
  max: parseInt(process.env.DB_POOL_MAX || '10', 10),
  min: 0,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
  statement_timeout: 15000,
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
    const msg = err.message || '';
    if (
      err.code === 'ECONNRESET' ||
      msg.includes('Connection terminated') ||
      msg.includes('timeout') ||
      msg.includes('ECONNRESET')
    ) {
      console.warn('[DB] Connection dropped, retrying query once...');
      return await pool.query(text, params);
    }
    throw err;
  }
}

async function initDb(retries = 3) {
  let client;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      client = await pool.connect();
      break;
    } catch (err) {
      console.warn(`[DB] Connection attempt ${attempt}/${retries} failed:`, err.message);
      if (attempt === retries) throw err;
      await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
  try {
    console.log('[DB] Running database migrations & schema setup...');

    // Enable uuid extension if available
    await client.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`).catch(() => {});

    // Run all table, column, and index migrations in a single round-trip for fast startup
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role VARCHAR(50) DEFAULT 'admin',
        status VARCHAR(50) DEFAULT 'pending',
        admin_nickname VARCHAR(100),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_nickname VARCHAR(100);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INT DEFAULT 1;

      UPDATE users
      SET admin_nickname = CASE LOWER(email)
        WHEN 'erodesanthos@gmail.com' THEN 'myself'
        WHEN 'jaison7373@gmail.com' THEN 'jaison'
        WHEN 'swedham.cs25@bitsathy.ac.in' THEN 'swedha akka'
        ELSE admin_nickname
      END
      WHERE LOWER(email) IN ('erodesanthos@gmail.com', 'jaison7373@gmail.com', 'swedham.cs25@bitsathy.ac.in')
        AND (admin_nickname IS NULL OR BTRIM(admin_nickname) = '');

      DROP TABLE IF EXISTS signup_otps;

      CREATE TABLE IF NOT EXISTS quizzes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        cover_image TEXT,
        shuffle_options BOOLEAN DEFAULT false,
        shuffle_questions BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS shuffle_options BOOLEAN DEFAULT false;
      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS shuffle_questions BOOLEAN DEFAULT false;
      ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS theme JSONB DEFAULT '{}'::jsonb;

      CREATE TABLE IF NOT EXISTS questions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        quiz_id UUID NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        question_text TEXT NOT NULL,
        type VARCHAR(20) DEFAULT 'quiz_4',
        time_limit INT DEFAULT 20,
        points INT DEFAULT 1000,
        slide_order INT NOT NULL,
        media_url TEXT,
        explanation TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE questions ADD COLUMN IF NOT EXISTS explanation TEXT;

      CREATE TABLE IF NOT EXISTS options (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        option_text TEXT NOT NULL,
        is_correct BOOLEAN DEFAULT false,
        color_index INT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS game_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        quiz_id UUID NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        pin VARCHAR(8) NOT NULL,
        status VARCHAR(20) DEFAULT 'lobby',
        mode VARCHAR(20) DEFAULT 'live',
        current_question_index INT DEFAULT -1,
        paused_state JSONB,
        started_at TIMESTAMPTZ DEFAULT NOW(),
        ended_at TIMESTAMPTZ
      );

      ALTER TABLE game_sessions ADD COLUMN IF NOT EXISTS paused_state JSONB;
      ALTER TABLE game_sessions ADD COLUMN IF NOT EXISTS mode VARCHAR(20) DEFAULT 'live';
      ALTER TABLE game_sessions ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'::jsonb;

      CREATE TABLE IF NOT EXISTS session_players (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES game_sessions(id) ON DELETE CASCADE,
        nickname VARCHAR(100) NOT NULL,
        avatar VARCHAR(20) DEFAULT '🎯',
        score INT DEFAULT 0,
        streak INT DEFAULT 0,
        rank INT DEFAULT 0,
        joined_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE session_players ADD COLUMN IF NOT EXISTS avatar VARCHAR(20) DEFAULT '🎯';
      ALTER TABLE session_players ADD COLUMN IF NOT EXISTS power_ups JSONB DEFAULT '{"fifty_fifty":1,"double_points":1,"streak_shield":1}'::jsonb;
      ALTER TABLE session_players ADD COLUMN IF NOT EXISTS active_powerups JSONB DEFAULT '{}'::jsonb;

      CREATE TABLE IF NOT EXISTS player_answers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES game_sessions(id) ON DELETE CASCADE,
        player_id UUID NOT NULL REFERENCES session_players(id) ON DELETE CASCADE,
        question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
        option_id UUID REFERENCES options(id) ON DELETE SET NULL,
        answer_text TEXT,
        is_correct BOOLEAN DEFAULT false,
        time_taken_ms INT DEFAULT 0,
        points_awarded INT DEFAULT 0,
        answered_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE player_answers ADD COLUMN IF NOT EXISTS answer_text TEXT;
      ALTER TABLE player_answers ADD COLUMN IF NOT EXISTS answer_json JSONB;
      ALTER TABLE player_answers ADD COLUMN IF NOT EXISTS redemption_used BOOLEAN DEFAULT false;

      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
      CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
      CREATE INDEX IF NOT EXISTS idx_quizzes_user_id ON quizzes(user_id);
      CREATE INDEX IF NOT EXISTS idx_questions_quiz_id ON questions(quiz_id);
      CREATE INDEX IF NOT EXISTS idx_options_question_id ON options(question_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON game_sessions(status);
      CREATE INDEX IF NOT EXISTS idx_player_answers_session ON player_answers(session_id);
      CREATE INDEX IF NOT EXISTS idx_player_answers_player ON player_answers(player_id);
    `);

    // Best-effort unique constraint preventing duplicate self-paced race inserts
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_session_player_question
      ON player_answers(session_id, player_id, question_id);
    `).catch((idxErr) => {
      console.warn('[DB] Unique player_answers index skipped:', idxErr.message);
    });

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
const playerJoinBuffer = [];
let playerJoinFlushTimer = null;
let playerJoinFlushPromise = Promise.resolve();

function queueSessionPlayer(player) {
  playerJoinBuffer.push(player);
  if (playerJoinBuffer.length >= 50) {
    flushSessionPlayers();
  } else if (!playerJoinFlushTimer) {
    playerJoinFlushTimer = setTimeout(() => {
      playerJoinFlushTimer = null;
      flushSessionPlayers();
    }, 500);
  }
}

function removeQueuedSessionPlayer(playerId) {
  const idx = playerJoinBuffer.findIndex(p => p.id === playerId);
  if (idx !== -1) {
    playerJoinBuffer.splice(idx, 1);
  }
}

function flushSessionPlayers() {
  if (playerJoinFlushTimer) {
    clearTimeout(playerJoinFlushTimer);
    playerJoinFlushTimer = null;
  }
  if (playerJoinBuffer.length === 0) return playerJoinFlushPromise;

  const batch = playerJoinBuffer.splice(0, 100);
  const valueClauses = [];
  const params = [];
  let paramIdx = 1;

  for (const item of batch) {
    valueClauses.push(`($${paramIdx}::uuid, $${paramIdx + 1}::uuid, $${paramIdx + 2}, $${paramIdx + 3}, 0, 0)`);
    params.push(item.id, item.sessionId, item.nickname, item.avatar || '🎯');
    paramIdx += 4;
  }

  const queryText = `
    INSERT INTO session_players (id, session_id, nickname, avatar, score, streak)
    VALUES ${valueClauses.join(', ')}
    ON CONFLICT (id) DO NOTHING
  `;

  playerJoinFlushPromise = playerJoinFlushPromise
    .then(() => safeQuery(queryText, params))
    .catch((err) => {
      console.error('[DB] Batch session_players insert error:', err.message);
    })
    .then(() => {
      if (playerJoinBuffer.length > 0) {
        return flushSessionPlayers();
      }
    });

  return playerJoinFlushPromise;
}

const answerBuffer = [];
let answerFlushTimer = null;
let answerFlushPromise = Promise.resolve();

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

function flushAnswers() {
  if (answerFlushTimer) {
    clearTimeout(answerFlushTimer);
    answerFlushTimer = null;
  }

  answerFlushPromise = answerFlushPromise
    .then(async () => {
      // Ensure queued players exist in session_players before inserting player_answers (FK safety)
      await flushSessionPlayers().catch(() => {});

      while (answerBuffer.length > 0) {
        const batch = answerBuffer.splice(0, 100);
        const valueClauses = [];
        const params = [];
        let paramIdx = 1;

        for (const item of batch) {
          valueClauses.push(`($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6}, $${paramIdx + 7}, $${paramIdx + 8}::jsonb)`);
          params.push(
            item.sessionId,
            item.playerId,
            item.questionId,
            item.optionId || null,
            item.answerText || null,
            item.isCorrect,
            item.timeTakenMs || 0,
            item.pointsAwarded || 0,
            item.answerJson ? JSON.stringify(item.answerJson) : null
          );
          paramIdx += 9;
        }

        const queryText = `
          INSERT INTO player_answers (session_id, player_id, question_id, option_id, answer_text, is_correct, time_taken_ms, points_awarded, answer_json)
          VALUES ${valueClauses.join(', ')}
        `;

        try {
          await safeQuery(queryText, params);
        } catch (err) {
          console.error('[DB] Batch answer insert error:', err.message);
        }
      }
    })
    .catch((err) => {
      console.error('[DB] Answer flush chain error:', err.message);
    });

  return answerFlushPromise;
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
  queueSessionPlayer,
  removeQueuedSessionPlayer,
  flushSessionPlayers,
  queueAnswer,
  flushAnswers,
  batchUpdateSessionPlayers
};

