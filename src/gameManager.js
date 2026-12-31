const crypto = require('crypto');
const db = require('./db');
const { gradeAnswer, applyWager, scrambleOrderingOptions, normalizeText } = require('./utils/grading');

class GameManager {
  constructor() {
    // In-memory games indexed by sessionId:
    // sessionId -> { id, pin, quiz, questions, currentQIndex, state, players: Map(), timer, qStartTime }
    this.games = new Map();
    this.io = null;
  }

  setIO(io) {
    this.io = io;
  }

  createGame(sessionId, data) {
    // Stop any existing timer
    if (this.games.has(sessionId)) {
      const existing = this.games.get(sessionId);
      this.clearGameTimer(sessionId);
      if (existing.cleanupTimer) clearTimeout(existing.cleanupTimer);
    }

    const shuffleOptions = !!(data.quiz && data.quiz.shuffle_options);
    const shuffleQuestions = !!(data.quiz && data.quiz.shuffle_questions) && (data.state || 'lobby') === 'lobby';
    let preparedQuestions = (data.questions || []).map((q) => {
      const opts = [...(q.options || [])];
      if (shuffleOptions && opts.length > 1 && q.type !== 'type_answer' && q.type !== 'ordering') {
        for (let i = opts.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [opts[i], opts[j]] = [opts[j], opts[i]];
        }
        return {
          ...q,
          options: opts.map((o, idx) => ({ ...o, color_index: idx }))
        };
      }
      return q;
    });

    if (shuffleQuestions && preparedQuestions.length > 1) {
      for (let i = preparedQuestions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [preparedQuestions[i], preparedQuestions[j]] = [preparedQuestions[j], preparedQuestions[i]];
      }
    }

    const game = {
      id: sessionId,
      pin: data.pin,
      mode: data.mode === 'self_paced' ? 'self_paced' : 'live',
      quiz: data.quiz,
      questions: preparedQuestions,
      currentQIndex: Number.isInteger(data.currentQIndex) ? data.currentQIndex : -1,
      state: data.state || 'lobby', // 'lobby' | 'intro' | 'question' | 'result' | 'leaderboard' | 'paused' | 'podium'
      isLocked: !!data.isLocked,
      pausedFromState: data.pausedFromState || null,
      pausedTimeLeft: data.pausedTimeLeft || 0,
      players: new Map(), // playerId -> { id, socketId, nickname, avatar, score, streak, rank, currentAnswer }
      timer: null,
      introTimer: null,
      lobbyUpdateTimer: null,
      answerCountTimer: null,
      cleanupTimer: null,
      hostCleanupTimer: null,
      timeLeft: data.pausedTimeLeft || 0,
      qStartTime: null,
      answerStats: [0, 0, 0, 0], // counts per color_index
      lastResultData: null,
      lastLeaderboardData: null,
      lastPodiumData: null
    };

    if (Array.isArray(data.players)) {
      data.players.forEach((p) => {
        game.players.set(p.id, {
          id: p.id,
          socketId: null,
          reconnectToken: null,
          nickname: p.nickname,
          avatar: p.avatar || '🎯',
          score: p.score || 0,
          streak: p.streak || 0,
          rank: p.rank || 0,
          ready: false,
          powerUps: { fifty_fifty: 1, double_points: 1, streak_shield: 1 },
          activePowerUps: {},
          eliminatedOptionIds: [],
          lastReactionAt: 0,
          currentAnswer: null
        });
      });
    }

    this.games.set(sessionId, game);
    console.log(`[GameManager] Game created for session ${sessionId} (PIN: ${game.pin}) with ${game.questions.length} questions`);
    return game;
  }

  toggleLock(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return { success: false, error: 'Game not found' };
    game.isLocked = !game.isLocked;
    this.io.to(`session:${sessionId}:host`).emit('lobby-lock-update', { sessionId, isLocked: game.isLocked });
    return { success: true, isLocked: game.isLocked };
  }

  getGame(sessionId) {
    return this.games.get(sessionId);
  }

  getGameByPin(pin) {
    if (!pin) return null;
    const cleanPin = String(pin).trim();
    for (const game of this.games.values()) {
      if (game.pin === cleanPin && game.state !== 'podium' && game.state !== 'finished') {
        return game;
      }
    }
    return null;
  }

  getActiveGame() {
    for (const game of this.games.values()) {
      if (game.state !== 'podium' && game.state !== 'finished') {
        return game;
      }
    }
    return null;
  }

  clearGameTimer(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return;
    if (game.timer) {
      clearInterval(game.timer);
      game.timer = null;
    }
    if (game.introTimer) {
      clearInterval(game.introTimer);
      game.introTimer = null;
    }
    if (game.answerCountTimer) {
      clearTimeout(game.answerCountTimer);
      game.answerCountTimer = null;
    }
  }

  buildSanitizedOptions(currentQ) {
    if (!currentQ || currentQ.type === 'type_answer') return [];
    if (currentQ.type === 'ordering') {
      return scrambleOrderingOptions(currentQ.options || []);
    }
    return (currentQ.options || []).map((o, idx) => ({
      id: o.id,
      option_text: o.option_text,
      color_index: o.color_index !== undefined ? o.color_index : idx
    }));
  }

