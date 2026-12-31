const { normalizeText } = require('./grading');

const ALL_TYPES = ['quiz_4', 'quiz_2', 'multi_select', 'ordering', 'type_answer', 'poll'];
const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert', 'progressive'];
const AUDIENCES = ['general', 'school', 'high_school', 'college', 'professional'];
const TONES = ['engaging', 'academic', 'scenario', 'exam_prep', 'rapid_fire'];
const GEMINI_MODELS = ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-lite-latest'];

function parsePoints(val, fallback = 1000) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

function parseTimeLimit(val, fallback = 20) {
  const num = parseInt(val, 10);
  return Number.isFinite(num) && num >= 5 && num <= 180 ? num : fallback;
}

function extractJsonPayload(rawText) {
  let text = String(rawText || '').trim();
  if (!text) throw new Error('Empty AI response');

  // Strip markdown code fences
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // Direct parse first
  try {
    return JSON.parse(text);
  } catch {}

  // Try extracting outermost array or object
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const candidate = text.slice(firstBracket, lastBracket + 1).replace(/,\s*([}\]])/g, '$1');
    try {
      return JSON.parse(candidate);
    } catch {}
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = text.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(candidate);
  }

  throw new Error('Could not parse structured JSON from AI response');
}

function normalizeGeneratedQuestion(raw, fallbackType = 'quiz_4', defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const stem = String(raw.question_text || raw.question || '').trim().slice(0, 1000);
  if (!stem) return null;

  const rawType = ALL_TYPES.includes(raw.type) ? raw.type : (ALL_TYPES.includes(fallbackType) ? fallbackType : 'quiz_4');
  const defaultTime = parseTimeLimit(defaults.defaultTimeLimit, 20);
  const defaultPts = rawType === 'poll' ? 0 : parsePoints(defaults.defaultPoints, 1000);
  const explanation = defaults.includeExplanations === false
    ? ''
    : String(raw.explanation || '').trim().slice(0, 2000);

  const rawOpts = Array.isArray(raw.options) ? raw.options : [];
  let options = [];

  if (rawType === 'quiz_2') {
    const firstIsTrue = rawOpts.length > 0
      ? (typeof rawOpts[0]?.is_correct === 'boolean' ? rawOpts[0].is_correct : true)
      : true;
    const trueOpt = rawOpts.find((o) => /^true$/i.test(String(o?.option_text || '').trim()));
    const falseOpt = rawOpts.find((o) => /^false$/i.test(String(o?.option_text || '').trim()));
    const isTrueCorrect = trueOpt ? !!trueOpt.is_correct : (falseOpt ? !falseOpt.is_correct : firstIsTrue);
    options = [
      { option_text: 'True', is_correct: isTrueCorrect, color_index: 1 },
      { option_text: 'False', is_correct: !isTrueCorrect, color_index: 0 }
    ];
  } else if (rawType === 'type_answer') {
    const seen = new Set();
    options = rawOpts
      .map((o) => String(typeof o === 'string' ? o : (o?.option_text || '')).trim().slice(0, 120))
      .filter((t) => {
        if (!t) return false;
        const k = normalizeText(t);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 3)
      .map((text, idx) => ({ option_text: text, is_correct: true, color_index: idx }));
    if (options.length === 0) return null;
  } else if (rawType === 'ordering') {
    const seen = new Set();
    options = rawOpts
      .map((o) => String(typeof o === 'string' ? o : (o?.option_text || '')).trim().slice(0, 220))
      .filter((t) => {
        if (!t) return false;
        const k = normalizeText(t);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 4)
      .map((text, idx) => ({ option_text: text, is_correct: true, color_index: idx }));
    if (options.length < 3) return null;
  } else {
    // quiz_4, multi_select, poll
    const seen = new Set();
    const cleaned = [];
    for (const o of rawOpts) {
      const text = String(typeof o === 'string' ? o : (o?.option_text || '')).trim().slice(0, 300);
      if (!text) continue;
      const k = normalizeText(text);
      if (seen.has(k)) continue;
      seen.add(k);
      cleaned.push({
        option_text: text,
        is_correct: rawType === 'poll' ? false : !!o?.is_correct
      });
      if (cleaned.length >= 4) break;
    }
    if (cleaned.length < 2) return null;
    while (cleaned.length < 4 && rawType !== 'quiz_2') {
      cleaned.push({ option_text: `Option ${cleaned.length + 1}`, is_correct: false });
    }
    if (rawType !== 'poll') {
      const correctCount = cleaned.filter((o) => o.is_correct).length;
      if (correctCount === 0) {
        cleaned[0].is_correct = true;
      }
      if (rawType === 'multi_select' && cleaned.filter((o) => o.is_correct).length < 2) {
        const firstWrong = cleaned.find((o) => !o.is_correct);
        if (firstWrong) firstWrong.is_correct = true;
      }
    }
    options = cleaned.map((o, idx) => ({ ...o, color_index: idx }));
  }

  return {
    question_text: stem,
    type: rawType,
    time_limit: parseTimeLimit(raw.time_limit, defaultTime),
    points: rawType === 'poll' ? 0 : parsePoints(raw.points, defaultPts),
    media_url: '',
    explanation,
    difficulty: DIFFICULTIES.includes(raw.difficulty) ? raw.difficulty : (defaults.difficulty || 'medium'),
    options
  };
}

function buildGenerationPrompt({
  topic,
  sourceText,
  count,
  type,
  allowedTypes,
  difficulty,
  audience,
  tone,
  language,
  defaultTimeLimit,
  defaultPoints,
  includeExplanations,
  instructions,
  avoidQuestions
}) {
  const effectiveTypes = type === 'mixed'
    ? (Array.isArray(allowedTypes) && allowedTypes.filter((t) => ALL_TYPES.includes(t) && t !== 'poll').length > 0
        ? allowedTypes.filter((t) => ALL_TYPES.includes(t))
        : ['quiz_4', 'quiz_2', 'multi_select', 'ordering', 'type_answer'])
    : [ALL_TYPES.includes(type) ? type : 'quiz_4'];

  const difficultyGuide = {
    easy: 'Recall and foundational understanding; approachable and clear.',
    medium: 'Balanced conceptual understanding with plausible distractors.',
    hard: 'Deep reasoning, subtle distinctions, and tricky misconceptions.',
    expert: 'Rigorous synthesis, edge cases, and mastery-level application.',
    progressive: 'Start approachable for the first 30%, ramp to medium in the middle 40%, and make the final 30% hard/expert.'
  }[difficulty] || 'Balanced difficulty.';

  const toneGuide = {
    engaging: 'Energetic, lively, vivid phrasing ideal for live competition.',
    academic: 'Precise, formal, textbook-accurate terminology.',
    scenario: 'Short real-world scenarios or applied mini-problems.',
    exam_prep: 'Focused on high-yield tested concepts and common exam traps.',
    rapid_fire: 'Punchy, concise stems under 14 words built for fast rounds.'
  }[tone] || 'Engaging and clear.';

  const audienceGuide = {
    school: 'Middle / primary school level with simple vocabulary.',
    high_school: 'High school level.',
    college: 'Undergraduate / university level.',
    professional: 'Experienced industry / workplace practitioners.',
    general: 'General audience.'
  }[audience] || 'General audience.';

  const typeRules = effectiveTypes.map((t) => {
    if (t === 'quiz_4') return '- "quiz_4": exactly 4 distinct options, 1 correct (is_correct: true).';
    if (t === 'quiz_2') return '- "quiz_2": exactly 2 options: "True" and "False", 1 correct.';
    if (t === 'multi_select') return '- "multi_select": exactly 4 distinct options, with 2 or 3 marked is_correct: true.';
    if (t === 'ordering') return '- "ordering": exactly 4 distinct steps/events/items listed in the EXACT CORRECT ORDER (index 0 = first, index 3 = last). Set is_correct: true on all 4.';
    if (t === 'type_answer') return '- "type_answer": 1 to 3 concise exact accepted answer strings (1-3 words each), all marked is_correct: true.';
    if (t === 'poll') return '- "poll": 4 distinct balanced opinion options, all is_correct: false, points: 0.';
    return '';
  }).filter(Boolean).join('\n');

  const avoidBlock = Array.isArray(avoidQuestions) && avoidQuestions.length > 0
    ? `\nDO NOT repeat or closely paraphrase any of these existing questions:\n${avoidQuestions.slice(0, 60).map((q) => `- ${String(q).slice(0, 140)}`).join('\n')}\n`
    : '';

  const sourceBlock = sourceText
    ? `\nSOURCE MATERIAL (ground all facts strictly in this material where relevant):\n"""\n${sourceText.slice(0, 16000)}\n"""\n`
    : '';

  const customBlock = instructions
    ? `\nADDITIONAL AUTHOR INSTRUCTIONS:\n${instructions.slice(0, 1000)}\n`
    : '';

  return `You are a master assessment designer creating questions for PS SkillSift.
Topic / Focus: "${topic || 'Provided source material'}".${sourceBlock}
Generate EXACTLY ${count} distinct, high-quality questions.

Target Language: ${language || 'English'} (write question_text, options, and explanation in this language).
Difficulty: ${difficulty} — ${difficultyGuide}
Audience Level: ${audienceGuide}
Style / Tone: ${toneGuide}
Allowed Question Types (use ${type === 'mixed' ? 'a well-balanced mix across these types' : 'ONLY this type'}):
${typeRules}

Default time_limit: ${defaultTimeLimit} seconds.
Default points: ${defaultPoints} (use 0 for "poll").
Explanations: ${includeExplanations ? 'Include a crisp 1-sentence factual explanation for every question.' : 'Set explanation to "".'}
${customBlock}${avoidBlock}
Return ONLY a valid JSON array (no markdown fences, no commentary) matching this schema:
[
  {
    "question_text": "...",
    "type": "${effectiveTypes[0]}",
    "difficulty": "${difficulty === 'progressive' ? 'medium' : difficulty}",
    "time_limit": ${defaultTimeLimit},
    "points": ${effectiveTypes[0] === 'poll' ? 0 : defaultPoints},
    "explanation": "...",
    "options": [
      { "option_text": "...", "is_correct": true }
    ]
  }
]`;
}

async function callGeminiJson(prompt, apiKey, temperature = 0.65, timeoutMs = 35000) {
  let lastErr = 'Unknown error';
  for (const model of GEMINI_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            responseMimeType: 'application/json'
          }
        })
      });
      if (!res.ok) {
        lastErr = `Model ${model} returned ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`;
        continue;
      }
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        lastErr = `Model ${model} returned empty text`;
        continue;
      }
      return extractJsonPayload(text);
    } catch (err) {
      lastErr = err.name === 'AbortError' ? `Model ${model} timed out` : err.message;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`AI generation failed across models: ${lastErr}`);
}

