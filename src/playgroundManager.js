const crypto = require('crypto');
const db = require('./db');
const { gradeAnswer, scrambleOrderingOptions } = require('./utils/grading');

const VALID_PLAYGROUND_MODES = ['tug_of_war', 'vault_busters', 'summit_rush', 'spell_arena', 'board_battle'];
const TEAM_PRESETS = [
  { id: 'ember', name: 'Team Ember', color: '#ea580c' },
  { id: 'jade', name: 'Team Jade', color: '#0f766e' },
  { id: 'gold', name: 'Team Gold', color: '#d97706' },
  { id: 'slate', name: 'Team Slate', color: '#334155' }
];
const BOARD_SURPRISES = ['double', 'bonus_250', 'steal_200', 'swap', null, null, null, null, null, null];
const ALLOWED_REACTIONS = ['🔥', '🤯', '👏', '😂', '⚡', '🎉', '❤️'];

class PlaygroundManager {
  constructor() {
    this.rooms = new Map();
    this.io = null;
  }

  setIO(io) {
    this.io = io;
  }

  sanitizeOptions(q) {
    if (!q || q.type === 'type_answer') return [];
    if (q.type === 'ordering') return scrambleOrderingOptions(q.options || []);
    return (q.options || []).map((o, idx) => ({
      id: o.id,
      option_text: o.option_text,
      color_index: o.color_index !== undefined ? o.color_index : idx
    }));
  }

  buildQuestionPayload(q, qIndex, total) {
    if (!q) return null;
    return {
      id: q.id,
      index: qIndex,
      total,
      questionText: q.question_text,
      type: q.type || 'quiz_4',
      timeLimit: q.time_limit || 20,
      points: q.points ?? 1000,
      mediaUrl: q.media_url || '',
      options: this.sanitizeOptions(q)
    };
  }

  buildBoardTiles(questions) {
    const count = Math.min(Math.max(questions.length, 1), 24);
    const tiles = [];
    const values = [100, 200, 300, 400, 500];
    for (let i = 0; i < count; i++) {
      const surprise = Math.random() < 0.34 ? BOARD_SURPRISES[Math.floor(Math.random() * 4)] : null;
      tiles.push({
        index: i,
        number: i + 1,
        questionId: questions[i].id,
        value: values[Math.min(values.length - 1, Math.floor((i / count) * values.length))],
        surprise,
        opened: false,
        answeredBy: null,
        outcome: null // 'correct' | 'wrong' | 'skipped'
      });
    }
    return tiles;
  }

  createRoom(sessionId, { pin, quiz, questions, settings = {} }) {
    if (this.rooms.has(sessionId)) {
      this.clearRoomTimer(sessionId);
    }

    const pgMode = VALID_PLAYGROUND_MODES.includes(settings.playgroundMode) ? settings.playgroundMode : 'tug_of_war';
    const durationSec = Math.min(Math.max(parseInt(settings.durationSec, 10) || 180, 60), 900);
    const teamCount = Math.min(Math.max(parseInt(settings.teamCount, 10) || (pgMode === 'board_battle' ? 4 : 2), 2), 4);
    const showAnswers = settings.showAnswers !== false;
    const allowLateJoin = settings.allowLateJoin !== false;

    const preparedQuestions = (questions || []).map((q) => {
      const opts = [...(q.options || [])];
      if (quiz?.shuffle_options && opts.length > 1 && q.type !== 'type_answer' && q.type !== 'ordering') {
        for (let i = opts.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [opts[i], opts[j]] = [opts[j], opts[i]];
        }
        return { ...q, options: opts.map((o, idx) => ({ ...o, color_index: idx })) };
      }
      return q;
    });

    if (quiz?.shuffle_questions && preparedQuestions.length > 1) {
      for (let i = preparedQuestions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [preparedQuestions[i], preparedQuestions[j]] = [preparedQuestions[j], preparedQuestions[i]];
      }
    }

    const teams = TEAM_PRESETS.slice(0, teamCount).map((t) => ({
      ...t,
      score: 0,
      correctCount: 0
    }));

    const room = {
      id: sessionId,
      pin,
      mode: 'playground',
      playgroundMode: pgMode,
      quiz,
      questions: preparedQuestions,
      settings: { playgroundMode: pgMode, durationSec, teamCount, showAnswers, allowLateJoin },
      state: 'lobby', // 'lobby' | 'playing' | 'paused' | 'ended'
      timeLeft: durationSec,
      timer: null,
      broadcastTimer: null,
      players: new Map(),
      teams,
      activeTeamIndex: 0,
      // Mode-specific live state
      ropePosition: 0, // -100 (jade) to +100 (ember)
      targetAltitude: 1000,
      winnerTeamId: null,
      winnerPlayerId: null,
      boardTiles: pgMode === 'board_battle' ? this.buildBoardTiles(preparedQuestions) : [],
      activeTileIndex: null,
      boardRevealed: false,
      feed: [], // recent events feed
      startedAt: null
    };

    this.rooms.set(sessionId, room);
    return room;
  }