  buildSanitizedQuestion(game) {
    if (game.currentQIndex < 0 || !game.questions[game.currentQIndex]) return null;
    const currentQ = game.questions[game.currentQIndex];
    return {
      questionIndex: game.currentQIndex,
      totalQuestions: game.questions.length,
      questionText: currentQ.question_text,
      timeLimit: game.state === 'question' ? game.timeLeft : (currentQ.time_limit || 20),
      qStartTime: game.qStartTime,
      type: currentQ.type,
      mediaUrl: currentQ.media_url,
      options: this.buildSanitizedOptions(currentQ)
    };
  }

  buildPlayerJoinState(game, player) {
    let currentQData = null;
    if ((game.state === 'question' || game.state === 'intro') && game.currentQIndex >= 0) {
      currentQData = this.buildSanitizedQuestion(game);
    }

    let playerResult = null;
    if (game.state === 'result' && game.lastResultData) {
      const ans = player.currentAnswer;
      playerResult = {
        isCorrect: ans ? ans.isCorrect : false,
        isPoll: !!game.lastResultData.isPoll,
        pointsAwarded: ans ? ans.pointsAwarded : 0,
        totalScore: player.score,
        streak: player.streak,
        rank: player.rank,
        explanation: game.lastResultData.explanation || '',
        correctOptionIds: game.lastResultData.correctOptionIds,
        correctOptions: game.lastResultData.correctOptions
      };
    }

    return {
      success: true,
      player: {
        id: player.id,
        nickname: player.nickname,
        avatar: player.avatar || '🎯',
        sessionId: game.id,
        pin: game.pin,
        reconnectToken: player.reconnectToken,
        ready: !!player.ready
      },
      quizTitle: game.quiz?.title || 'Live Quiz',
      quizTheme: game.quiz?.theme || {},
      mode: game.mode || 'live',
      playerCount: game.players.size,
      readyCount: Array.from(game.players.values()).filter(p => p.ready).length,
      powerUps: player.powerUps || { fifty_fifty: 1, double_points: 1, streak_shield: 1 },
      activePowerUps: player.activePowerUps || {},
      eliminatedOptionIds: player.eliminatedOptionIds || [],
      isLocked: !!game.isLocked,
      pausedFromState: game.pausedFromState || null,
      gameState: game.state,
      currentQIndex: game.currentQIndex,
      currentQuestion: currentQData,
      timeLeft: game.timeLeft,
      answered: player.currentAnswer !== null,
      resultData: playerResult,
      leaderboardData: game.state === 'leaderboard' ? game.lastLeaderboardData : null,
      isLastQuestion: game.currentQIndex >= game.questions.length - 1,
      myRank: {
        id: player.id,
        nickname: player.nickname,
        avatar: player.avatar || '🎯',
        score: player.score,
        streak: player.streak,
        rank: player.rank
      },
      podiumData: game.state === 'podium' ? game.lastPodiumData : null
    };
  }

  async addPlayer(sessionId, socket, nickname, existingPlayerId = null, reconnectToken = null, avatar = '🎯') {
    let game = this.games.get(sessionId);
    if (!game) {
      // Try finding by PIN or check active
      for (const g of this.games.values()) {
        if (g.pin === sessionId || g.id === sessionId) {
          game = g;
          break;
        }
      }
    }

    if (!game) {
      return { success: false, error: 'Quiz session not found or inactive' };
    }

    const cleanName = (typeof nickname === 'string' ? nickname : 'Player').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 30) || 'Player';
    const cleanAvatar = (typeof avatar === 'string' && avatar.trim()) ? avatar.trim().slice(0, 12) : '🎯';

    // 1. Re-attach existing player ONLY if their cryptographic reconnectToken matches
    // (or if this player was restored from a paused DB session with no active token/socket yet).
    let player = null;
    if (existingPlayerId && typeof existingPlayerId === 'string' && game.players.has(existingPlayerId)) {
      const candidate = game.players.get(existingPlayerId);
      if (candidate.reconnectToken === null || (typeof reconnectToken === 'string' && candidate.reconnectToken === reconnectToken)) {
        player = candidate;
        if (!player.reconnectToken) {
          player.reconnectToken = crypto.randomBytes(16).toString('hex');
        }
      }
    }

    if (!player) {
      for (const p of game.players.values()) {
        if (p.nickname.toLowerCase() === cleanName.toLowerCase()) {
          if (p.socketId === null && p.reconnectToken === null) {
            player = p;
            player.reconnectToken = crypto.randomBytes(16).toString('hex');
            break;
          }
          return { success: false, error: 'That nickname is already taken in this session. Please choose another.' };
        }
      }
      if (!player && game.isLocked) {
        return { success: false, error: 'This quiz lobby has been locked by the host.' };
      }
      if (!player && game.players.size >= 1000) {
        return { success: false, error: 'This quiz lobby is currently full (1000 players max).' };
      }
    }

    if (player) {
      // Re-attach existing player socket without duplicating them!
      console.log(`[GameManager] Re-attaching existing player: "${player.nickname}" (${player.id})`);
      player.socketId = socket.id;
      socket.playerId = player.id;
      socket.sessionId = game.id;
      socket.join(`session:${game.id}`);
      socket.join(`session:${game.id}:participants`);

      return this.buildPlayerJoinState(game, player);
    }