async function generateQuizQuestions(params, apiKey) {
  const topic = String(params.topic || '').trim().slice(0, 4000);
  const sourceText = String(params.sourceText || '').trim().slice(0, 16000);
  if (!topic && !sourceText) {
    throw new Error('Provide a topic or paste/upload source notes.');
  }

  const totalCount = Math.min(Math.max(parseInt(params.count, 10) || 5, 1), 50);
  const type = params.type === 'mixed' ? 'mixed' : (ALL_TYPES.includes(params.type) ? params.type : 'quiz_4');
  const difficulty = DIFFICULTIES.includes(params.difficulty) ? params.difficulty : 'medium';
  const audience = AUDIENCES.includes(params.audience) ? params.audience : 'general';
  const tone = TONES.includes(params.tone) ? params.tone : 'engaging';
  const language = String(params.language || 'English').trim().slice(0, 40) || 'English';
  const defaultTimeLimit = parseTimeLimit(params.defaultTimeLimit, 20);
  const defaultPoints = parsePoints(params.defaultPoints, 1000);
  const includeExplanations = params.includeExplanations !== false;
  const instructions = String(params.instructions || '').trim().slice(0, 1000);
  const avoidQuestions = Array.isArray(params.avoidQuestions)
    ? params.avoidQuestions.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  const collected = [];
  const seenStems = new Set(avoidQuestions.map(normalizeText));
  const batchMax = 15;
  let attempts = 0;

  while (collected.length < totalCount && attempts < 5) {
    attempts += 1;
    const remaining = totalCount - collected.length;
    const batchCount = Math.min(remaining, batchMax);
    const prompt = buildGenerationPrompt({
      topic,
      sourceText,
      count: batchCount,
      type,
      allowedTypes: params.allowedTypes,
      difficulty,
      audience,
      tone,
      language,
      defaultTimeLimit,
      defaultPoints,
      includeExplanations,
      instructions,
      avoidQuestions: [...avoidQuestions, ...collected.map((q) => q.question_text)]
    });

    const parsed = await callGeminiJson(prompt, apiKey, attempts === 1 ? 0.65 : 0.78);
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.questions) ? parsed.questions : []);

    for (const raw of arr) {
      const normalized = normalizeGeneratedQuestion(raw, type === 'mixed' ? 'quiz_4' : type, {
        defaultTimeLimit,
        defaultPoints,
        includeExplanations,
        difficulty
      });
      if (!normalized) continue;
      const key = normalizeText(normalized.question_text);
      if (seenStems.has(key)) continue;
      seenStems.add(key);
      collected.push(normalized);
      if (collected.length >= totalCount) break;
    }
  }

  return collected;
}

