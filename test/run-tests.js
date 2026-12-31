const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const db = require('../src/db');
const gameManager = require('../src/gameManager');
const playgroundManager = require('../src/playgroundManager');

const PORT = 5058;
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function req(endpoint, options = {}) {
  const res = await fetch(`${BASE_URL}${endpoint}`, options);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}

function startServerProcess() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['src/index.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, NODE_ENV: 'test', SERVER_PORT: String(PORT), PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let out = '';
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Server startup timeout. Output:\n${out}`));
    }, 35000);

    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (out.includes(`running on port ${PORT}`)) {
        clearTimeout(timeout);
        resolve(child);
      }
    });

    child.stderr.on('data', (chunk) => {
      out += chunk.toString();
    });
  });
}

async function runTests() {
  const ts = Date.now();
  const emailA = `test_a_${ts}@example.com`;
  const emailB = `test_b_${ts}@example.com`;
  const createdQuizIds = [];
  let child;

  try {
    child = await startServerProcess();

    // 1. Health & Unauthenticated checks + Security Headers
    const health = await req('/api/health?db=1');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.status, 'ok');
    assert.strictEqual(health.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(health.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(health.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(health.headers.get('permissions-policy'));

    for (const ep of ['/api/auth/me', '/api/auth/users', '/api/quizzes', '/api/sessions/active', '/api/sessions/history']) {
      const r = await req(ep);
      assert.strictEqual(r.status, 401, `Expected 401 on unauth ${ep}, got ${r.status}`);
    }

    // 2. Superadmin login & direct user creation + password reset + user management
    const saLogin = await req('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: process.env.ADMIN_USERNAME || 'admin',
        password: process.env.ADMIN_PASSWORD || 'admin123'
      })
    });
    assert.strictEqual(saLogin.status, 200);
    assert.strictEqual(saLogin.body.user.role, 'superadmin');
    const saHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${saLogin.body.token}` };

    const createA = await req('/api/auth/users', {
      method: 'POST',
      headers: saHdr,
      body: JSON.stringify({ email: emailA, password: 'Password123!', status: 'approved', admin_nickname: 'AlphaTester' })
    });
    assert.strictEqual(createA.status, 201);
    assert.strictEqual(createA.body.user.admin_nickname, 'AlphaTester');
    const idA = createA.body.user.id;

    // Signup B -> pending -> blocked login -> approve B + set private nickname
    const signupB = await req('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB, password: 'Password123!' })
    });
    assert.strictEqual(signupB.status, 201);
    assert.strictEqual(signupB.body.user.status, 'pending');
    assert.strictEqual(signupB.body.user.admin_nickname, undefined);
    const idB = signupB.body.user.id;

    const nickRes = await req(`/api/auth/users/${idB}/nickname`, {
      method: 'PUT',
      headers: saHdr,
      body: JSON.stringify({ admin_nickname: 'BetaTester' })
    });
    assert.strictEqual(nickRes.status, 200);
    assert.strictEqual(nickRes.body.user.admin_nickname, 'BetaTester');

    const usersList = await req('/api/auth/users', { headers: saHdr });
    assert.strictEqual(usersList.status, 200);
    assert.strictEqual(usersList.body.find(u => u.id === idA)?.admin_nickname, 'AlphaTester');
    assert.strictEqual(usersList.body.find(u => u.id === idB)?.admin_nickname, 'BetaTester');

    const pendingLoginB = await req('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB, password: 'Password123!' })
    });
    assert.strictEqual(pendingLoginB.status, 403);

    const approveB = await req(`/api/auth/users/${idB}/status`, {
      method: 'PUT',
      headers: saHdr,
      body: JSON.stringify({ status: 'approved' })
    });
    assert.strictEqual(approveB.status, 200);

    // 3. User A login & self change-password + RBAC isolation
    const loginA = await req('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailA, password: 'Password123!' })
    });
    assert.strictEqual(loginA.status, 200);
    assert.strictEqual(loginA.body.user.admin_nickname, undefined, 'admin_nickname must never be exposed on regular login');
    const hdrA = { 'Content-Type': 'application/json', Authorization: `Bearer ${loginA.body.token}` };
    const meA = await req('/api/auth/me', { headers: hdrA });
    assert.strictEqual(meA.status, 200);
    assert.strictEqual(meA.body.user.admin_nickname, undefined, 'admin_nickname must never be exposed on /me');
    assert.strictEqual((await req(`/api/auth/users/${idB}/nickname`, { method: 'PUT', headers: hdrA, body: JSON.stringify({ admin_nickname: 'LeakAttempt' }) })).status, 403);

    const chPwd = await req('/api/auth/change-password', {
      method: 'PUT',
      headers: hdrA,
      body: JSON.stringify({ currentPassword: 'Password123!', newPassword: 'NewPassword456!' })
    });
    assert.strictEqual(chPwd.status, 200);
    assert.ok(chPwd.body.token, 'change-password must return a refreshed token for current session');
    // Old token must be instantly revoked (401)
    assert.strictEqual((await req('/api/auth/me', { headers: hdrA })).status, 401);
    const oldHdrA = hdrA;
    hdrA.Authorization = `Bearer ${chPwd.body.token}`;
    assert.strictEqual((await req('/api/auth/me', { headers: hdrA })).status, 200);

    // Standard user blocked from superadmin endpoints
    assert.strictEqual((await req('/api/auth/users', { headers: hdrA })).status, 403);
    assert.strictEqual((await req('/api/sessions/active', { headers: hdrA })).status, 403);

    // 4. Quiz creation (multi-correct + shuffle_options + cover_image) + Duplicate + IDOR check
    const quizCreate = await req('/api/quizzes', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        title: `Test Quiz ${ts}`,
        description: 'Automated test quiz',
        cover_image: 'https://example.com/cover.png',
        shuffle_options: true,
        theme: { preset: 'ocean', cardStyle: 'sharp', fontStyle: 'editorial', backdrop: 'grid', layout: 'list_stack', animation: 'cinematic' },
        questions: [
          {
            question_text: 'Pick even numbers',
            type: 'quiz_4',
            time_limit: 20,
            points: 1000,
            options: [
              { option_text: '2', is_correct: true, color_index: 0 },
              { option_text: '3', is_correct: false, color_index: 1 },
              { option_text: '4', is_correct: true, color_index: 2 },
              { option_text: '5', is_correct: false, color_index: 3 }
            ]
          },
          {
            question_text: 'Zero point slide',
            type: 'quiz_2',
            time_limit: 10,
            points: 0,
            options: [
              { option_text: 'True', is_correct: true, color_index: 1 },
              { option_text: 'False', is_correct: false, color_index: 0 }
            ]
          }
        ]
      })
    });
    assert.strictEqual(quizCreate.status, 201);
    const quizId = quizCreate.body.quiz.id;
    createdQuizIds.push(quizId);
    assert.strictEqual(quizCreate.body.quiz.shuffle_options, true);

    const dupRes = await req(`/api/quizzes/${quizId}/duplicate`, { method: 'POST', headers: hdrA });
    assert.strictEqual(dupRes.status, 201);
    createdQuizIds.push(dupRes.body.quiz.id);

    // User B cannot view, edit, duplicate, delete, or launch User A's quiz
    const loginB = await req('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB, password: 'Password123!' })
    });
    const hdrB = { 'Content-Type': 'application/json', Authorization: `Bearer ${loginB.body.token}` };

    assert.strictEqual((await req(`/api/quizzes/${quizId}`, { headers: hdrB })).status, 404);
    assert.strictEqual((await req(`/api/quizzes/${quizId}`, { method: 'PUT', headers: hdrB, body: JSON.stringify({ title: 'X' }) })).status, 403);
    assert.strictEqual((await req(`/api/quizzes/${quizId}/duplicate`, { method: 'POST', headers: hdrB })).status, 404);
    assert.strictEqual((await req(`/api/quizzes/${quizId}`, { method: 'DELETE', headers: hdrB })).status, 403);
    assert.strictEqual((await req('/api/sessions/launch', { method: 'POST', headers: hdrB, body: JSON.stringify({ quiz_id: quizId }) })).status, 403);

    // 5. Launch session + Pause/Resume + Report Analytics + Pagination
    const launch = await req('/api/sessions/launch', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ quiz_id: quizId })
    });
    assert.strictEqual(launch.status, 200);
    const sessionId = launch.body.session.id;

    // Simulate paused DB session & verify resume endpoint + report endpoint
    await db.query(`UPDATE game_sessions SET status = 'paused', paused_state = '{"pausedFromState":"lobby","currentQIndex":-1}'::jsonb WHERE id = $1`, [sessionId]);
    const resumeDeniedB = await req(`/api/sessions/${sessionId}/resume`, { method: 'POST', headers: hdrB });
    assert.strictEqual(resumeDeniedB.status, 403);

    const resumeOkA = await req(`/api/sessions/${sessionId}/resume`, { method: 'POST', headers: hdrA });
    assert.strictEqual(resumeOkA.status, 200);

    const endOkA = await req(`/api/sessions/${sessionId}/end`, { method: 'POST', headers: hdrA });
    assert.strictEqual(endOkA.status, 200);

    const reportA = await req(`/api/sessions/${sessionId}/report?page=1&limit=25`, { headers: hdrA });
    assert.strictEqual(reportA.status, 200);
    assert.strictEqual(Array.isArray(reportA.body.questionStats), true);
    assert.strictEqual(reportA.body.questionStats.length, 2);
    assert.strictEqual(reportA.body.answersPagination.limit, 25);
    assert.strictEqual((await req(`/api/sessions/${sessionId}/report`, { headers: hdrB })).status, 403);

    // 5b. Privacy of creator_nickname + Self-Paced Challenge Mode (quiz_4 + type_answer + poll + explanation)
    const quizzesAsA = await req('/api/quizzes', { headers: hdrA });
    assert.strictEqual(quizzesAsA.status, 200);
    assert.strictEqual(quizzesAsA.body.find(q => q.id === quizId)?.creator_nickname, undefined, 'non-superadmin must not see creator_nickname');
    const quizzesAsSA = await req('/api/quizzes', { headers: saHdr });
    assert.strictEqual(quizzesAsSA.status, 200);
    assert.strictEqual(quizzesAsSA.body.find(q => q.id === quizId)?.creator_nickname, 'AlphaTester');

    // Super Admin CAN read full quiz questions & per-quiz history, CANNOT modify quiz details/settings/order/launch
    const saViewQuiz = await req(`/api/quizzes/${quizId}`, { headers: saHdr });
    assert.strictEqual(saViewQuiz.status, 200);
    assert.ok(Array.isArray(saViewQuiz.body.questions) && saViewQuiz.body.questions.length === 2);
    assert.strictEqual(saViewQuiz.body.theme?.preset, 'ocean');
    assert.strictEqual(saViewQuiz.body.theme?.animation, 'cinematic');
    assert.strictEqual(saViewQuiz.body.theme?.layout, 'list_stack');
    assert.strictEqual(saViewQuiz.body.creator_nickname, 'AlphaTester');
    const saQuizHistory = await req(`/api/sessions/history?quiz_id=${quizId}`, { headers: saHdr });
    assert.strictEqual(saQuizHistory.status, 200);
    assert.ok(Array.isArray(saQuizHistory.body) && saQuizHistory.body.length >= 1 && saQuizHistory.body.every(h => h.quiz_id === quizId), 'Super Admin must see filtered history for the requested quiz');
    assert.strictEqual((await req(`/api/quizzes/${quizId}`, { method: 'PUT', headers: saHdr, body: JSON.stringify({ title: 'Blocked', questions: [] }) })).status, 403);
    assert.strictEqual((await req('/api/sessions/launch', { method: 'POST', headers: saHdr, body: JSON.stringify({ quiz_id: quizId }) })).status, 403);

    const spQuizCreate = await req('/api/quizzes', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        title: `SelfPaced Quiz ${ts}`,
        description: 'Tests type_answer, poll, explanation, and self_paced flow',
        shuffle_questions: false,
        shuffle_options: false,
        questions: [
          {
            question_text: 'Capital of France?',
            type: 'type_answer',
            time_limit: 20,
            points: 1000,
            explanation: 'Paris has been the capital of France since 987.',
            options: [{ option_text: 'Paris', is_correct: true, color_index: 0 }]
          },
          {
            question_text: 'Favorite pet?',
            type: 'poll',
            time_limit: 15,
            points: 0,
            options: [
              { option_text: 'Cats', is_correct: false, color_index: 0 },
              { option_text: 'Dogs', is_correct: false, color_index: 1 }
            ]
          }
        ]
      })
    });
    assert.strictEqual(spQuizCreate.status, 201);
    const spQuizId = spQuizCreate.body.quiz.id;
    createdQuizIds.push(spQuizId);

    const spLaunch = await req('/api/sessions/launch', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ quiz_id: spQuizId, mode: 'self_paced' })
    });
    assert.strictEqual(spLaunch.status, 200);
    assert.strictEqual(spLaunch.body.session.mode, 'self_paced');
    const spSessId = spLaunch.body.session.id;
    const spPin = spLaunch.body.session.pin;

    const pinCheck = await req(`/api/sessions/pin/${spPin}`);
    assert.strictEqual(pinCheck.status, 200);
    assert.strictEqual(pinCheck.body.session.mode, 'self_paced');

    const spJoin = await req(`/api/sessions/${spSessId}/self-paced/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'SoloRunner', avatar: '🚀' })
    });
    assert.strictEqual(spJoin.status, 200);
    const spPlayer = spJoin.body.player;
    assert.strictEqual(spPlayer.avatar, '🚀');
    assert.strictEqual(spJoin.body.questions.length, 2);
    assert.strictEqual(spJoin.body.questions[0].options.length, 0, 'type_answer must not leak accepted answers on join');

    const qType = spJoin.body.questions[0];
    const qPoll = spJoin.body.questions[1];

    // Self-Paced Power-Up check: 50/50 invalid on type_answer -> 400, double_points -> 200 and doubles score!
    const badSpPu = await req(`/api/sessions/${spSessId}/self-paced/powerup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: spPlayer.id, reconnectToken: spPlayer.reconnectToken, questionId: qType.id, type: 'fifty_fifty' })
    });
    assert.strictEqual(badSpPu.status, 400);

    const goodSpPu = await req(`/api/sessions/${spSessId}/self-paced/powerup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: spPlayer.id, reconnectToken: spPlayer.reconnectToken, questionId: qType.id, type: 'double_points' })
    });
    assert.strictEqual(goodSpPu.status, 200);
    assert.strictEqual(goodSpPu.body.powerUps.double_points, 0);
    assert.strictEqual(goodSpPu.body.activePowerUps.double_points, true);

    const ansType = await req(`/api/sessions/${spSessId}/self-paced/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: spPlayer.id,
        reconnectToken: spPlayer.reconnectToken,
        questionId: qType.id,
        answerText: '  paris  ',
        timeTakenMs: 1200
      })
    });
    assert.strictEqual(ansType.status, 200);
    assert.strictEqual(ansType.body.isCorrect, true);
    assert.strictEqual(ansType.body.doubleUsed, true);
    assert.strictEqual(ansType.body.explanation, 'Paris has been the capital of France since 987.');
    assert.ok(ansType.body.pointsAwarded > 1500, '2x power-up should double points (> 1500)');

    const dupAns = await req(`/api/sessions/${spSessId}/self-paced/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: spPlayer.id,
        reconnectToken: spPlayer.reconnectToken,
        questionId: qType.id,
        answerText: 'Paris',
        timeTakenMs: 500
      })
    });
    assert.strictEqual(dupAns.status, 409);

    const [race1, race2] = await Promise.all([
      req(`/api/sessions/${spSessId}/self-paced/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: spPlayer.id, reconnectToken: spPlayer.reconnectToken, questionId: qPoll.id, optionId: qPoll.options[0].id, timeTakenMs: 1000 })
      }),
      req(`/api/sessions/${spSessId}/self-paced/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: spPlayer.id, reconnectToken: spPlayer.reconnectToken, questionId: qPoll.id, optionId: qPoll.options[0].id, timeTakenMs: 1000 })
      })
    ]);
    const raceStatuses = [race1.status, race2.status].sort();
    assert.deepStrictEqual(raceStatuses, [200, 409], 'Parallel duplicate answers must produce exactly one 200 and one 409');
    const ansPoll = race1.status === 200 ? race1 : race2;
    assert.strictEqual(ansPoll.body.isPoll, true);

    const spLb = await req(`/api/sessions/${spSessId}/self-paced/leaderboard?playerId=${spPlayer.id}`);
    assert.strictEqual(spLb.status, 200);
    assert.strictEqual(spLb.body.leaderboard.length, 1);
    assert.strictEqual(spLb.body.leaderboard[0].avatar, '🚀');

    const spHostStatus = await req(`/api/sessions/${spSessId}/self-paced/host-status`, { headers: hdrA });
    assert.strictEqual(spHostStatus.status, 200);
    assert.strictEqual(spHostStatus.body.players.length, 1);
    assert.strictEqual(spHostStatus.body.players[0].answered_count, 2);

    assert.strictEqual((await req(`/api/sessions/${spSessId}/end`, { method: 'POST', headers: hdrA })).status, 200);

    // 6. GameManager full state-machine checks (startQuiz -> intro -> question -> submitAnswer -> result -> leaderboard -> nextQuestion -> stopQuizEarly)
    const origQueueAnswer = db.queueAnswer;
    db.queueAnswer = () => {};
    const emittedEvents = [];
    const mockPlayerSock = {
      id: 's1',
      join: () => {},
      leave: () => {},
      emit: (ev, data) => emittedEvents.push({ target: 'player', ev, data })
    };
    const mockIO = {
      to: (room) => ({ emit: (ev, data) => emittedEvents.push({ target: room, ev, data }) }),
      sockets: { sockets: new Map([['s1', mockPlayerSock]]) }
    };
    gameManager.setIO(mockIO);
    const gmGame = gameManager.createGame(sessionId, {
      pin: '112233',
      quiz: { title: 'GM Test', shuffle_options: false, shuffle_questions: false },
      questions: [
        {
          id: 'q1',
          type: 'quiz_4',
          question_text: 'Q1',
          time_limit: 20,
          points: 1000,
          options: [
            { id: 'o1', option_text: 'A', is_correct: true, color_index: 0 },
            { id: 'o2', option_text: 'B', is_correct: false, color_index: 1 },
            { id: 'o8', option_text: 'C', is_correct: false, color_index: 2 },
            { id: 'o9', option_text: 'D', is_correct: false, color_index: 3 }
          ]
        },
        { id: 'q2', type: 'quiz_2', question_text: 'Q2', time_limit: 20, points: 1000, options: [{ id: 'o3', option_text: 'C', is_correct: true, color_index: 0 }, { id: 'o4', option_text: 'D', is_correct: false, color_index: 1 }] },
        { id: 'q3', type: 'type_answer', question_text: 'Q3 Type', time_limit: 20, points: 1000, explanation: 'Capital of France', options: [{ id: 'o5', option_text: 'Paris', is_correct: true, color_index: 0 }] },
        { id: 'q4', type: 'poll', question_text: 'Q4 Poll', time_limit: 20, points: 0, options: [{ id: 'o6', option_text: 'Yes', is_correct: false, color_index: 0 }, { id: 'o7', option_text: 'No', is_correct: false, color_index: 1 }] }
      ]
    });
    assert.strictEqual(gmGame.isLocked, false);

    // Player joins BEFORE lock (unlocked lobby) and gets reconnectToken + avatar
    const join1 = await gameManager.addPlayer(sessionId, mockPlayerSock, 'Alice', null, null, '🦁');
    assert.strictEqual(join1.success, true);
    assert.strictEqual(join1.player.avatar, '🦁');
    assert.ok(join1.player.reconnectToken, 'reconnectToken must be returned on join');
    const pObj = gmGame.players.get(join1.player.id);
    db.removeQueuedSessionPlayer(join1.player.id);

    // Interactive Lobby: toggleReady + triggerReaction
    emittedEvents.length = 0;
    const readyRes = gameManager.toggleReady(sessionId, join1.player.id);
    assert.strictEqual(readyRes.success, true);
    assert.strictEqual(readyRes.ready, true);
    assert.strictEqual(readyRes.readyCount, 1);

    assert.strictEqual(gameManager.triggerReaction(sessionId, join1.player.id, 'bad').success, false);
    const reactRes = gameManager.triggerReaction(sessionId, join1.player.id, '🔥');
    assert.strictEqual(reactRes.success, true);
    assert.ok(emittedEvents.some(e => e.ev === 'live-reaction' && e.data.emoji === '🔥'));

    // Start quiz WITHOUT locking lobby -> must enter Q1 'intro', then launchQuestion -> 'question'
    await gameManager.startQuiz(sessionId);
    assert.strictEqual(gmGame.state, 'intro', 'startQuiz must move state to intro');
    assert.strictEqual(gmGame.currentQIndex, 0, 'startQuiz must set currentQIndex to 0');
    assert.ok(emittedEvents.some(e => e.ev === 'question-intro' && e.data.questionIndex === 0), 'must emit question-intro for Q1');

    gameManager.launchQuestion(sessionId);
    assert.strictEqual(gmGame.state, 'question', 'launchQuestion must move state to question');
    assert.ok(emittedEvents.some(e => e.ev === 'question-start' && e.data.questionIndex === 0), 'must emit question-start for Q1');

    // Use 50/50 power-up during Q1 -> must eliminate 2 wrong options and NEVER eliminate 'o1'
    emittedEvents.length = 0;
    const fiftyRes = gameManager.usePowerUp(sessionId, join1.player.id, 'fifty_fifty');
    assert.strictEqual(fiftyRes.success, true);
    assert.strictEqual(fiftyRes.eliminatedOptionIds.length, 2);
    assert.ok(!fiftyRes.eliminatedOptionIds.includes('o1'), '50/50 must never eliminate correct option');
    assert.strictEqual(fiftyRes.powerUps.fifty_fifty, 0);
    assert.ok(emittedEvents.some(e => e.ev === 'powerup-used' && e.data.type === 'fifty_fifty'));

    // Player answers Q1 -> auto finishes question since 1/1 answered -> result with fastestCorrect & accuracyPct
    emittedEvents.length = 0;
    pObj.currentAnswer = { optionId: 'o1', isCorrect: true, timeTakenMs: 1000, pointsAwarded: 950 };
    pObj.score = 950;
    pObj.streak = 1;
    await gameManager.finishQuestion(sessionId);
    assert.strictEqual(gmGame.state, 'result');
    const q1ResEvt = emittedEvents.find(e => e.ev === 'question-result');
    assert.ok(q1ResEvt && q1ResEvt.data.accuracyPct === 100 && q1ResEvt.data.fastestCorrect?.id === join1.player.id);

    // Host shows leaderboard -> participant receives leaderboard + myRank
    emittedEvents.length = 0;
    gameManager.showLeaderboard(sessionId);
    assert.strictEqual(gmGame.state, 'leaderboard');
    const lbPlayerEvt = emittedEvents.find(e => e.target === 'player' && e.ev === 'show-leaderboard');
    assert.ok(lbPlayerEvt && lbPlayerEvt.data.myRank && lbPlayerEvt.data.myRank.rank === 1, 'participant must receive myRank on leaderboard');

    // Lock lobby: new user is blocked, wrong reconnectToken is blocked, SAME playerId + reconnectToken CAN reconnect
    emittedEvents.length = 0;
    const lockRes = gameManager.toggleLock(sessionId);
    assert.strictEqual(lockRes.isLocked, true);
    assert.ok(emittedEvents.some(e => e.ev === 'lobby-lock-update' && e.data.sessionId === sessionId), 'toggleLock must include sessionId');
    const blockedJoin = await gameManager.addPlayer(sessionId, { id: 's2', join: () => {} }, 'LateUser', null, null);
    assert.strictEqual(blockedJoin.success, false);
    const badTokenRejoin = await gameManager.addPlayer(sessionId, { id: 's3', join: () => {} }, 'Alice', join1.player.id, 'wrong-token');
    assert.strictEqual(badTokenRejoin.success, false);
    const validRejoin = await gameManager.addPlayer(sessionId, mockPlayerSock, 'Alice', join1.player.id, join1.player.reconnectToken);
    assert.strictEqual(validRejoin.success, true);
    assert.strictEqual(validRejoin.player.id, join1.player.id);
    assert.strictEqual(validRejoin.isLastQuestion, false);

    // Move to Q2 and simulate missing Q2 (currentAnswer === null) -> streak resets to 0 while score stays 950
    gameManager.nextQuestion(sessionId);
    assert.strictEqual(gmGame.state, 'intro');
    assert.strictEqual(gmGame.currentQIndex, 1);
    // Double nextQuestion during intro must be ignored
    gameManager.nextQuestion(sessionId);
    assert.strictEqual(gmGame.currentQIndex, 1);
    gameManager.launchQuestion(sessionId);
    assert.strictEqual(gmGame.state, 'question');
    pObj.currentAnswer = null;
    await gameManager.finishQuestion(sessionId);
    assert.strictEqual(pObj.streak, 0, 'Missed question must reset streak to 0');
    assert.strictEqual(pObj.score, 950, 'Missed question must preserve prior score');

    // Q3: type_answer + 2x double_points power-up
    emittedEvents.length = 0;
    gameManager.nextQuestion(sessionId);
    gameManager.launchQuestion(sessionId);
    const q3Start = emittedEvents.find(e => e.ev === 'question-start');
    assert.ok(q3Start && Array.isArray(q3Start.data.options) && q3Start.data.options.length === 0, 'type_answer must hide options during active question');
    const dblRes = gameManager.usePowerUp(sessionId, join1.player.id, 'double_points');
    assert.strictEqual(dblRes.success, true);
    emittedEvents.length = 0;
    const typeSubmit = await gameManager.submitAnswer(sessionId, join1.player.id, { answerText: '  PARIZ  ', wagerTier: 'confident' });
    assert.strictEqual(typeSubmit.success, true);
    await new Promise(r => setTimeout(r, 80));
    const q3ResEvt = emittedEvents.find(e => e.ev === 'question-result');
    assert.ok(q3ResEvt && Array.isArray(q3ResEvt.data.textCloud) && q3ResEvt.data.textCloud.length === 1 && q3ResEvt.data.responseSpeedBuckets, 'type_answer result must include textCloud and responseSpeedBuckets');
    const q3PlayerRes = emittedEvents.find(e => e.ev === 'player-question-result');
    assert.ok(q3PlayerRes && q3PlayerRes.data.isCorrect === true && q3PlayerRes.data.closeMatch === true && q3PlayerRes.data.doubleUsed === true && q3PlayerRes.data.pointsAwarded > 2000 && q3PlayerRes.data.explanation === 'Capital of France');

    // Unit checks for multi_select, ordering, scrambleOrderingOptions & wager clamping
    const { gradeAnswer, applyWager, scrambleOrderingOptions } = require('../src/utils/grading');
    const msQ = { type: 'multi_select', options: [{ id: 'a', option_text: '2', is_correct: true }, { id: 'b', option_text: '3', is_correct: false }, { id: 'c', option_text: '4', is_correct: true }] };
    assert.strictEqual(gradeAnswer(msQ, { optionIds: ['a', 'c'] }).isCorrect, true);
    assert.strictEqual(gradeAnswer(msQ, { optionIds: ['a'] }).creditFactor, 0.5);
    const ordQ = { type: 'ordering', options: [{ id: 's1', option_text: '1st', color_index: 0 }, { id: 's2', option_text: '2nd', color_index: 1 }, { id: 's3', option_text: '3rd', color_index: 2 }] };
    const scr = scrambleOrderingOptions(ordQ.options);
    assert.ok(scr.length === 3 && scr[0].color_index === undefined, 'scrambleOrderingOptions must not leak color_index');
    assert.strictEqual(gradeAnswer(ordQ, { orderedIds: ['s1', 's2', 's3'] }).isCorrect, true);
    assert.strictEqual(gradeAnswer(ordQ, { orderedIds: ['s1', 's3', 's2'] }).creditFactor, 0.33);
    assert.strictEqual(applyWager(0, false, false, 'all_in', 120).wagerPenalty, 120, 'all_in miss penalty must clamp at current score');

    // Q4: poll (no points, marked isPoll)
    emittedEvents.length = 0;
    gameManager.nextQuestion(sessionId);
    gameManager.launchQuestion(sessionId);
    const pollSubmit = await gameManager.submitAnswer(sessionId, join1.player.id, { optionId: 'o6' });
    assert.strictEqual(pollSubmit.success, true);
    await new Promise(r => setTimeout(r, 80));
    const q4PlayerRes = emittedEvents.find(e => e.ev === 'player-question-result');
    assert.ok(q4PlayerRes && q4PlayerRes.data.isPoll === true && q4PlayerRes.data.pointsAwarded === 0);

    db.queueAnswer = origQueueAnswer;

    // Final leaderboard + podium includes full leaderboard array
    emittedEvents.length = 0;
    gameManager.showLeaderboard(sessionId);
    assert.strictEqual(gmGame.state, 'leaderboard');
    await gameManager.showPodium(sessionId);
    assert.strictEqual(gmGame.state, 'podium');
    const podiumEvt = emittedEvents.find(e => e.ev === 'game-podium');
    assert.ok(podiumEvt && Array.isArray(podiumEvt.data.leaderboard) && podiumEvt.data.leaderboard.length === 1 && podiumEvt.data.leaderboard[0].avatar === '🦁', 'game-podium must include full final leaderboard with avatars');

    gameManager.closePodium(sessionId);
    assert.strictEqual(gameManager.getGame(sessionId), undefined, 'closePodium must remove finished game');

    // 6b. Playground Module — HTTP launch + PIN lookup + all 5 arcade modes unit verification
    const pgLaunch = await req('/api/sessions/launch', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ quiz_id: quizId, mode: 'playground', settings: { playgroundMode: 'tug_of_war', durationSec: 180 } })
    });
    assert.strictEqual(pgLaunch.status, 200);
    assert.strictEqual(pgLaunch.body.session.mode, 'playground');
    assert.strictEqual(pgLaunch.body.session.playgroundMode, 'tug_of_war');
    const pgPinRes = await req(`/api/sessions/pin/${pgLaunch.body.session.pin}`);
    assert.strictEqual(pgPinRes.status, 200);
    assert.strictEqual(pgPinRes.body.session.mode, 'playground');
    assert.strictEqual((await req(`/api/sessions/${pgLaunch.body.session.id}/end`, { method: 'POST', headers: hdrA })).status, 200);

    const pgQs = [
      { id: 'pq1', type: 'quiz_4', question_text: '2+2?', time_limit: 20, points: 1000, options: [{ id: 'po1', option_text: '4', is_correct: true, color_index: 0 }, { id: 'po2', option_text: '3', is_correct: false, color_index: 1 }, { id: 'po3', option_text: '5', is_correct: false, color_index: 2 }, { id: 'po4', option_text: '6', is_correct: false, color_index: 3 }] }
    ];
    const origQueuePlayer = db.queueSessionPlayer;
    db.queueSessionPlayer = () => {};
    playgroundManager.setIO({ to: () => ({ emit: () => {} }), sockets: { sockets: new Map() } });

    // Tug of War
    const tow = playgroundManager.createRoom('pg-tow', { pin: '700001', quiz: { title: 'TOW' }, questions: pgQs, settings: { playgroundMode: 'tug_of_war', durationSec: 120 } });
    const tp1 = playgroundManager.addPlayer('pg-tow', { id: 'ts1', join: () => {} }, 'RedP', null, null, '🔥');
    const tp2 = playgroundManager.addPlayer('pg-tow', { id: 'ts2', join: () => {} }, 'TealP', null, null, '🚀');
    assert.notStrictEqual(tp1.player.teamId, tp2.player.teamId, 'Players should balance across teams');
    await playgroundManager.hostAction('pg-tow', 'start');
    const towAns = playgroundManager.playerAnswer('pg-tow', tp1.player.id, { optionId: 'po1' });
    assert.strictEqual(towAns.isCorrect, true);
    assert.ok(tow.ropePosition < 0, 'Team 0 right answer must pull rope left');
    const spamAns = playgroundManager.playerAnswer('pg-tow', tp1.player.id, { optionId: 'po1' });
    assert.strictEqual(spamAns.success, false, 'Rapid-fire Playground answers must be rate-limited');
    playgroundManager.clearRoomTimer('pg-tow');

    // Vault Busters
    playgroundManager.createRoom('pg-vb', { pin: '700002', quiz: { title: 'VB' }, questions: pgQs, settings: { playgroundMode: 'vault_busters' } });
    const vp1 = playgroundManager.addPlayer('pg-vb', { id: 'vs1', join: () => {} }, 'Raider', null, null, '🦊');
    const vp2 = playgroundManager.addPlayer('pg-vb', { id: 'vs2', join: () => {} }, 'Target', null, null, '🐼');
    await playgroundManager.hostAction('pg-vb', 'start');
    const vbAns = playgroundManager.playerAnswer('pg-vb', vp1.player.id, { optionId: 'po1' });
    assert.strictEqual(vbAns.modeGain?.unlockVaultAction, true);
    const raid = playgroundManager.playerAction('pg-vb', vp1.player.id, 'vault_raid', { targetPlayerId: vp2.player.id });
    assert.strictEqual(raid.success, true);
    assert.ok(raid.stolen > 0, 'Unshielded raid must steal gems');
    playgroundManager.clearRoomTimer('pg-vb');

    // Summit Rush
    playgroundManager.createRoom('pg-sr', { pin: '700003', quiz: { title: 'SR' }, questions: pgQs, settings: { playgroundMode: 'summit_rush' } });
    const sp1 = playgroundManager.addPlayer('pg-sr', { id: 'ss1', join: () => {} }, 'Climber', null, null, '🦁');
    await playgroundManager.hostAction('pg-sr', 'start');
    const srAns = playgroundManager.playerAnswer('pg-sr', sp1.player.id, { optionId: 'po1' });
    assert.ok(srAns.player.altitude > 0);
    playgroundManager.clearRoomTimer('pg-sr');

    // Spell Arena
    playgroundManager.createRoom('pg-sa', { pin: '700004', quiz: { title: 'SA' }, questions: pgQs, settings: { playgroundMode: 'spell_arena' } });
    const ap1 = playgroundManager.addPlayer('pg-sa', { id: 'as1', join: () => {} }, 'Caster', null, null, '⚡');
    const ap2 = playgroundManager.addPlayer('pg-sa', { id: 'as2', join: () => {} }, 'Rival', null, null, '🦉');
    await playgroundManager.hostAction('pg-sa', 'start');
    playgroundManager.playerAnswer('pg-sa', ap1.player.id, { optionId: 'po1' });
    const frz = playgroundManager.playerAction('pg-sa', ap1.player.id, 'spell_freeze', { targetPlayerId: ap2.player.id });
    assert.strictEqual(frz.success, true);
    const blockedAns = playgroundManager.playerAnswer('pg-sa', ap2.player.id, { optionId: 'po1' });
    assert.strictEqual(blockedAns.success, false, 'Frozen rival must be blocked from answering');
    playgroundManager.clearRoomTimer('pg-sa');

    // Tile Board Battle
    const bb = playgroundManager.createRoom('pg-bb', { pin: '700005', quiz: { title: 'BB' }, questions: pgQs, settings: { playgroundMode: 'board_battle', teamCount: 2 } });
    await playgroundManager.hostAction('pg-bb', 'start');
    await playgroundManager.hostAction('pg-bb', 'board_pick_tile', { tileIndex: 0 });
    assert.strictEqual(bb.activeTileIndex, 0);
    await playgroundManager.hostAction('pg-bb', 'board_reveal');
    assert.strictEqual(bb.boardRevealed, true);
    await playgroundManager.hostAction('pg-bb', 'board_award', { correct: true });
    assert.ok(bb.teams[0].score > 0);
    playgroundManager.clearRoomTimer('pg-bb');

    // Clean up temporary playground memory rooms
    db.queueSessionPlayer = origQueuePlayer;
    ['pg-tow', 'pg-vb', 'pg-sr', 'pg-sa', 'pg-bb'].forEach((k) => playgroundManager.rooms.delete(k));

    // 6c. AI Generator engine unit checks & Super Admin 403 guards
    const { extractJsonPayload, normalizeGeneratedQuestion } = require('../src/utils/aiGenerator');
    const extracted = extractJsonPayload('```json\n[{"question_text":"Hi?","options":[{"option_text":"A","is_correct":true},]},]\n```');
    assert.ok(Array.isArray(extracted) && extracted.length === 1, 'extractJsonPayload must strip fences and trailing commas');
    const normMs = normalizeGeneratedQuestion({
      question_text: 'Pick primes',
      type: 'multi_select',
      options: [{ option_text: '2', is_correct: true }, { option_text: '4', is_correct: false }, { option_text: '3', is_correct: false }, { option_text: '6', is_correct: false }]
    });
    assert.ok(normMs && normMs.options.filter(o => o.is_correct).length >= 2, 'multi_select sanitizer must ensure >= 2 correct choices');
    const normOrd = normalizeGeneratedQuestion({
      question_text: 'Order steps',
      type: 'ordering',
      options: ['Plan', 'Build', 'Test', 'Ship']
    });
    assert.ok(normOrd && normOrd.options.length === 4 && normOrd.options[3].color_index === 3, 'ordering sanitizer must preserve canonical color_index 0..3');
    const normTf = normalizeGeneratedQuestion({
      question_text: 'Earth orbits Sun?',
      type: 'quiz_2',
      options: [{ option_text: 'True', is_correct: true }, { option_text: 'False', is_correct: false }]
    });
    assert.strictEqual(normTf.options.length, 2);
    const normPoll = normalizeGeneratedQuestion({
      question_text: 'Favorite IDE?',
      type: 'poll',
      options: ['VS Code', 'Neovim', 'IntelliJ', 'Zed']
    });
    assert.ok(normPoll && normPoll.points === 0 && normPoll.options.every(o => !o.is_correct));
    assert.strictEqual((await req('/api/quizzes/generate-ai', { method: 'POST', headers: saHdr, body: JSON.stringify({ topic: 'Math' }) })).status, 403);
    assert.strictEqual((await req('/api/quizzes/ai-enhance', { method: 'POST', headers: saHdr, body: JSON.stringify({ mode: 'explanation' }) })).status, 403);

    // 6d. URL scheme sanitization, score/timer bounds clamping & JWT revocation on password reset
    const secQuiz = await req('/api/quizzes', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        title: `SecTest ${ts}`,
        cover_image: 'javascript:alert(1)',
        questions: [{ question_text: 'Safe?', type: 'quiz_2', time_limit: 9999, points: 9999999, media_url: 'data:text/html,<script>', options: [{ option_text: 'True', is_correct: true }, { option_text: 'False', is_correct: false }] }]
      })
    });
    assert.strictEqual(secQuiz.status, 201);
    createdQuizIds.push(secQuiz.body.quiz.id);
    const secDetails = await req(`/api/quizzes/${secQuiz.body.quiz.id}`, { headers: hdrA });
    assert.strictEqual(secDetails.body.cover_image, '', 'javascript: cover_image must be stripped');
    assert.strictEqual(secDetails.body.questions[0].media_url, '', 'data: media_url must be stripped');
    assert.strictEqual(secDetails.body.questions[0].points, 10000, 'points must be capped at 10000');
    assert.strictEqual(secDetails.body.questions[0].time_limit, 300, 'time_limit must be capped at 300');

    const resetA = await req(`/api/auth/users/${idA}/password`, {
      method: 'PUT',
      headers: saHdr,
      body: JSON.stringify({ newPassword: 'NewSecurePassword99!' })
    });
    assert.strictEqual(resetA.status, 200);
    assert.strictEqual((await req('/api/quizzes', { headers: hdrA })).status, 401, 'Old JWT must be revoked immediately after password reset');

    // 7. Superadmin deletes user A and user B
    assert.strictEqual((await req(`/api/auth/users/${idA}`, { method: 'DELETE', headers: saHdr })).status, 200);
    assert.strictEqual((await req(`/api/auth/users/${idB}`, { method: 'DELETE', headers: saHdr })).status, 200);
    assert.strictEqual((await req('/api/quizzes', { headers: hdrA })).status, 401);

    console.log('ALL_AUTOMATED_TESTS_PASSED');
  } finally {
    for (const qId of createdQuizIds) {
      await db.query('DELETE FROM quizzes WHERE id = $1', [qId]).catch(() => {});
    }
    await db.query('DELETE FROM users WHERE email IN ($1, $2)', [emailA, emailB]).catch(() => {});
    await db.pool.end().catch(() => {});
    if (child) child.kill('SIGTERM');
  }
}

runTests().catch((err) => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