    // 2. New player: Assign UUID + cryptographic reconnectToken immediately in memory
    const playerId = crypto.randomUUID();
    const newReconnectToken = crypto.randomBytes(16).toString('hex');
    player = {
      id: playerId,
      socketId: socket.id,
      reconnectToken: newReconnectToken,
      nickname: cleanName,
      avatar: cleanAvatar,
      score: 0,
      streak: 0,
      rank: game.players.size + 1,
      ready: false,
      powerUps: { fifty_fifty: 1, double_points: 1, streak_shield: 1 },
      activePowerUps: {},
      eliminatedOptionIds: [],
      lastReactionAt: 0,
      currentAnswer: null
    };

    game.players.set(playerId, player);
    socket.playerId = playerId;
    socket.sessionId = game.id;
    socket.join(`session:${game.id}`);
    socket.join(`session:${game.id}:participants`);

    db.queueSessionPlayer({
      id: playerId,
      sessionId: game.id,
      nickname: cleanName,
      avatar: cleanAvatar
    });

    console.log(`[GameManager] New Player joined: "${cleanName}" (${playerId}) in session ${game.id}. Total: ${game.players.size}`);

    // Debounced broadcast to avoid socket storms when 1000 students join simultaneously
    this.scheduleLobbyUpdate(game.id);