  getRoom(sessionId) {
    return this.rooms.get(sessionId);
  }

  getRoomByPin(pin) {
    if (!pin) return null;
    const clean = String(pin).trim();
    for (const room of this.rooms.values()) {
      if (room.pin === clean && room.state !== 'ended') {
        return room;
      }
    }
    return null;
  }

  clearRoomTimer(sessionId) {
    const room = this.rooms.get(sessionId);
    if (!room) return;
    if (room.timer) {
      clearInterval(room.timer);
      room.timer = null;
    }
    if (room.broadcastTimer) {
      clearTimeout(room.broadcastTimer);
      room.broadcastTimer = null;
    }
  }

  pushFeed(room, icon, text, accent = 'info') {
    room.feed.unshift({
      id: crypto.randomUUID(),
      icon,
      text,
      accent,
      ts: Date.now()
    });
    if (room.feed.length > 16) room.feed.length = 16;
  }

  pickTeam(room) {
    const counts = new Map();
    room.teams.forEach((t) => counts.set(t.id, 0));
    room.players.forEach((p) => {
      if (counts.has(p.teamId)) counts.set(p.teamId, counts.get(p.teamId) + 1);
    });
    let best = room.teams[0].id;
    let bestCount = Infinity;
    for (const t of room.teams) {
      const c = counts.get(t.id) || 0;
      if (c < bestCount) {
        bestCount = c;
        best = t.id;
      }
    }
    return best;
  }

  getNextQuestionForPlayer(room, player) {
    if (room.questions.length === 0) return null;
    const idx = player.questionCursor % room.questions.length;
    return this.buildQuestionPayload(room.questions[idx], idx, room.questions.length);
  }

  serializePlayer(p) {
    return {
      id: p.id,
      nickname: p.nickname,
      avatar: p.avatar || '🎯',
      teamId: p.teamId,
      score: p.score || 0,
      streak: p.streak || 0,
      correctCount: p.correctCount || 0,
      answeredCount: p.answeredCount || 0,
      gems: p.gems ?? 100,
      hasShield: !!p.hasShield,
      vaultCodeHint: p.vaultCode ? `${p.vaultCode[0]}••` : '•••',
      altitude: p.altitude || 0,
      energy: p.energy || 0,
      surgeCharges: p.surgeCharges || 0,
      frozenUntil: p.frozenUntil || 0,
      pendingVaultAction: !!p.pendingVaultAction
    };
  }

