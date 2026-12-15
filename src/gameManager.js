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

    const game = {
      id: sessionId,
      pin: data.pin,
      quiz: data.quiz,
      questions: data.questions,
      currentQIndex: -1,
      state: 'lobby', // 'lobby' | 'intro' | 'question' | 'result' | 'leaderboard' | 'podium'
      players: new Map(), // playerId -> { id, socketId, nickname, score, streak, rank, currentAnswer }
      timer: null,
      introTimer: null,
      lobbyUpdateTimer: null,
      answerCountTimer: null,
      cleanupTimer: null,
      timeLeft: 0,
      qStartTime: null,
      answerStats: [0, 0, 0, 0], // counts per color_index
      lastResultData: null,
      lastLeaderboardData: null,
      lastPodiumData: null
    };

    this.games.set(sessionId, game);
    console.log(`[GameManager] Game created for session ${sessionId} (PIN: ${game.pin}) with ${game.questions.length} questions`);
    return game;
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
    if (typeof optionId !== 'string') {
      return { success: false, error: 'Invalid option selected' };
    }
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
        pin: game.pin
      },
      quizTitle: game.quiz?.title || 'Live Quiz',
      playerCount: game.players.size,
      gameState: game.state,
      currentQIndex: game.currentQIndex,
      currentQuestion: currentQData,
      timeLeft: game.timeLeft,
      answered: player.currentAnswer !== null,
      resultData: playerResult,
      leaderboardData: game.state === 'leaderboard' ? game.lastLeaderboardData : null,
      podiumData: game.state === 'podium' ? game.lastPodiumData : null
    };
  }

  async addPlayer(sessionId, socket, nickname, existingPlayerId = null) {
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

    // 1. Only re-attach if the client presents their matching existingPlayerId.
    // Reject fresh joins using an already-taken nickname so nobody can hijack another player's session.
    let player = null;
    if (existingPlayerId && typeof existingPlayerId === 'string' && game.players.has(existingPlayerId)) {
      player = game.players.get(existingPlayerId);
    } else {
      for (const p of game.players.values()) {
        if (p.nickname.toLowerCase() === cleanName.toLowerCase()) {
          return { success: false, error: 'That nickname is already taken in this session. Please choose another.' };
        }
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

    // 2. New player: Assign UUID immediately in memory & batch-persist in DB for 1000+ concurrent joins
    const playerId = crypto.randomUUID();
    player = {
      id: playerId,
      socketId: socket.id,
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
      playerCount: totalCount,
      players: playerList,
      state: game.state,
      quizTitle: game.quiz.title,
      pin: game.pin
    });

    // Participants ONLY receive count to save massive bandwidth for 1000 users
    this.io.to(`session:${sessionId}:participants`).emit('lobby-update', {
      playerCount: totalCount,
      state: game.state,
      quizTitle: game.quiz.title,
      pin: game.pin
    });
  }

  async startQuiz(sessionId) {
    const game = this.games.get(sessionId);
    if (!game || game.questions.length === 0) return;

    console.log(`[GameManager] Starting quiz for session ${sessionId}`);
    await db.query(`UPDATE game_sessions SET status = 'active' WHERE id = $1`, [sessionId]);

    this.nextQuestion(sessionId);
  }

  nextQuestion(sessionId) {
    const game = this.games.get(sessionId);
    if (!game) return;

    this.clearGameTimer(sessionId);
    game.currentQIndex += 1;

    if (game.currentQIndex >= game.questions.length) {
      // Quiz finished -> Show podium
      this.showPodium(sessionId);
      return;
    }

    if (typeof optionId !== 'string') {
      return { success: false, error: 'Invalid option selected' };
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

    if (typeof optionId !== 'string') {
      return { success: false, error: 'Invalid option selected' };
    }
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

    if (typeof optionId !== 'string') {
      return { success: false, error: 'Invalid option selected' };
    }
    const currentQ = game.questions[game.currentQIndex];
    const correctOptions = (currentQ.options || []).filter(o => o.is_correct);
    const correctOptionIds = correctOptions.map(o => o.id);

    // Flush any pending player joins & answer batches to DB
    await db.flushSessionPlayers().catch(() => {});
    db.flushAnswers().catch(() => {});

    // Compute updated ranks in memory
    const sortedPlayers = Array.from(game.players.values()).sort((a, b) => b.score - a.score);
    sortedPlayers.forEach((p, idx) => {
      p.rank = idx + 1;
    });

    // Batch update scores in DB in one efficient query
    db.batchUpdateSessionPlayers(sortedPlayers).catch(e => {
      console.error('Batch update players error:', e.message);
    });

    const resultPayload = {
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
    if (!game) return;

    game.state = 'leaderboard';

    const sorted = Array.from(game.players.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(p => ({
        id: p.id,
        nickname: p.nickname,
        score: p.score,
        streak: p.streak,
        rank: p.rank
      }));

    const leaderboardPayload = {
      leaderboard: sorted,
      isLastQuestion: game.currentQIndex >= game.questions.length - 1
    };
    game.lastLeaderboardData = sorted;

    this.io.to(`session:${sessionId}`).emit('show-leaderboard', leaderboardPayload);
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

    const podiumPayload = {
      podium,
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

    // Free RAM on free-plan instances 15 minutes after podium completes
    if (game.cleanupTimer) clearTimeout(game.cleanupTimer);
    game.cleanupTimer = setTimeout(() => {
      this.games.delete(sessionId);
    }, 15 * 60 * 1000);
    if (game.cleanupTimer.unref) game.cleanupTimer.unref();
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

    // 3. Remove from join queue if not yet flushed, and delete player from DB
    db.removeQueuedSessionPlayer(playerId);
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
      game.state = 'finished';
      await db.flushSessionPlayers().catch(() => {});
      await db.flushAnswers().catch(() => {});
      this.io.to(`session:${sessionId}`).emit('game-ended');
      this.games.delete(sessionId);
    }
  }
}

const gameManager = new GameManager();
module.exports = gameManager;