    return this.buildPlayerJoinState(game, player);
  }

  scheduleLobbyUpdate(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return;

    if (!game.lobbyUpdateTimer) {
      game.lobbyUpdateTimer = setTimeout(() => {
        game.lobbyUpdateTimer = null;
        this.broadcastLobbyUpdate(sessionId);
      }, 350);
    }
  }

  broadcastLobbyUpdate(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return;

    const totalCount = game.players.size;

    // Send full players list ONLY to the host
    const playerList = Array.from(game.players.values()).map(p => ({
      id: p.id,
      nickname: p.nickname,
      avatar: p.avatar || '🎯',
      score: p.score,
      ready: !!p.ready
    }));
    const readyCount = playerList.filter(p => p.ready).length;

    // Host receives the full roster
    this.io.to(`session:${sessionId}:host`).emit('lobby-update', {
      sessionId,
      playerCount: totalCount,
      readyCount,
      players: playerList,
      state: game.state,
      quizTitle: game.quiz.title,
      pin: game.pin
    });

    // Participants ONLY receive count to save massive bandwidth for 1000 users
    this.io.to(`session:${sessionId}:participants`).emit('lobby-update', {
      sessionId,
      playerCount: totalCount,
      readyCount,
      state: game.state,
      quizTitle: game.quiz.title,
      pin: game.pin
    });
  }

  toggleReady(sessionId, playerId) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'lobby') {
      return { success: false, error: 'Lobby is not active' };
    }
    const player = game.players.get(playerId);
    if (!player) {
      return { success: false, error: 'Player not found' };
    }
    player.ready = !player.ready;
    this.broadcastLobbyUpdate(sessionId);
    return {
      success: true,
      ready: player.ready,
      readyCount: Array.from(game.players.values()).filter(p => p.ready).length,
      playerCount: game.players.size
    };
  }

  triggerReaction(sessionId, playerId, emoji) {
    const game = this.games.get(sessionId);
    if (!game) return { success: false, error: 'Session not found' };
    const player = game.players.get(playerId);
    if (!player) return { success: false, error: 'Player not found' };

    const ALLOWED = ['🔥', '🤯', '👏', '😂', '⚡', '🎉', '❤️'];
    if (!ALLOWED.includes(emoji)) {
      return { success: false, error: 'Unsupported reaction' };
    }

    const now = Date.now();
    if (now - (player.lastReactionAt || 0) < 350) {
      return { success: false, error: 'Slow down slightly' };
    }
    player.lastReactionAt = now;

    this.io.to(`session:${sessionId}`).emit('live-reaction', {
      id: crypto.randomUUID(),
      sessionId,
      playerId: player.id,
      nickname: player.nickname,
      avatar: player.avatar || '🎯',
      emoji
    });
    return { success: true };
  }

  usePowerUp(sessionId, playerId, type) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'question') {
      return { success: false, error: 'Power-ups can only be activated during a question' };
    }
    const player = game.players.get(playerId);
    if (!player) return { success: false, error: 'Player not found' };
    if (player.currentAnswer !== null) {
      return { success: false, error: 'You already submitted an answer' };
    }

    const VALID = ['fifty_fifty', 'double_points', 'streak_shield'];
    if (!VALID.includes(type)) {
      return { success: false, error: 'Unknown power-up' };
    }

    if (!player.powerUps) player.powerUps = { fifty_fifty: 1, double_points: 1, streak_shield: 1 };
    if (!player.activePowerUps) player.activePowerUps = {};

    if ((player.powerUps[type] || 0) <= 0) {
      return { success: false, error: 'No charges left for this power-up' };
    }
    if (player.activePowerUps[type]) {
      return { success: false, error: 'Already active on this question' };
    }

    const currentQ = game.questions[game.currentQIndex];
    let eliminatedOptionIds = [];

    if (type === 'fifty_fifty') {
      if (!currentQ || currentQ.type === 'type_answer' || currentQ.type === 'poll' || currentQ.type === 'ordering' || (currentQ.options || []).length < 3) {
        return { success: false, error: '50/50 requires a multiple-choice question with at least 3 options' };
      }
      const wrongOpts = (currentQ.options || []).filter(o => !o.is_correct);
      if (wrongOpts.length === 0) {
        return { success: false, error: 'No incorrect options to eliminate' };
      }
      const shuffled = [...wrongOpts].sort(() => Math.random() - 0.5);
      eliminatedOptionIds = shuffled.slice(0, Math.min(2, wrongOpts.length)).map(o => o.id);
      player.eliminatedOptionIds = eliminatedOptionIds;
    }

    player.powerUps[type] -= 1;
    player.activePowerUps[type] = true;

    this.io.to(`session:${sessionId}:host`).emit('powerup-used', {
      id: crypto.randomUUID(),
      sessionId,
      playerId: player.id,
      nickname: player.nickname,
      avatar: player.avatar || '🎯',
      type,
      ts: Date.now()
    });

    return {
      success: true,
      type,
      powerUps: { ...player.powerUps },
      activePowerUps: { ...player.activePowerUps },
      eliminatedOptionIds
    };
  }

  async startQuiz(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'lobby' || game.questions.length === 0) return;

    console.log(`[GameManager] Starting quiz for session ${sessionId}`);
    await db.query(`UPDATE game_sessions SET status = 'active' WHERE id = $1`, [sessionId]);

    this.nextQuestion(sessionId);
  }

  nextQuestion(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state === 'podium' || game.state === 'finished' || game.state === 'intro') return;

    this.clearGameTimer(sessionId);
    game.currentQIndex += 1;

    if (game.currentQIndex >= game.questions.length) {
      // Quiz finished -> Show podium
      this.showPodium(sessionId);
      return;
    }

    const currentQ = game.questions[game.currentQIndex];
    game.state = 'intro';
    game.answerStats = [0, 0, 0, 0];

    // Reset player answers & per-question active power-ups for this question
    game.players.forEach(p => {
      p.currentAnswer = null;
      p.activePowerUps = {};
      p.eliminatedOptionIds = [];
    });

    // 1. Intro stage (3 seconds countdown: "Question X of Y")
    this.io.to(`session:${sessionId}`).emit('question-intro', {
      sessionId,
      questionIndex: game.currentQIndex,
      totalQuestions: game.questions.length,
      questionText: currentQ.question_text,
      timeLimit: currentQ.time_limit,
      type: currentQ.type
    });

    let introSeconds = 3;
    game.introTimer = setInterval(() => {
      introSeconds -= 1;
      this.io.to(`session:${sessionId}`).emit('intro-tick', { timeLeft: introSeconds });
      if (introSeconds <= 0) {
        clearInterval(game.introTimer);
        game.introTimer = null;
        this.launchQuestion(sessionId);
      }
    }, 1000);
  }

  launchQuestion(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'intro') return;

    const currentQ = game.questions[game.currentQIndex];
    game.state = 'question';
    game.timeLeft = currentQ.time_limit || 20;
    game.qStartTime = Date.now();

    // Security: sanitize options for players (DO NOT send is_correct or type_answer text to players!)
    const sanitizedOptions = this.buildSanitizedOptions(currentQ);

    // Broadcast question to everyone
    this.io.to(`session:${sessionId}`).emit('question-start', {
      sessionId,
      questionIndex: game.currentQIndex,
      totalQuestions: game.questions.length,
      questionText: currentQ.question_text,
      timeLimit: game.timeLeft,
      qStartTime: game.qStartTime,
      type: currentQ.type,
      mediaUrl: currentQ.media_url,
      options: sanitizedOptions
    });

    // Start timer interval
    game.timer = setInterval(() => {
      game.timeLeft -= 1;

      this.io.to(`session:${sessionId}`).emit('timer-tick', {
        sessionId,
        timeLeft: game.timeLeft,
        answeredCount: this.getAnsweredCount(game)
      });

      if (game.timeLeft <= 0) {
        this.clearGameTimer(sessionId);
        this.finishQuestion(sessionId);
      }
    }, 1000);
  }

  getAnsweredCount(game) {
    let count = 0;
    game.players.forEach(p => {
      if (p.currentAnswer !== null) count++;
    });
    return count;
  }

  notifyHostAnswerCount(sessionId, game) {
    if (!game || game.answerCountTimer) return;
    game.answerCountTimer = setTimeout(() => {
      game.answerCountTimer = null;
      const answeredCount = this.getAnsweredCount(game);
      const totalPlayers = game.players.size;
      this.io.to(`session:${sessionId}:host`).emit('answer-count-update', {
        sessionId,
        answeredCount,
        totalPlayers
      });
    }, 150);
  }

  async submitAnswer(sessionId, playerId, optionIdOrPayload) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'question') {
      return { success: false, error: 'Question not accepting answers' };
    }

    const player = game.players.get(playerId);
    if (!player) {
      return { success: false, error: 'Player not recognized' };
    }

    if (player.currentAnswer !== null) {
      return { success: false, error: 'Already answered' };
    }

    const currentQ = game.questions[game.currentQIndex];
    const timeTakenMs = Math.max(0, Date.now() - game.qStartTime);

    const payload = typeof optionIdOrPayload === 'object' && optionIdOrPayload !== null
      ? optionIdOrPayload
      : { optionId: optionIdOrPayload };

    const graded = gradeAnswer(currentQ, payload);
    if (graded.error) {
      return { success: false, error: graded.error };
    }

    const { isCorrect, closeMatch, creditFactor, optionId, answerText, answerJson, chosenOption, selectedOptionIds } = graded;
    const isPoll = currentQ.type === 'poll';
    let bonusPowerUp = null;
    const doubleUsed = !!(player.activePowerUps && player.activePowerUps.double_points);
    let shieldUsed = false;
    let pointsAwarded = 0;
    let wagerTier = 'normal';
    let wagerPenalty = 0;

    if (!isPoll) {
      if (isCorrect) {
        player.streak = (player.streak || 0) + 1;
      } else if (creditFactor > 0) {
        // Partial credit preserves streak without incrementing it
        player.streak = player.streak || 0;
      } else if (player.activePowerUps && player.activePowerUps.streak_shield && (player.streak || 0) > 0) {
        shieldUsed = true;
      } else {
        player.streak = 0;
      }

      const basePoints = Number.isFinite(Number(currentQ.points)) ? Number(currentQ.points) : 1000;
      let rawPoints = 0;
      if (basePoints > 0 && creditFactor > 0) {
        const timeLimitMs = (currentQ.time_limit || 20) * 1000;
        const speedFactor = Math.max(0.5, 1 - (timeTakenMs / (timeLimitMs * 2)));
        rawPoints = Math.round(basePoints * speedFactor * creditFactor);
        if (isCorrect && player.streak > 1) {
          rawPoints += Math.min(player.streak * 50, 500);
        }
        if (doubleUsed) {
          rawPoints *= 2;
        }
      }

      const wagerResult = applyWager(rawPoints, creditFactor > 0, isPoll, payload.wagerTier, player.score || 0);
      pointsAwarded = wagerResult.pointsDelta;
      wagerTier = wagerResult.wagerTier;
      wagerPenalty = wagerResult.wagerPenalty;
      player.score = Math.max(0, (player.score || 0) + pointsAwarded);

      if (isCorrect && player.streak > 0 && player.streak % 3 === 0) {
        if (!player.powerUps) player.powerUps = { fifty_fifty: 1, double_points: 1, streak_shield: 1 };
        const pool = ['fifty_fifty', 'double_points', 'streak_shield'];
        bonusPowerUp = pool[Math.floor(Math.random() * pool.length)];
        player.powerUps[bonusPowerUp] = (player.powerUps[bonusPowerUp] || 0) + 1;
      }
    }

    if (currentQ.type === 'multi_select' && Array.isArray(selectedOptionIds)) {
      selectedOptionIds.forEach((sid) => {
        const opt = (currentQ.options || []).find((o) => o.id === sid);
        if (opt && opt.color_index >= 0 && opt.color_index < 4) {
          game.answerStats[opt.color_index] = (game.answerStats[opt.color_index] || 0) + 1;
        }
      });
    } else if (chosenOption && chosenOption.color_index !== undefined) {
      const idx = chosenOption.color_index;
      if (idx >= 0 && idx < 4) {
        game.answerStats[idx] = (game.answerStats[idx] || 0) + 1;
      }
    }

    player.currentAnswer = {
      optionId,
      answerText,
      answerJson,
      isCorrect,
      closeMatch: !!closeMatch,
      creditFactor,
      timeTakenMs,
      pointsAwarded,
      wagerTier,
      wagerPenalty,
      doubleUsed,
      shieldUsed,
      bonusPowerUp
    };

    // High-performance batch queue for answer DB persistence (avoids connection pool exhaustion)
    db.queueAnswer({
      sessionId,
      playerId,
      questionId: currentQ.id,
      optionId,
      answerText,
      answerJson,
      isCorrect,
      timeTakenMs,
      pointsAwarded
    });

    const answeredCount = this.getAnsweredCount(game);
    const totalPlayers = game.players.size;

    // Send answer update ONLY to host with 150ms debounce
    this.notifyHostAnswerCount(sessionId, game);

    // Check if ALL players have answered -> auto finish
    if (answeredCount >= totalPlayers && totalPlayers > 0) {
      this.clearGameTimer(sessionId);
      this.finishQuestion(sessionId);
    }

    return {
      success: true,
      answered: true
    };
  }

  async finishQuestion(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'question') return;

    this.clearGameTimer(sessionId);
    game.state = 'result';

    const currentQ = game.questions[game.currentQIndex];
    const isPoll = currentQ.type === 'poll';
    const correctOptions = isPoll
      ? []
      : currentQ.type === 'ordering'
        ? [...(currentQ.options || [])].sort((a, b) => (a.color_index ?? 0) - (b.color_index ?? 0))
        : (currentQ.options || []).filter(o => o.is_correct || currentQ.type === 'type_answer');
    const correctOptionIds = correctOptions.map(o => o.id);

    // Flush any pending player joins & answer batches to DB
    await db.flushSessionPlayers().catch(() => {});
    db.flushAnswers().catch(() => {});

    // Compute updated ranks & rankDelta, response speed buckets, text cloud, and streak callouts
    const sortedPlayers = Array.from(game.players.values()).sort((a, b) => b.score - a.score);
    let answeredCount = 0;
    let correctCount = 0;
    let fastestCorrect = null;
    const responseSpeedBuckets = { fast: 0, steady: 0, late: 0 };
    const cloudMap = new Map();
    const streakCallouts = [];

    sortedPlayers.forEach((p, idx) => {
      const prevRank = p.rank || (idx + 1);
      p.prevRank = prevRank;
      p.rank = idx + 1;
      p.rankDelta = prevRank - p.rank;

      if (p.currentAnswer === null && !isPoll) {
        if (!(p.activePowerUps && p.activePowerUps.streak_shield)) {
          p.streak = 0;
        }
      } else if (p.currentAnswer !== null) {
        answeredCount += 1;
        const ms = p.currentAnswer.timeTakenMs || 0;
        if (ms < 3000) responseSpeedBuckets.fast += 1;
        else if (ms <= 8000) responseSpeedBuckets.steady += 1;
        else responseSpeedBuckets.late += 1;

        if (currentQ.type === 'type_answer' && p.currentAnswer.answerText) {
          const key = normalizeText(p.currentAnswer.answerText);
          const existing = cloudMap.get(key) || { text: p.currentAnswer.answerText, count: 0, isCorrect: false };
          existing.count += 1;
          existing.isCorrect = existing.isCorrect || !!p.currentAnswer.isCorrect;
          cloudMap.set(key, existing);
        }

        if (p.currentAnswer.isCorrect && !isPoll) {
          correctCount += 1;
          if (!fastestCorrect || ms < fastestCorrect.timeTakenMs) {
            fastestCorrect = {
              id: p.id,
              nickname: p.nickname,
              avatar: p.avatar || '🎯',
              timeTakenMs: ms
            };
          }
        }
      }

      if ((p.streak || 0) >= 3 || p.rankDelta >= 2) {
        streakCallouts.push({
          id: p.id,
          nickname: p.nickname,
          avatar: p.avatar || '🎯',
          streak: p.streak || 0,
          rankDelta: p.rankDelta
        });
      }
    });

    const textCloud = Array.from(cloudMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 24);
    const accuracyPct = answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0;

    // Batch update scores in DB in one efficient query
    db.batchUpdateSessionPlayers(sortedPlayers).catch(e => {
      console.error('Batch update players error:', e.message);
    });

    const resultPayload = {
      sessionId,
      questionIndex: game.currentQIndex,
      type: currentQ.type,
      isPoll,
      explanation: currentQ.explanation || '',
      fastestCorrect,
      correctCount,
      answeredCount,
      accuracyPct,
      responseSpeedBuckets,
      textCloud,
      streakCallouts: streakCallouts.slice(0, 5),
      correctOptionIds,
      correctOptions: correctOptions.map(o => ({
        id: o.id,
        option_text: o.option_text,
        color_index: o.color_index
      })),
      answerStats: game.answerStats,
      questionText: currentQ.question_text,
      options: (currentQ.options || []).map((o, idx) => ({
        id: o.id,
        option_text: o.option_text,
        color_index: o.color_index !== undefined ? o.color_index : idx,
        is_correct: isPoll ? false : !!o.is_correct
      }))
    };
    game.lastResultData = resultPayload;

    // Broadcast result overview to Host and participants
    this.io.to(`session:${sessionId}`).emit('question-result', resultPayload);

    // Stream individualized results to players in chunks so Node's event loop stays responsive
    const playerArray = sortedPlayers;
    const chunkSize = 100;
    let pIdx = 0;
    const sendResultChunks = () => {
      const end = Math.min(pIdx + chunkSize, playerArray.length);
      for (; pIdx < end; pIdx++) {
        const p = playerArray[pIdx];
        const sock = this.io.sockets.sockets.get(p.socketId);
        if (sock) {
          const ans = p.currentAnswer;
          sock.emit('player-question-result', {
            isCorrect: ans ? ans.isCorrect : false,
            closeMatch: ans ? !!ans.closeMatch : false,
            creditFactor: ans ? (ans.creditFactor ?? (ans.isCorrect ? 1 : 0)) : 0,
            isPoll,
            pointsAwarded: ans ? ans.pointsAwarded : 0,
            wagerTier: ans ? (ans.wagerTier || 'normal') : 'normal',
            wagerPenalty: ans ? (ans.wagerPenalty || 0) : 0,
            doubleUsed: ans ? !!ans.doubleUsed : false,
            shieldUsed: ans ? !!ans.shieldUsed : false,
            bonusPowerUp: ans ? ans.bonusPowerUp : null,
            powerUps: p.powerUps || { fifty_fifty: 1, double_points: 1, streak_shield: 1 },
            totalScore: p.score,
            streak: p.streak,
            rank: p.rank,
            rankDelta: p.rankDelta || 0,
            explanation: currentQ.explanation || '',
            correctOptionIds,
            correctOptions: correctOptions.map(o => ({ id: o.id, option_text: o.option_text }))
          });
        }
      }
      if (pIdx < playerArray.length) {
        setImmediate(sendResultChunks);
      }
    };
    sendResultChunks();
  }

  showLeaderboard(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || !['result', 'leaderboard', 'paused'].includes(game.state)) return;

    game.state = 'leaderboard';

    const sortedAll = Array.from(game.players.values()).sort((a, b) => b.score - a.score);
    sortedAll.forEach((p, idx) => {
      p.rank = idx + 1;
    });

    const top5 = sortedAll.slice(0, 5).map(p => ({
      id: p.id,
      nickname: p.nickname,
      avatar: p.avatar || '🎯',
      score: p.score,
      streak: p.streak,
      rank: p.rank,
      rankDelta: p.rankDelta || 0
    }));

    const isLastQuestion = game.currentQIndex >= game.questions.length - 1;
    game.lastLeaderboardData = top5;

    // Host receives top 5 leaderboard
    this.io.to(`session:${sessionId}:host`).emit('show-leaderboard', {
      sessionId,
      leaderboard: top5,
      isLastQuestion
    });

    // Participants receive top 5 PLUS their own exact rank & score, streamed in chunks for 1000+ users
    let pIdx = 0;
    const chunkSize = 100;
    const sendLeaderboardChunks = () => {
      const end = Math.min(pIdx + chunkSize, sortedAll.length);
      for (; pIdx < end; pIdx++) {
        const p = sortedAll[pIdx];
        const sock = this.io.sockets.sockets.get(p.socketId);
        if (sock) {
          sock.emit('show-leaderboard', {
            leaderboard: top5,
            myRank: {
              id: p.id,
              nickname: p.nickname,
              avatar: p.avatar || '🎯',
              score: p.score,
              streak: p.streak,
              rank: p.rank
            },
            isLastQuestion
          });
        }
      }
      if (pIdx < sortedAll.length) {
        setImmediate(sendLeaderboardChunks);
      }
    };
    sendLeaderboardChunks();
  }

  async pauseQuiz(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state === 'podium' || game.state === 'finished' || game.state === 'paused') return;

    this.clearGameTimer(sessionId);
    game.pausedFromState = game.state;
    game.pausedTimeLeft = game.state === 'question' ? Math.max(1, game.timeLeft || 1) : 0;
    game.state = 'paused';

    // Persist all joined players, buffered answers, and scores immediately
    await db.flushSessionPlayers().catch(() => {});
    await db.flushAnswers().catch(() => {});
    const sorted = Array.from(game.players.values()).sort((a, b) => b.score - a.score);
    sorted.forEach((p, idx) => { p.rank = idx + 1; });
    await db.batchUpdateSessionPlayers(sorted).catch(() => {});

    const pausedSnapshot = {
      pausedFromState: game.pausedFromState,
      pausedTimeLeft: game.pausedTimeLeft,
      currentQIndex: game.currentQIndex,
      isLocked: !!game.isLocked
    };

    try {
      await db.query(
        `UPDATE game_sessions SET status = 'paused', current_question_index = $1, paused_state = $2 WHERE id = $3`,
        [game.currentQIndex, JSON.stringify(pausedSnapshot), sessionId]
      );
    } catch (err) {
      console.error('Error saving paused session state:', err.message);
    }

    this.io.to(`session:${sessionId}`).emit('game-paused', {
      sessionId,
      pausedFromState: game.pausedFromState,
      currentQIndex: game.currentQIndex,
      totalQuestions: game.questions.length,
      timeLeft: game.pausedTimeLeft
    });
  }

  async resumeQuiz(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state !== 'paused') return;

    await db.query(`UPDATE game_sessions SET status = 'active', paused_state = NULL WHERE id = $1`, [sessionId]).catch(() => {});

    const prevState = game.pausedFromState;
    game.pausedFromState = null;

    if (prevState === 'question' && game.currentQIndex >= 0 && game.questions[game.currentQIndex]) {
      const currentQ = game.questions[game.currentQIndex];
      const remaining = Math.max(1, game.pausedTimeLeft || currentQ.time_limit || 20);
      game.state = 'question';
      game.timeLeft = remaining;
      game.qStartTime = Date.now() - Math.max(0, ((currentQ.time_limit || 20) - remaining) * 1000);

      const sanitizedOptions = this.buildSanitizedOptions(currentQ);

      const answeredPlayerIds = Array.from(game.players.values())
        .filter(p => p.currentAnswer !== null)
        .map(p => p.id);

      this.io.to(`session:${sessionId}`).emit('question-start', {
        sessionId,
        questionIndex: game.currentQIndex,
        totalQuestions: game.questions.length,
        questionText: currentQ.question_text,
        timeLimit: remaining,
        qStartTime: Date.now(),
        type: currentQ.type,
        mediaUrl: currentQ.media_url,
        options: sanitizedOptions,
        answeredPlayerIds
      });

      game.timer = setInterval(() => {
        game.timeLeft -= 1;
        this.io.to(`session:${sessionId}`).emit('timer-tick', {
          sessionId,
          timeLeft: game.timeLeft,
          answeredCount: this.getAnsweredCount(game)
        });
        if (game.timeLeft <= 0) {
          this.clearGameTimer(sessionId);
          this.finishQuestion(sessionId);
        }
      }, 1000);
      return;
    }

    if (prevState === 'result' && game.lastResultData) {
      game.state = 'result';
      this.io.to(`session:${sessionId}`).emit('question-result', game.lastResultData);
      return;
    }

    if (prevState === 'leaderboard') {
      this.showLeaderboard(sessionId);
      return;
    }

    if (prevState === 'lobby') {
      game.state = 'lobby';
      this.broadcastLobbyUpdate(sessionId);
      return;
    }

    // Default (e.g. paused during intro or resumed from dashboard): advance cleanly to next question
    if (game.currentQIndex < 0) {
      this.nextQuestion(sessionId);
    } else {
      // Re-run current question intro if paused during intro, otherwise advance to next question
      if (prevState === 'intro') {
        game.currentQIndex -= 1;
      }
      this.nextQuestion(sessionId);
    }
  }

  async stopQuizEarly(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.state === 'podium' || game.state === 'finished') return;
    await this.showPodium(sessionId);
  }

  async showPodium(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return;

    this.clearGameTimer(sessionId);
    game.state = 'podium';

    // Final flush of any pending player joins, answers and player ranks
    await db.flushSessionPlayers().catch(() => {});
    await db.flushAnswers().catch(() => {});
    const sorted = Array.from(game.players.values()).sort((a, b) => b.score - a.score);
    sorted.forEach((p, idx) => {
      p.rank = idx + 1;
    });
    await db.batchUpdateSessionPlayers(sorted).catch(() => {});

    const podium = sorted.slice(0, 3).map((p, idx) => ({
      id: p.id,
      nickname: p.nickname,
      avatar: p.avatar || '🎯',
      score: p.score,
      place: idx + 1
    }));

    const finalLeaderboard = sorted.slice(0, 100).map((p) => ({
      id: p.id,
      nickname: p.nickname,
      avatar: p.avatar || '🎯',
      score: p.score,
      streak: p.streak,
      rank: p.rank
    }));

    const podiumPayload = {
      sessionId,
      podium,
      leaderboard: finalLeaderboard,
      totalPlayers: game.players.size,
      quizTitle: game.quiz.title
    };
    game.lastPodiumData = podiumPayload;

    this.io.to(`session:${sessionId}`).emit('game-podium', podiumPayload);

    // Mark session completed in DB
    try {
      await db.query(`UPDATE game_sessions SET status = 'finished', ended_at = NOW() WHERE id = $1`, [sessionId]);
    } catch (err) {
      console.error('Error finalizing session in DB:', err);
    }

    // Free RAM on free-plan instances 5 minutes after podium completes
    if (game.cleanupTimer) clearTimeout(game.cleanupTimer);
    game.cleanupTimer = setTimeout(() => {
      this.closePodium(sessionId);
    }, 5 * 60 * 1000);
    if (game.cleanupTimer.unref) game.cleanupTimer.unref();
  }

  closePodium(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return;
    this.clearGameTimer(sessionId);
    if (game.cleanupTimer) {
      clearTimeout(game.cleanupTimer);
      game.cleanupTimer = null;
    }
    if (game.hostCleanupTimer) {
      clearTimeout(game.hostCleanupTimer);
      game.hostCleanupTimer = null;
    }
    if (game.lobbyUpdateTimer) {
      clearTimeout(game.lobbyUpdateTimer);
      game.lobbyUpdateTimer = null;
    }
    game.state = 'finished';
    if (this.io) {
      this.io.to(`session:${sessionId}`).emit('game-ended', { sessionId });
    }
    this.games.delete(sessionId);
  }

  async kickPlayer(sessionId, playerId) {
    const game = this.games.get(sessionId);
    if (!game) return { success: false, error: 'Game not found' };

    const player = game.players.get(playerId);
    if (!player) return { success: false, error: 'Player not found in active session' };

    console.log(`[GameManager] Host kicked player "${player.nickname}" (${playerId}) from session ${sessionId}`);

    // 1. Notify the kicked player's socket directly
    const sock = this.io.sockets.sockets.get(player.socketId);
    if (sock) {
      sock.emit('player-kicked', { message: 'You have been removed from this game by the host.' });
      sock.leave(`session:${sessionId}`);
      sock.leave(`session:${sessionId}:participants`);
    }

    // 2. Remove player from in-memory game state
    game.players.delete(playerId);

    // 3. Remove from join queue if not yet flushed, flush any in-flight join, and delete player from DB
    db.removeQueuedSessionPlayer(playerId);
    await db.flushSessionPlayers().catch(() => {});
    db.query(`DELETE FROM session_players WHERE id = $1`, [playerId]).catch(e => {
      console.error('Error deleting kicked player from db:', e.message);
    });

    // 4. Broadcast updated roster to host and lobby
    this.broadcastLobbyUpdate(sessionId);

    // 5. If mid-question, re-check answered count
    if (game.state === 'question') {
      const answeredCount = this.getAnsweredCount(game);
      const totalPlayers = game.players.size;
      this.io.to(`session:${sessionId}:host`).emit('answer-count-update', {
        sessionId,
        answeredCount,
        totalPlayers
      });
      if (answeredCount >= totalPlayers && totalPlayers > 0) {
        this.clearGameTimer(sessionId);
        this.finishQuestion(sessionId);
      }
    }

    return { success: true, kickedPlayerId: playerId };
  }

  async endGame(sessionId) {
    this.clearGameTimer(sessionId);
    const game = this.games.get(sessionId);
    if (game) {
      if (game.lobbyUpdateTimer) {
        clearTimeout(game.lobbyUpdateTimer);
        game.lobbyUpdateTimer = null;
      }
      if (game.cleanupTimer) {
        clearTimeout(game.cleanupTimer);
        game.cleanupTimer = null;
      }
      if (game.hostCleanupTimer) {
        clearTimeout(game.hostCleanupTimer);
        game.hostCleanupTimer = null;
      }
      game.state = 'finished';
      await db.flushSessionPlayers().catch(() => {});
      await db.flushAnswers().catch(() => {});
      this.io.to(`session:${sessionId}`).emit('game-ended', { sessionId });
      this.games.delete(sessionId);
    }
  }
}

const gameManager = new GameManager();
module.exports = gameManager;
