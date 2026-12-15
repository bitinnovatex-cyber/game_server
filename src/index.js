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

// Configure Socket.io with CORS and high-throughput optimizations for 1000+ participants on free plan
const io = new Server(server, {
  cors: {
    origin: '*',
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
app.use(cors({ origin: '*' }));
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
io.on('connection', (socket) => {
  // 1. Participant joins a game lobby
  socket.on('join-lobby', async (payload, callback) => {
    try {
      const { sessionId, pin, nickname, playerId } = payload && typeof payload === 'object' ? payload : {};
      const targetId = sessionId || pin;
      const res = await gameManager.addPlayer(targetId, socket, nickname, playerId);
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

      // Host joins main session room and dedicated host-only room (for answer counters & host controls)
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
    // Player remains registered so they can reconnect without duplicate avatars
    console.log(`[Socket] Client disconnected (${socket.id}): ${reason}`);
  });
});

const PORT = process.env.SERVER_PORT || (process.env.PORT && process.env.PORT !== '5432' ? process.env.PORT : 5000);

async function startServer() {
  try {
    await db.initDb();
    // Mark any orphaned active/lobby sessions from prior server runs as finished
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
