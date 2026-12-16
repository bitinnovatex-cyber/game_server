// Version 1.0 - Stable Baseline Release
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('./db');
const gameManager = require('./gameManager');
const authRoutes = require('./routes/auth');
const quizRoutes = require('./routes/quizzes');
const sessionRoutes = require('./routes/sessions');
const emailRoutes = require('./routes/email');
const { verifyAuthToken } = require('./middleware/auth');
const { createRateLimiter } = require('./middleware/rateLimit');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const server = http.createServer(app);

// Allowed frontend origins (CORS)
const allowedOrigins = new Set([
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'https://game-client-eight.vercel.app'
]);
if (process.env.CLIENT_URL) {
  process.env.CLIENT_URL.split(',').forEach((u) => {
    const clean = u.trim().replace(/\/+$/, '');
    if (clean) allowedOrigins.add(clean);
  });
}

function corsOriginCheck(origin, callback) {
  // Allow same-origin / server-to-server / curl without Origin header, or allowed origins
  if (!origin) return callback(null, true);
  const cleanOrigin = origin.replace(/\/+$/, '');
  if (allowedOrigins.has(cleanOrigin)) {
    return callback(null, true);
  }
  return callback(new Error('Origin not allowed by CORS'));
}

// Configure Socket.io with CORS and high-throughput optimizations for 1000+ participants on free plan
const io = new Server(server, {
  cors: {
    origin: corsOriginCheck,
    methods: ['GET', 'POST', 'PUT', 'DELETE']
  },
  serveClient: false,
  httpCompression: false,
  pingTimeout: 60000,
  pingInterval: 25000,
  perMessageDeflate: false, // Drastically reduces CPU overhead when broadcasting to 1000 sockets
  maxHttpBufferSize: 1e6
});

gameManager.setIO(io);

// Middleware & Security Headers
app.use(cors({ origin: corsOriginCheck }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json({ limit: '10mb' }));

// Health check (optional ?db=1 keeps Supabase awake via uptime monitor)
app.get('/api/health', async (req, res) => {
  if (req.query.db === '1') {
    try {
      await db.query('SELECT 1');
    } catch (err) {
      return res.status(503).json({ status: 'degraded', error: err.message });
    }
  }
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// Rate limiters tuned for free-plan stability
const authLimiter = createRateLimiter({ windowMs: 60000, max: 30, message: 'Too many auth attempts. Please wait a minute.' });
const aiLimiter = createRateLimiter({ windowMs: 60000, max: 12, message: 'AI rate limit reached. Please wait a minute.' });
const emailLimiter = createRateLimiter({ windowMs: 60000, max: 20, message: 'Email rate limit reached. Please wait a minute.' });
const pinLimiter = createRateLimiter({ windowMs: 60000, max: 200, message: 'Too many PIN checks. Please try again shortly.' });

// API Routes
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/signup', authLimiter);
app.use('/api/quizzes/generate-ai', aiLimiter);
app.use('/api/sessions/pin', pinLimiter);
app.use('/api/sessions/lookup', pinLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/quizzes', quizRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/email', emailLimiter, emailRoutes);

// Global error handler (prevents malformed JSON or unexpected errors from leaking stack traces)
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }
  console.error('Unhandled HTTP error:', err?.message || err);
  res.status(500).json({ error: 'Internal server error' });
});

// Socket.io Real-time Handlers
function leaveAllSessionRooms(socket) {
  for (const room of socket.rooms) {
    if (room.startsWith('session:')) {
      socket.leave(room);
    }
  }
  socket.isHost = false;
  socket.hostSessionId = null;
  socket.playerId = null;
  socket.sessionId = null;
}