  buildSnapshot(room) {
    const playersSorted = Array.from(room.players.values())
      .map((p) => this.serializePlayer(p))
      .sort((a, b) => {
        if (room.playgroundMode === 'vault_busters') return b.gems - a.gems;
        if (room.playgroundMode === 'summit_rush') return b.altitude - a.altitude;
        return b.score - a.score;
      });

    let activeTileDetail = null;
    if (room.playgroundMode === 'board_battle' && room.activeTileIndex !== null) {
      const tile = room.boardTiles[room.activeTileIndex];
      const q = tile ? room.questions.find((qq) => qq.id === tile.questionId) : null;
      if (tile && q) {
        activeTileDetail = {
          index: tile.index,
          number: tile.number,
          value: tile.value,
          surprise: tile.surprise,
          revealed: room.boardRevealed,
          questionText: q.question_text,
          type: q.type,
          mediaUrl: q.media_url || '',
          options: q.type === 'type_answer' ? [] : (q.options || []).map((o) => ({
            id: o.id,
            option_text: o.option_text,
            color_index: o.color_index,
            is_correct: room.boardRevealed ? !!o.is_correct : false
          })),
          correctOptions: room.boardRevealed
            ? (q.type === 'ordering'
                ? [...(q.options || [])].sort((a, b) => (a.color_index ?? 0) - (b.color_index ?? 0)).map((o) => o.option_text)
                : (q.options || []).filter((o) => o.is_correct || q.type === 'type_answer').map((o) => o.option_text))
            : [],
          explanation: room.boardRevealed ? (q.explanation || '') : ''
        };
      }
    }

    return {
      id: room.id,
      pin: room.pin,
      mode: 'playground',
      playgroundMode: room.playgroundMode,
      title: room.quiz?.title || 'Playground Arena',
      quizTheme: room.quiz?.theme || {},
      state: room.state,
      timeLeft: room.timeLeft,
      durationSec: room.settings.durationSec,
      showAnswers: room.settings.showAnswers,
      allowLateJoin: room.settings.allowLateJoin,
      playerCount: room.players.size,
      players: playersSorted,
      teams: room.teams,
      activeTeamIndex: room.activeTeamIndex,
      ropePosition: room.ropePosition,
      targetAltitude: room.targetAltitude,
      winnerTeamId: room.winnerTeamId,
      winnerPlayerId: room.winnerPlayerId,
      boardTiles: room.boardTiles.map((t) => ({
        index: t.index,
        number: t.number,
        value: t.value,
        opened: t.opened,
        answeredBy: t.answeredBy,
        outcome: t.outcome,
        hasSurprise: !!t.surprise,
        surprise: t.opened ? t.surprise : null
      })),
      activeTile: activeTileDetail,
      feed: room.feed.slice(0, 12)
    };
  }

  emitSnapshot(room, immediate = false) {
    if (!this.io || !room) return;
    const send = () => {
      room.broadcastTimer = null;
      this.io.to(`pg:${room.id}`).emit('pg-state', this.buildSnapshot(room));
    };
    if (immediate) {
      if (room.broadcastTimer) clearTimeout(room.broadcastTimer);
      send();
    } else if (!room.broadcastTimer) {
      room.broadcastTimer = setTimeout(send, 180);
    }
  }

  addPlayer(sessionId, socket, nickname, existingPlayerId = null, reconnectToken = null, avatar = '🎯') {
    const room = this.rooms.get(sessionId);
    if (!room) return { success: false, error: 'Playground session not found or inactive.' };

    const cleanNick = (typeof nickname === 'string' ? nickname : 'Player').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 28) || 'Player';
    const cleanAvatar = (typeof avatar === 'string' && avatar.trim()) ? avatar.trim().slice(0, 12) : '🎯';

    let player = null;
    if (existingPlayerId && room.players.has(existingPlayerId)) {
      const candidate = room.players.get(existingPlayerId);
      if (typeof reconnectToken === 'string' && candidate.reconnectToken === reconnectToken) {
        player = candidate;
      }
    }

    if (!player) {
      if (room.players.size >= 500) {
        return { success: false, error: 'This Playground arena is currently full (500 players max).' };
      }
      if (room.state !== 'lobby' && !room.settings.allowLateJoin) {
        return { success: false, error: 'Late joins are disabled for this game.' };
      }
      for (const p of room.players.values()) {
        if (p.nickname.toLowerCase() === cleanNick.toLowerCase()) {
          return { success: false, error: 'That nickname is already taken in this arena.' };
        }
      }
      const id = crypto.randomUUID();
      const token = crypto.randomBytes(16).toString('hex');
      const teamId = this.pickTeam(room);
      const vaultCode = String(Math.floor(100 + Math.random() * 900));
      player = {
        id,
        socketId: socket.id,
        reconnectToken: token,
        nickname: cleanNick,
        avatar: cleanAvatar,
        teamId,
        score: 0,
        streak: 0,
        correctCount: 0,
        answeredCount: 0,
        questionCursor: 0,
        gems: 100,
        vaultCode,
        hasShield: false,
        pendingVaultAction: false,
        altitude: 0,
        energy: 0,
        surgeCharges: 0,
        frozenUntil: 0,
        lastAnswerAt: 0,
        lastReactionAt: 0
      };
      room.players.set(id, player);
      db.queueSessionPlayer({ id, sessionId: room.id, nickname: cleanNick, avatar: cleanAvatar });
      this.pushFeed(room, cleanAvatar, `${cleanNick} joined ${room.teams.find((t) => t.id === teamId)?.name || 'the arena'}`, 'info');
    } else {
      player.socketId = socket.id;
    }