async function enhanceQuestion(params, apiKey) {
  const mode = params.mode;
  const q = params.question || {};
  const qText = String(q.question_text || '').trim();
  const qType = ALL_TYPES.includes(q.type) ? q.type : 'quiz_4';
  const language = String(params.language || 'English').trim().slice(0, 40) || 'English';

  if (mode === 'single_question') {
    const items = await generateQuizQuestions({
      topic: params.topic || qText,
      sourceText: params.sourceText || '',
      count: 1,
      type: qType,
      difficulty: params.difficulty || 'medium',
      audience: params.audience || 'general',
      tone: params.tone || 'engaging',
      language,
      defaultTimeLimit: q.time_limit || 20,
      defaultPoints: q.points ?? 1000,
      includeExplanations: true,
      avoidQuestions: [...(params.avoidQuestions || []), qText]
    }, apiKey);
    return { question: items[0] || null };
  }

  if (!qText) {
    throw new Error('Question text is required before enhancing.');
  }

  if (mode === 'explanation') {
    const prompt = `Write a clear, accurate 1-2 sentence explanation in ${language} for this quiz question and its correct answer(s).
Question: "${qText}"
Options: ${JSON.stringify((q.options || []).map((o) => ({ option_text: o.option_text, is_correct: !!o.is_correct })))}
Return ONLY JSON: { "explanation": "..." }`;
    const res = await callGeminiJson(prompt, apiKey, 0.4, 20000);
    return { explanation: String(res?.explanation || '').trim().slice(0, 2000) };
  }

  if (mode === 'rewrite') {
    const style = String(params.style || 'clearer and more engaging').slice(0, 120);
    const prompt = `Rewrite this quiz question to be ${style} in ${language}, keeping the exact same answer facts and question type "${qType}".
Original Question: "${qText}"
Original Options: ${JSON.stringify(q.options || [])}
Return ONLY a JSON object with keys: question_text, type, time_limit, points, explanation, options (array of { option_text, is_correct }).`;
    const res = await callGeminiJson(prompt, apiKey, 0.65, 25000);
    const normalized = normalizeGeneratedQuestion({ ...res, type: qType }, qType, {
      defaultTimeLimit: q.time_limit || 20,
      defaultPoints: q.points ?? 1000,
      includeExplanations: true
    });
    return { question: normalized };
  }

  if (mode === 'distractors') {
    if (!['quiz_4', 'multi_select'].includes(qType)) {
      throw new Error('Improving distractors only applies to 4-choice or multi-select questions.');
    }
    const correctTexts = (q.options || []).filter((o) => o.is_correct && o.option_text).map((o) => o.option_text);
    const prompt = `Keep the correct answer(s) intact and generate much stronger, plausible wrong distractors in ${language} so total options = 4.
Question: "${qText}"
Correct Answer(s): ${JSON.stringify(correctTexts)}
Return ONLY JSON: { "options": [ { "option_text": "...", "is_correct": true/false } ] } with exactly 4 distinct options.`;
    const res = await callGeminiJson(prompt, apiKey, 0.65, 25000);
    const normalized = normalizeGeneratedQuestion({
      question_text: qText,
      type: qType,
      time_limit: q.time_limit || 20,
      points: q.points ?? 1000,
      explanation: q.explanation || '',
      options: res?.options || []
    }, qType, { defaultTimeLimit: q.time_limit || 20, defaultPoints: q.points ?? 1000 });
    return { options: normalized?.options || null };
  }

  throw new Error('Unsupported AI enhance mode.');
}

module.exports = {
  ALL_TYPES,
  DIFFICULTIES,
  AUDIENCES,
  TONES,
  extractJsonPayload,
  normalizeGeneratedQuestion,
  buildGenerationPrompt,
  generateQuizQuestions,
  enhanceQuestion
};