io.on('connection', (socket) => {
  // 0. Cleanly leave active session rooms when switching views in the same browser tab
  socket.on('leave-session', () => {
    leaveAllSessionRooms(socket);
  });

  // 1. Participant joins a game lobby
  socket.on('join-lobby', async (payload, callback) => {
    try {
      const { sessionId, pin, nickname, playerId, reconnectToken } = payload && typeof payload === 'object' ? payload : {};
      const targetId = sessionId || pin;
      leaveAllSessionRooms(socket);
      const res = await gameManager.addPlayer(targetId, socket, nickname, playerId, reconnectToken);
      if (typeof callback === 'function') {
        callback(res);
      }
    } catch (err) {
      console.error('Socket join-lobby error:', err);
      if (typeof callback === 'function') callback({ success: false, error: 'Failed to join' });
    }
  });

  // 2. Host joins room to control game
  socket.on('host-join', async (payload, callback) => {
    try {
      const { sessionId, token } = payload && typeof payload === 'object' ? payload : {};
      const game = gameManager.getGame(sessionId);
      if (!game) {
        if (typeof callback === 'function') callback({ success: false, error: 'Session not active' });
        return;
      }

      // Verify host authentication, active DB approval status, and quiz ownership
      if (!token) {
        if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized: Missing host token' });
        return;
      }

      let decoded;
      try {
        decoded = await verifyAuthToken(token);
      } catch (err) {
        if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized: Invalid or expired token' });
        return;
      }

      if (decoded.role === 'superadmin' || !game.quiz?.user_id || game.quiz.user_id !== decoded.userId) {
        if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized to host this session' });
        return;
      }
      socket.userId = decoded.userId;

      // Leave any prior session rooms before joining this host room
      leaveAllSessionRooms(socket);
      if (game.hostCleanupTimer) {
        clearTimeout(game.hostCleanupTimer);
        game.hostCleanupTimer = null;
      }
      socket.join(`session:${sessionId}`);
      socket.join(`session:${sessionId}:host`);
      socket.isHost = true;
      socket.hostSessionId = sessionId;
      console.log(`[Socket] Host connected for session ${sessionId}`);

      // Send current game state to host
      const playerList = Array.from(game.players.values()).map(p => ({
        id: p.id,
        nickname: p.nickname,
        score: p.score
      }));

      const currentQData = gameManager.buildSanitizedQuestion(game);

      if (typeof callback === 'function') {
        callback({
          success: true,
          game: {
            id: game.id,
            pin: game.pin,
            title: game.quiz.title,
            state: game.state,
            isLocked: !!game.isLocked,
            pausedFromState: game.pausedFromState || null,
            playerCount: playerList.length,
            players: playerList,
            currentQIndex: game.currentQIndex,
            totalQuestions: game.questions.length,
            currentQuestion: currentQData,
            timeLeft: game.timeLeft,
            answeredCount: gameManager.getAnsweredCount(game),
            resultData: game.state === 'result' ? game.lastResultData : null,
            leaderboard: game.state === 'leaderboard' ? (game.lastLeaderboardData || []) : [],
            isLastQuestion: game.currentQIndex >= game.questions.length - 1,
            podiumData: game.state === 'podium' ? game.lastPodiumData : null
          }
        });
      }
    } catch (err) {
      console.error('Socket host-join error:', err);
      if (typeof callback === 'function') callback({ success: false, error: 'Host join failed' });
    }
  });

  // 3. Host starts quiz
  socket.on('host-start-quiz', (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    gameManager.startQuiz(sessionId);
  });

  // 4. Host triggers next question
  socket.on('host-next-question', (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    gameManager.nextQuestion(sessionId);
  });

  // 5. Host skips / ends question early
  socket.on('host-skip-question', (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    gameManager.finishQuestion(sessionId);
  });

  // 6. Host shows leaderboard
  socket.on('host-show-leaderboard', (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    gameManager.showLeaderboard(sessionId);
  });

  // 7. Host shows final podium
  socket.on('host-show-podium', (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    gameManager.showPodium(sessionId);
  });

  // 7.5 Host kicks a player from the game
  socket.on('host-kick-player', async (payload, callback) => {
    const { sessionId, playerId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) {
      if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized host action' });
      return;
    }
    try {
      const res = await gameManager.kickPlayer(sessionId, playerId);
      if (typeof callback === 'function') callback(res);
    } catch (err) {
      console.error('Socket host-kick-player error:', err);
      if (typeof callback === 'function') callback({ success: false, error: 'Failed to kick player' });
    }
  });

  // 7.6 Host toggles optional lobby lock
  socket.on('host-toggle-lock', (payload, callback) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) {
      if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized host action' });
      return;
    }
    const res = gameManager.toggleLock(sessionId);
    if (typeof callback === 'function') callback(res);
  });

  // 7.7 Host pauses quiz (saves progress & scores in DB)
  socket.on('host-pause-quiz', async (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    await gameManager.pauseQuiz(sessionId);
  });

  // 7.8 Host resumes paused quiz
  socket.on('host-resume-quiz', async (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    await gameManager.resumeQuiz(sessionId);
  });

  // 7.9 Host stops quiz early and shows final podium with current scores
  socket.on('host-stop-quiz', async (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    await gameManager.stopQuizEarly(sessionId);
  });

  // 7.10 Host closes podium / exits after completion -> resets mobile participants
  socket.on('host-close-podium', (payload) => {
    const { sessionId } = payload && typeof payload === 'object' ? payload : {};
    if (!socket.isHost || !sessionId || socket.hostSessionId !== sessionId) return;
    gameManager.closePodium(sessionId);
  });

  // 8. Participant submits an answer (strictly bound to this socket's joined player & session)
  socket.on('submit-answer', async (payload, callback) => {
    try {
      const { sessionId, playerId, optionId } = payload && typeof payload === 'object' ? payload : {};
      if (!socket.sessionId || !socket.playerId || sessionId !== socket.sessionId || playerId !== socket.playerId) {
        if (typeof callback === 'function') callback({ success: false, error: 'Unauthorized player submission' });
        return;
      }
      const res = await gameManager.submitAnswer(socket.sessionId, socket.playerId, optionId);
      if (typeof callback === 'function') callback(res);
    } catch (err) {
      console.error('Socket submit-answer error:', err);
      if (typeof callback === 'function') callback({ success: false, error: 'Submission failed' });
    }
  });

  // Disconnect handler - keep players in memory so mobile reconnects don't lose state
  socket.on('disconnect', (reason) => {
    if (socket.isHost && socket.hostSessionId) {
      const game = gameManager.getGame(socket.hostSessionId);
      if (game && game.state === 'podium') {
        const sid = socket.hostSessionId;
        if (game.hostCleanupTimer) clearTimeout(game.hostCleanupTimer);
        game.hostCleanupTimer = setTimeout(() => {
          const current = gameManager.getGame(sid);
          if (current && current.state === 'podium') {
            gameManager.closePodium(sid);
          }
        }, 5000);
        if (game.hostCleanupTimer.unref) game.hostCleanupTimer.unref();
      }
    }
    console.log(`[Socket] Client disconnected (${socket.id}): ${reason}`);
  });
});