    socket.pgSessionId = room.id;
    socket.pgPlayerId = player.id;
    socket.join(`pg:${room.id}`);
    socket.join(`pg:${room.id}:players`);

    this.emitSnapshot(room, true);
    return {
      success: true,
      player: {
        ...this.serializePlayer(player),
        reconnectToken: player.reconnectToken,
        vaultCode: player.vaultCode
      },
      snapshot: this.buildSnapshot(room),
      currentQuestion: room.playgroundMode === 'board_battle' ? null : this.getNextQuestionForPlayer(room, player)
    };
  }

  startTimer(room) {
    if (room.timer) clearInterval(room.timer);
    if (room.playgroundMode === 'board_battle') return; // Board Battle is host-paced!
    room.timer = setInterval(() => {
      if (room.state !== 'playing') return;
      room.timeLeft -= 1;
      if (room.timeLeft <= 0) {
        room.timeLeft = 0;
        this.endRoom(room.id);
        return;
      }
      this.emitSnapshot(room, true);
    }, 1000);
  }

  async hostAction(sessionId, action, payload = {}) {
    const room = this.rooms.get(sessionId);
    if (!room) return { success: false, error: 'Playground room not found.' };

    if (action === 'start') {
      if (room.state !== 'lobby') return { success: true, snapshot: this.buildSnapshot(room) };
      room.state = 'playing';
      room.startedAt = Date.now();
      await db.query(`UPDATE game_sessions SET status = 'active' WHERE id = $1`, [sessionId]).catch(() => {});
      this.pushFeed(room, '🚀', 'Playground Battle started!', 'accent');
      this.startTimer(room);
      this.emitSnapshot(room, true);
      return { success: true, snapshot: this.buildSnapshot(room) };
    }

    if (action === 'pause') {
      if (room.state !== 'playing') return { success: false, error: 'Not currently playing.' };
      room.state = 'paused';
      if (room.timer) { clearInterval(room.timer); room.timer = null; }
      this.pushFeed(room, '⏸️', 'Host paused the arena.', 'warning');
      this.emitSnapshot(room, true);
      return { success: true };
    }

    if (action === 'resume') {
      if (room.state !== 'paused') return { success: false, error: 'Arena is not paused.' };
      room.state = 'playing';
      this.pushFeed(room, '▶️', 'Arena resumed!', 'accent');
      this.startTimer(room);
      this.emitSnapshot(room, true);
      return { success: true };
    }

    if (action === 'add_time') {
      const add = Math.min(Math.max(parseInt(payload.seconds, 10) || 60, 10), 300);
      room.timeLeft += add;
      this.pushFeed(room, '⏱️', `Host added +${add}s to the clock!`, 'info');
      this.emitSnapshot(room, true);
      return { success: true };
    }

    if (action === 'shuffle_teams') {
      const all = Array.from(room.players.values()).sort(() => Math.random() - 0.5);
      all.forEach((p, idx) => {
        p.teamId = room.teams[idx % room.teams.length].id;
      });
      this.pushFeed(room, '🔀', 'Host shuffled all teams!', 'info');
      this.emitSnapshot(room, true);
      return { success: true };
    }

    if (action === 'kick') {
      const p = room.players.get(payload.playerId);
      if (!p) return { success: false, error: 'Player not found' };
      const sock = this.io?.sockets?.sockets?.get(p.socketId);
      if (sock) sock.emit('pg-kicked');
      room.players.delete(p.id);
      this.pushFeed(room, '🚪', `${p.nickname} was removed.`, 'warning');
      this.emitSnapshot(room, true);
      return { success: true };
    }

    if (action === 'reset') {
      this.clearRoomTimer(sessionId);
      room.state = 'lobby';
      room.timeLeft = room.settings.durationSec;
      room.ropePosition = 0;
      room.winnerTeamId = null;
      room.winnerPlayerId = null;
      room.activeTileIndex = null;
      room.boardRevealed = false;
      room.activeTeamIndex = 0;
      room.teams.forEach((t) => { t.score = 0; t.correctCount = 0; });
      room.players.forEach((p) => {
        p.score = 0;
        p.streak = 0;
        p.correctCount = 0;
        p.answeredCount = 0;
        p.questionCursor = 0;
        p.gems = 100;
        p.hasShield = false;
        p.pendingVaultAction = false;
        p.altitude = 0;
        p.energy = 0;
        p.surgeCharges = 0;
        p.frozenUntil = 0;
      });
      if (room.playgroundMode === 'board_battle') {
        room.boardTiles = this.buildBoardTiles(room.questions);
      }
      room.feed = [];
      this.pushFeed(room, '🔄', 'Arena reset by host.', 'info');
      this.emitSnapshot(room, true);
      return { success: true };
    }

    if (action === 'end') {
      await this.endRoom(sessionId);
      return { success: true };
    }

    // Tile Board Battle host actions
    if (room.playgroundMode === 'board_battle') {
      if (action === 'board_pick_tile') {
        const idx = parseInt(payload.tileIndex, 10);
        const tile = room.boardTiles[idx];
        if (!tile || tile.opened) return { success: false, error: 'Tile unavailable.' };
        room.activeTileIndex = idx;
        room.boardRevealed = false;
        this.emitSnapshot(room, true);
        return { success: true };
      }

      if (action === 'board_reveal') {
        if (room.activeTileIndex === null) return { success: false, error: 'No active tile.' };
        room.boardRevealed = true;
        this.emitSnapshot(room, true);
        return { success: true };
      }

      if (action === 'board_award') {
        if (room.activeTileIndex === null) return { success: false, error: 'No active tile.' };
        const tile = room.boardTiles[room.activeTileIndex];
        const team = room.teams[room.activeTeamIndex];
        const isCorrect = !!payload.correct;
        tile.opened = true;
        tile.answeredBy = team.id;
        tile.outcome = isCorrect ? 'correct' : 'wrong';

        if (isCorrect) {
          let pts = tile.value;
          let note = `+${pts}`;
          if (tile.surprise === 'double') {
            pts *= 2;
            note = `🔥 DOUBLE! +${pts}`;
          } else if (tile.surprise === 'bonus_250') {
            pts += 250;
            note = `🎁 BONUS! +${pts}`;
          } else if (tile.surprise === 'steal_200') {
            const others = room.teams.filter((t) => t.id !== team.id).sort((a, b) => b.score - a.score);
            const target = others[0];
            if (target && target.score > 0) {
              const stolen = Math.min(200, target.score);
              target.score -= stolen;
              pts += stolen;
              note = `⚡ +${tile.value} & Stole ${stolen} from ${target.name}!`;
            }
          } else if (tile.surprise === 'swap') {
            const leader = [...room.teams].sort((a, b) => b.score - a.score)[0];
            if (leader && leader.id !== team.id && leader.score > team.score) {
              const tmp = team.score;
              team.score = leader.score;
              leader.score = tmp;
              note = `⇄ SWAPPED scores with ${leader.name}! +${pts}`;
            }
          }
          team.score += pts;
          team.correctCount += 1;
          this.pushFeed(room, '🎯', `${team.name} solved Tile #${tile.number} (${note})`, 'success');
        } else {
          this.pushFeed(room, '❌', `${team.name} missed Tile #${tile.number}`, 'warning');
        }

        room.activeTileIndex = null;
        room.boardRevealed = false;
        room.activeTeamIndex = (room.activeTeamIndex + 1) % room.teams.length;

        const allDone = room.boardTiles.every((t) => t.opened);
        if (allDone) {
          await this.endRoom(room.id);
        } else {
          this.emitSnapshot(room, true);
        }
        return { success: true };
      }

      if (action === 'board_close_tile') {
        room.activeTileIndex = null;
        room.boardRevealed = false;
        this.emitSnapshot(room, true);
        return { success: true };
      }
    }

    return { success: false, error: 'Unsupported host action.' };
  }

  playerAnswer(sessionId, playerId, payload = {}) {
    const room = this.rooms.get(sessionId);
    if (!room || room.state !== 'playing') {
      return { success: false, error: 'Arena is not currently active.' };
    }
    if (room.playgroundMode === 'board_battle') {
      return { success: false, error: 'Tile Board Battle is controlled by the host.' };
    }

    const player = room.players.get(playerId);
    if (!player) return { success: false, error: 'Player not found.' };

    if (player.frozenUntil && Date.now() < player.frozenUntil) {
      const waitSec = Math.ceil((player.frozenUntil - Date.now()) / 1000);
      return { success: false, error: `You are frozen for ${waitSec}s!` };
    }

    const nowMs = Date.now();
    if (nowMs - (player.lastAnswerAt || 0) < 600) {
      return { success: false, error: 'Submitting too fast. Please wait a moment.' };
    }
    player.lastAnswerAt = nowMs;

    const idx = player.questionCursor % room.questions.length;
    const q = room.questions[idx];
    if (!q) return { success: false, error: 'No questions available.' };

    const graded = gradeAnswer(q, payload);
    if (graded.error) return { success: false, error: graded.error };

    const { isCorrect, closeMatch, creditFactor } = graded;
    const isPoll = q.type === 'poll';
    player.answeredCount += 1;
    player.questionCursor += 1;

    let pointsAwarded = 0;
    let modeGain = null;

    if (!isPoll) {
      if (isCorrect || creditFactor > 0) {
        if (isCorrect) {
          player.streak += 1;
          player.correctCount += 1;
        }
        let mult = 1;
        if (player.surgeCharges > 0) {
          mult = 2;
          player.surgeCharges -= 1;
        }
        const base = Math.round((200 + Math.min(player.streak * 30, 180)) * Math.max(creditFactor, isCorrect ? 1 : 0));
        pointsAwarded = base * mult;
        player.score += pointsAwarded;

        const team = room.teams.find((t) => t.id === player.teamId);
        if (team) {
          team.score += pointsAwarded;
          if (isCorrect) team.correctCount += 1;
        }

        if (room.playgroundMode === 'tug_of_war') {
          const pull = Math.round((10 + Math.min(player.streak * 2, 10)) * (isCorrect ? 1 : creditFactor));
          const dir = player.teamId === room.teams[0].id ? -1 : 1; // team 0 pulls left (-100), team 1 pulls right (+100)
          room.ropePosition = Math.max(-100, Math.min(100, room.ropePosition + dir * pull));
          modeGain = { type: 'pull', amount: pull, teamId: player.teamId };
          this.pushFeed(room, player.avatar, `${player.nickname} pulled ${pull}m for ${team?.name || 'their team'}!`, 'accent');
          if (Math.abs(room.ropePosition) >= 100) {
            room.winnerTeamId = room.ropePosition <= -100 ? room.teams[0].id : room.teams[1].id;
            this.endRoom(room.id);
          }
        } else if (room.playgroundMode === 'vault_busters') {
          const gemsWon = Math.round((25 + Math.min(player.streak * 5, 25)) * mult);
          player.gems += gemsWon;
          player.pendingVaultAction = true;
          modeGain = { type: 'gems', amount: gemsWon, unlockVaultAction: true };
        } else if (room.playgroundMode === 'summit_rush') {
          const climb = Math.round((110 + Math.min(player.streak * 20, 90)) * (isCorrect ? 1 : creditFactor) * mult);
          player.altitude = Math.min(room.targetAltitude, player.altitude + climb);
          modeGain = { type: 'altitude', amount: climb, altitude: player.altitude };
          this.pushFeed(room, '🧗', `${player.nickname} climbed +${climb}m (${player.altitude}m)`, 'accent');
          if (player.altitude >= room.targetAltitude) {
            room.winnerPlayerId = player.id;
            this.pushFeed(room, '👑', `${player.nickname} reached the ${room.targetAltitude}m Summit!`, 'success');
            this.endRoom(room.id);
          }
        } else if (room.playgroundMode === 'spell_arena') {
          const charge = Math.min(40, Math.round(40 * (isCorrect ? 1 : creditFactor)));
          player.energy = Math.min(100, player.energy + charge);
          modeGain = { type: 'energy', amount: charge, energy: player.energy };
        }
      } else {
        player.streak = 0;
        if (room.playgroundMode === 'tug_of_war') {
          const dir = player.teamId === room.teams[0].id ? 1 : -1;
          room.ropePosition = Math.max(-100, Math.min(100, room.ropePosition + dir * 2));
        } else if (room.playgroundMode === 'summit_rush') {
          player.altitude = Math.max(0, player.altitude - 20);
          modeGain = { type: 'slip', amount: -20, altitude: player.altitude };
        }
      }
    }

    const correctOptions = (isPoll || !room.settings.showAnswers)
      ? []
      : q.type === 'ordering'
        ? [...(q.options || [])].sort((a, b) => (a.color_index ?? 0) - (b.color_index ?? 0)).map((o) => o.option_text)
        : (q.options || []).filter((o) => o.is_correct || q.type === 'type_answer').map((o) => o.option_text);

    this.emitSnapshot(room);

    return {
      success: true,
      isCorrect,
      closeMatch: !!closeMatch,
      creditFactor,
      isPoll,
      pointsAwarded,
      modeGain,
      explanation: room.settings.showAnswers ? (q.explanation || '') : '',
      correctOptions,
      player: this.serializePlayer(player),
      nextQuestion: room.state === 'playing' ? this.getNextQuestionForPlayer(room, player) : null
    };
  }

  playerAction(sessionId, playerId, action, payload = {}) {
    const room = this.rooms.get(sessionId);
    if (!room) return { success: false, error: 'Arena not found.' };
    const player = room.players.get(playerId);
    if (!player) return { success: false, error: 'Player not found.' };

    if (action === 'react') {
      const emoji = payload.emoji;
      if (!ALLOWED_REACTIONS.includes(emoji)) return { success: false, error: 'Invalid emoji' };
      const now = Date.now();
      if (now - (player.lastReactionAt || 0) < 350) return { success: false, error: 'Too fast' };
      player.lastReactionAt = now;
      this.io?.to(`pg:${room.id}`).emit('pg-reaction', {
        id: crypto.randomUUID(),
        nickname: player.nickname,
        avatar: player.avatar,
        emoji
      });
      return { success: true };
    }

    if (room.state !== 'playing') return { success: false, error: 'Game is not running.' };

    // Vault Busters actions
    if (room.playgroundMode === 'vault_busters') {
      if (!player.pendingVaultAction) {
        return { success: false, error: 'Answer a question right first to unlock a Vault action!' };
      }

      if (action === 'vault_shield') {
        player.hasShield = true;
        player.pendingVaultAction = false;
        this.pushFeed(room, '🛡️', `${player.nickname} fortified their vault!`, 'info');
        this.emitSnapshot(room, true);
        return { success: true, message: 'Vault Shield activated!', player: this.serializePlayer(player) };
      }

      if (action === 'vault_raid') {
        const target = room.players.get(payload.targetPlayerId);
        if (!target || target.id === player.id) {
          return { success: false, error: 'Pick another player to raid.' };
        }
        player.pendingVaultAction = false;
        if (target.hasShield) {
          target.hasShield = false;
          this.pushFeed(room, '🛡️', `${target.nickname}'s shield blocked ${player.nickname}'s raid!`, 'warning');
          this.emitSnapshot(room, true);
          return { success: true, blocked: true, message: `${target.nickname}'s shield blocked your raid!`, player: this.serializePlayer(player) };
        }
        const stolen = Math.min(Math.max(10, Math.round(target.gems * 0.25)), Math.min(45, target.gems));
        target.gems = Math.max(0, target.gems - stolen);
        player.gems += stolen;
        player.score += stolen * 10;
        this.pushFeed(room, '💎', `${player.nickname} raided ${target.nickname}'s vault for ${stolen} gems!`, 'accent');
        this.emitSnapshot(room, true);
        return { success: true, stolen, message: `Stole ${stolen} gems from ${target.nickname}!`, player: this.serializePlayer(player) };
      }
    }

    // Spell Arena tactical actions
    if (room.playgroundMode === 'spell_arena') {
      if (action === 'spell_shield') {
        if (player.energy < 35) return { success: false, error: 'Need 35 energy for Shield.' };
        player.energy -= 35;
        player.hasShield = true;
        this.pushFeed(room, '🛡️', `${player.nickname} raised an Aegis Shield!`, 'info');
        this.emitSnapshot(room, true);
        return { success: true, message: 'Aegis Shield active!', player: this.serializePlayer(player) };
      }

      if (action === 'spell_surge') {
        if (player.energy < 60) return { success: false, error: 'Need 60 energy for Surge.' };
        player.energy -= 60;
        player.surgeCharges += 2;
        this.pushFeed(room, '✨', `${player.nickname} triggered 2× Energy Surge!`, 'accent');
        this.emitSnapshot(room, true);
        return { success: true, message: '2× points on your next 2 answers!', player: this.serializePlayer(player) };
      }

      if (action === 'spell_freeze') {
        if (player.energy < 40) return { success: false, error: 'Need 40 energy for Freeze.' };
        const target = room.players.get(payload.targetPlayerId);
        if (!target || target.id === player.id) return { success: false, error: 'Pick a rival to freeze.' };
        player.energy -= 40;
        if (target.hasShield) {
          target.hasShield = false;
          this.pushFeed(room, '🛡️', `${target.nickname}'s shield deflected ${player.nickname}'s Freeze!`, 'warning');
          this.emitSnapshot(room, true);
          return { success: true, blocked: true, message: `${target.nickname} blocked your Freeze!`, player: this.serializePlayer(player) };
        }
        target.frozenUntil = Date.now() + 5000;
        this.pushFeed(room, '❄️', `${player.nickname} froze ${target.nickname} for 5s!`, 'info');
        this.emitSnapshot(room, true);
        return { success: true, message: `Froze ${target.nickname} for 5s!`, player: this.serializePlayer(player) };
      }
    }

    return { success: false, error: 'Unknown player action.' };
  }

  async endRoom(sessionId) {
    const room = this.rooms.get(sessionId);
    if (!room || room.state === 'ended') return;
    this.clearRoomTimer(sessionId);
    room.state = 'ended';

    // Determine winning team if applicable
    if (!room.winnerTeamId && room.playgroundMode === 'tug_of_war') {
      if (room.ropePosition < 0) room.winnerTeamId = room.teams[0].id;
      else if (room.ropePosition > 0) room.winnerTeamId = room.teams[1].id;
    } else if (!room.winnerTeamId && room.playgroundMode === 'board_battle') {
      const sortedTeams = [...room.teams].sort((a, b) => b.score - a.score);
      if (sortedTeams[0]) room.winnerTeamId = sortedTeams[0].id;
    }

    // Persist players & final scores to PostgreSQL so Reports & History automatically include Playground games!
    const playersSorted = Array.from(room.players.values()).sort((a, b) => {
      if (room.playgroundMode === 'vault_busters') return b.gems - a.gems;
      if (room.playgroundMode === 'summit_rush') return b.altitude - a.altitude;
      return b.score - a.score;
    });

    playersSorted.forEach((p, idx) => {
      p.rank = idx + 1;
      if (room.playgroundMode === 'vault_busters') p.score = Math.max(p.score, p.gems * 10);
      if (room.playgroundMode === 'summit_rush') p.score = Math.max(p.score, p.altitude * 2);
    });

    await db.flushSessionPlayers().catch(() => {});
    await db.batchUpdateSessionPlayers(playersSorted).catch(() => {});
    await db.query(`UPDATE game_sessions SET status = 'finished', ended_at = NOW() WHERE id = $1`, [sessionId]).catch(() => {});

    this.pushFeed(room, '🏆', 'Final results are in!', 'success');
    this.emitSnapshot(room, true);

    setTimeout(() => {
      if (this.rooms.get(sessionId)?.state === 'ended') {
        this.rooms.delete(sessionId);
      }
    }, 60 * 60 * 1000).unref?.();
  }
}

module.exports = new PlaygroundManager();
