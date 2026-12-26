const crypto = require('crypto');
const db = require('./db');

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
    const preparedQuestions = (data.questions || []).map((q) => {
      const opts = [...(q.options || [])];
      if (shuffleOptions && opts.length > 1) {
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

    const game = {
      id: sessionId,
      pin: data.pin,
      quiz: data.quiz,
      questions: preparedQuestions,
      currentQIndex: Number.isInteger(data.currentQIndex) ? data.currentQIndex : -1,
      state: data.state || 'lobby', // 'lobby' | 'intro' | 'question' | 'result' | 'leaderboard' | 'paused' | 'podium'
      isLocked: !!data.isLocked,
      pausedFromState: data.pausedFromState || null,
      pausedTimeLeft: data.pausedTimeLeft || 0,
      players: new Map(), // playerId -> { id, socketId, nickname, score, streak, rank, currentAnswer }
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
          score: p.score || 0,
          streak: p.streak || 0,
          rank: p.rank || 0,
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

  buildSanitizedQuestion(game) {
    if (game.currentQIndex < 0 || !game.questions[game.currentQIndex]) return null;
    const currentQ = game.questions[game.currentQIndex];
    const sanitizedOptions = (currentQ.options || []).map((o, idx) => ({
      id: o.id,
      option_text: o.option_text,
      color_index: o.color_index !== undefined ? o.color_index : idx
    }));
    return {
      questionIndex: game.currentQIndex,
      totalQuestions: game.questions.length,
      questionText: currentQ.question_text,
      timeLimit: game.state === 'question' ? game.timeLeft : (currentQ.time_limit || 20),
      qStartTime: game.qStartTime,
      type: currentQ.type,
      mediaUrl: currentQ.media_url,
      options: sanitizedOptions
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
        pointsAwarded: ans ? ans.pointsAwarded : 0,
        totalScore: player.score,
        streak: player.streak,
        rank: player.rank,
        correctOptionIds: game.lastResultData.correctOptionIds,
        correctOptions: game.lastResultData.correctOptions
      };
    }

    return {
      success: true,
      player: {
        id: player.id,
        nickname: player.nickname,
        sessionId: game.id,
        pin: game.pin,
        reconnectToken: player.reconnectToken
      },
      quizTitle: game.quiz?.title || 'Live Quiz',
      playerCount: game.players.size,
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
        score: player.score,
        streak: player.streak,
        rank: player.rank
      },
      podiumData: game.state === 'podium' ? game.lastPodiumData : null
    };
  }

  async addPlayer(sessionId, socket, nickname, existingPlayerId = null, reconnectToken = null) {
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

    const cleanName = (typeof nickname === 'string' ? nickname : 'Player').trim().slice(0, 30) || 'Player';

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
      score: 0,
      streak: 0,
      rank: game.players.size + 1,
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
      nickname: cleanName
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

    // Send full players list (or top 100 recent) ONLY to the host
    const playerList = Array.from(game.players.values()).map(p => ({
      id: p.id,
      nickname: p.nickname,
      score: p.score
    }));

    // Host receives the full roster
    this.io.to(`session:${sessionId}:host`).emit('lobby-update', {
      sessionId,
      playerCount: totalCount,
      players: playerList,
      state: game.state,
      quizTitle: game.quiz.title,
      pin: game.pin
    });

    // Participants ONLY receive count to save massive bandwidth for 1000 users
    this.io.to(`session:${sessionId}:participants`).emit('lobby-update', {
      sessionId,
      playerCount: totalCount,
      state: game.state,
      quizTitle: game.quiz.title,
      pin: game.pin
    });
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

    // Reset player answers for this question
    game.players.forEach(p => {
      p.currentAnswer = null;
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

    // Security: sanitize options for players (DO NOT send is_correct to players!)
    const sanitizedOptions = (currentQ.options || []).map((o, idx) => ({
      id: o.id,
      option_text: o.option_text,
      color_index: o.color_index !== undefined ? o.color_index : idx
    }));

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

  async submitAnswer(sessionId, playerId, optionId) {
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

    if (typeof optionId !== 'string') {
      return { success: false, error: 'Invalid option selected' };
    }
    const currentQ = game.questions[game.currentQIndex];
    const timeTakenMs = Math.max(0, Date.now() - game.qStartTime);
    const chosenOption = (currentQ.options || []).find(o => o.id === optionId);
    if (!chosenOption) {
      return { success: false, error: 'Invalid option selected' };
    }

    const isCorrect = !!chosenOption.is_correct;
    let pointsAwarded = 0;

    if (isCorrect) {
      const basePoints = Number.isFinite(Number(currentQ.points)) ? Number(currentQ.points) : 1000;
      player.streak = (player.streak || 0) + 1;

      if (basePoints > 0) {
        const timeLimitMs = (currentQ.time_limit || 20) * 1000;
        // PS SkillSift speed formula: fast answer yields close to full points
        const speedFactor = Math.max(0.5, 1 - (timeTakenMs / (timeLimitMs * 2)));
        pointsAwarded = Math.round(basePoints * speedFactor);

        // Streak multiplier bonus
        if (player.streak > 1) {
          pointsAwarded += Math.min(player.streak * 50, 500);
        }
        player.score = (player.score || 0) + pointsAwarded;
      }
    } else {
      player.streak = 0;
    }

    if (chosenOption && chosenOption.color_index !== undefined) {
      const idx = chosenOption.color_index;
      if (idx >= 0 && idx < 4) {
        game.answerStats[idx] = (game.answerStats[idx] || 0) + 1;
      }
    }

    player.currentAnswer = {
      optionId,
      isCorrect,
      timeTakenMs,
      pointsAwarded
    };

    // High-performance batch queue for answer DB persistence (avoids connection pool exhaustion)
    db.queueAnswer({
      sessionId,
      playerId,
      questionId: currentQ.id,
      optionId,
      isCorrect,
      timeTakenMs,
      pointsAwarded
    });

    const answeredCount = this.getAnsweredCount(game);
    const totalPlayers = game.players.size;

    // Send answer update ONLY to host with 150ms debounce (eliminates up to 1,000,000 redundant messages!)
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
    const correctOptions = (currentQ.options || []).filter(o => o.is_correct);
    const correctOptionIds = correctOptions.map(o => o.id);

    // Flush any pending player joins & answer batches to DB
    await db.flushSessionPlayers().catch(() => {});
    db.flushAnswers().catch(() => {});

    // Compute updated ranks in memory and reset streak for players who missed this question
    const sortedPlayers = Array.from(game.players.values()).sort((a, b) => b.score - a.score);
    sortedPlayers.forEach((p, idx) => {
      if (p.currentAnswer === null) {
        p.streak = 0;
      }
      p.rank = idx + 1;
    });

    // Batch update scores in DB in one efficient query
    db.batchUpdateSessionPlayers(sortedPlayers).catch(e => {
      console.error('Batch update players error:', e.message);
    });

    const resultPayload = {
      sessionId,
      questionIndex: game.currentQIndex,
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
        is_correct: !!o.is_correct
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
            pointsAwarded: ans ? ans.pointsAwarded : 0,
            totalScore: p.score,
            streak: p.streak,
            rank: p.rank,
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
      score: p.score,
      streak: p.streak,
      rank: p.rank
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

      const sanitizedOptions = (currentQ.options || []).map((o, idx) => ({
        id: o.id,
        option_text: o.option_text,
        color_index: o.color_index !== undefined ? o.color_index : idx
      }));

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
      score: p.score,
      place: idx + 1
    }));

    const finalLeaderboard = sorted.slice(0, 100).map((p) => ({
      id: p.id,
      nickname: p.nickname,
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
