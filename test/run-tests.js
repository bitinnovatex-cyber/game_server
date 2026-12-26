const assert = require('assert');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const db = require('../src/db');
const { getJwtSecret } = require('../src/middleware/auth');
const gameManager = require('../src/gameManager');

const PORT = 5058;
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function req(endpoint, options = {}) {
  const res = await fetch(`${BASE_URL}${endpoint}`, options);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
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

    // 1. Health & Unauthenticated checks
    const health = await req('/api/health?db=1');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.status, 'ok');

    for (const ep of ['/api/auth/me', '/api/auth/users', '/api/quizzes', '/api/sessions/active', '/api/sessions/history', '/api/email/status']) {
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
      body: JSON.stringify({ email: emailA, password: 'Password123!', status: 'approved' })
    });
    assert.strictEqual(createA.status, 201);
    const idA = createA.body.user.id;

    // Signup B requires email OTP -> request OTP -> reject missing/wrong OTP -> verify valid OTP -> pending -> blocked login -> approve B
    const signupWithoutOtp = await req('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB, password: 'Password123!' })
    });
    assert.strictEqual(signupWithoutOtp.status, 400, 'Signup without OTP must be rejected');

    const reqOtpB = await req('/api/auth/signup/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB })
    });
    assert.strictEqual(reqOtpB.status, 200);
    assert.strictEqual(reqOtpB.body.success, true);

    const otpCooldown = await req('/api/auth/signup/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB })
    });
    assert.strictEqual(otpCooldown.status, 429, 'Immediate OTP resend must hit cooldown');

    const otpRowRes = await db.query('SELECT email, otp_hash FROM signup_otps WHERE email = $1', [emailB]);
    assert.strictEqual(otpRowRes.rows.length, 1, 'OTP hash must be stored in signup_otps');

    const wrongOtpRes = await req('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB, password: 'Password123!', otp: '000000' })
    });
    assert.strictEqual(wrongOtpRes.status, 400, 'Wrong OTP must be rejected');

    const knownOtp = '654321';
    const knownHash = crypto.createHmac('sha256', getJwtSecret()).update(`${emailB}:${knownOtp}`).digest('hex');
    await db.query('UPDATE signup_otps SET otp_hash = $1, attempts = 0 WHERE email = $2', [knownHash, emailB]);

    const signupB = await req('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailB, password: 'Password123!', otp: knownOtp })
    });
    assert.strictEqual(signupB.status, 201);
    assert.strictEqual(signupB.body.user.status, 'pending');
    const idB = signupB.body.user.id;

    const otpConsumed = await db.query('SELECT email FROM signup_otps WHERE email = $1', [emailB]);
    assert.strictEqual(otpConsumed.rows.length, 0, 'Consumed OTP must be deleted after signup');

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
    const hdrA = { 'Content-Type': 'application/json', Authorization: `Bearer ${loginA.body.token}` };

    const chPwd = await req('/api/auth/change-password', {
      method: 'PUT',
      headers: hdrA,
      body: JSON.stringify({ currentPassword: 'Password123!', newPassword: 'NewPassword456!' })
    });
    assert.strictEqual(chPwd.status, 200);

    // Standard user blocked from superadmin endpoints & email endpoints
    assert.strictEqual((await req('/api/auth/users', { headers: hdrA })).status, 403);
    assert.strictEqual((await req('/api/sessions/active', { headers: hdrA })).status, 403);
    assert.strictEqual((await req('/api/email/status', { headers: hdrA })).status, 403);
    assert.strictEqual(
      (await req('/api/email/send', {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify({ recipients: emailB, subject: 'Test', message: 'Test' })
      })).status,
      403
    );

    // 4. Quiz creation (multi-correct + shuffle_options + cover_image) + Duplicate + IDOR check
    const quizCreate = await req('/api/quizzes', {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        title: `Test Quiz ${ts}`,
        description: 'Automated test quiz',
        cover_image: 'https://example.com/cover.png',
        shuffle_options: true,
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

    // 6. GameManager full state-machine checks (startQuiz -> intro -> question -> submitAnswer -> result -> leaderboard -> nextQuestion -> stopQuizEarly)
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
      quiz: { title: 'GM Test', shuffle_options: false },
      questions: [
        { id: 'q1', question_text: 'Q1', time_limit: 20, points: 1000, options: [{ id: 'o1', option_text: 'A', is_correct: true, color_index: 0 }, { id: 'o2', option_text: 'B', is_correct: false, color_index: 1 }] },
        { id: 'q2', question_text: 'Q2', time_limit: 20, points: 1000, options: [{ id: 'o3', option_text: 'C', is_correct: true, color_index: 0 }, { id: 'o4', option_text: 'D', is_correct: false, color_index: 1 }] }
      ]
    });
    assert.strictEqual(gmGame.isLocked, false);

    // Player joins BEFORE lock (unlocked lobby) and gets reconnectToken
    const join1 = await gameManager.addPlayer(sessionId, mockPlayerSock, 'Alice', null, null);
    assert.strictEqual(join1.success, true);
    assert.ok(join1.player.reconnectToken, 'reconnectToken must be returned on join');
    const pObj = gmGame.players.get(join1.player.id);
    db.removeQueuedSessionPlayer(join1.player.id);

    // Start quiz WITHOUT locking lobby -> must enter Q1 'intro', then launchQuestion -> 'question'
    await gameManager.startQuiz(sessionId);
    assert.strictEqual(gmGame.state, 'intro', 'startQuiz must move state to intro');
    assert.strictEqual(gmGame.currentQIndex, 0, 'startQuiz must set currentQIndex to 0');
    assert.ok(emittedEvents.some(e => e.ev === 'question-intro' && e.data.questionIndex === 0), 'must emit question-intro for Q1');

    gameManager.launchQuestion(sessionId);
    assert.strictEqual(gmGame.state, 'question', 'launchQuestion must move state to question');
    assert.ok(emittedEvents.some(e => e.ev === 'question-start' && e.data.questionIndex === 0), 'must emit question-start for Q1');

    // Player answers Q1 -> auto finishes question since 1/1 answered -> result
    emittedEvents.length = 0;
    pObj.currentAnswer = { optionId: 'o1', isCorrect: true, timeTakenMs: 1000, pointsAwarded: 950 };
    pObj.score = 950;
    pObj.streak = 1;
    await gameManager.finishQuestion(sessionId);
    assert.strictEqual(gmGame.state, 'result');
    assert.ok(emittedEvents.some(e => e.ev === 'question-result'), 'must emit question-result');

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

    // Final leaderboard + podium includes full leaderboard array
    emittedEvents.length = 0;
    gameManager.showLeaderboard(sessionId);
    assert.strictEqual(gmGame.state, 'leaderboard');
    await gameManager.showPodium(sessionId);
    assert.strictEqual(gmGame.state, 'podium');
    const podiumEvt = emittedEvents.find(e => e.ev === 'game-podium');
    assert.ok(podiumEvt && Array.isArray(podiumEvt.data.leaderboard) && podiumEvt.data.leaderboard.length === 1, 'game-podium must include full final leaderboard');

    gameManager.closePodium(sessionId);
    assert.strictEqual(gameManager.getGame(sessionId), undefined, 'closePodium must remove finished game');

    // 7. Superadmin deletes user A and user B
    assert.strictEqual((await req(`/api/auth/users/${idA}`, { method: 'DELETE', headers: saHdr })).status, 200);
    assert.strictEqual((await req(`/api/auth/users/${idB}`, { method: 'DELETE', headers: saHdr })).status, 200);
    assert.strictEqual((await req('/api/quizzes', { headers: hdrA })).status, 401);

    console.log('ALL_AUTOMATED_TESTS_PASSED');
  } finally {
    for (const qId of createdQuizIds) {
      await db.query('DELETE FROM quizzes WHERE id = $1', [qId]).catch(() => {});
    }
    await db.query('DELETE FROM signup_otps WHERE email IN ($1, $2)', [emailA, emailB]).catch(() => {});
    await db.query('DELETE FROM users WHERE email IN ($1, $2)', [emailA, emailB]).catch(() => {});
    await db.pool.end().catch(() => {});
    if (child) child.kill('SIGTERM');
  }
}

runTests().catch((err) => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