const PORT = process.env.SERVER_PORT || (process.env.PORT && process.env.PORT !== '5432' ? process.env.PORT : 5000);

async function startServer() {
  try {
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'kahoot_ultra_secure_jwt_token_key_2026_xyz987') {
      console.warn('[Security] WARNING: Set a unique JWT_SECRET in environment variables for production!');
    }
    if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD === 'admin123') {
      console.warn('[Security] WARNING: Default ADMIN_PASSWORD is active. Change ADMIN_PASSWORD in environment variables!');
    }

    await db.initDb();
    // Mark orphaned active/lobby sessions from prior server runs as finished (keep 'paused' sessions intact so hosts can resume!)
    await db.query(
      `UPDATE game_sessions SET status = 'finished', ended_at = COALESCE(ended_at, NOW()) WHERE status IN ('lobby', 'active')`
    );
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`===============================================`);
      console.log(`🚀 PS SkillSift Live Server running on port ${PORT}`);
      console.log(`🌐 Public / Network address: http://0.0.0.0:${PORT}`);
      console.log(`📡 WebSocket ready for 500+ participants`);
      console.log(`🔐 Admin JWT Auth configured`);
      console.log(`===============================================`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

async function shutdown() {
  await db.flushSessionPlayers().catch(() => {});
  await db.flushAnswers().catch(() => {});
  await db.pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

startServer();
