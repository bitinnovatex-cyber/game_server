function normalizeText(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function levenshtein(a, b) {
  const s = normalizeText(a);
  const t = normalizeText(b);
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;

  const dp = Array.from({ length: s.length + 1 }, () => new Array(t.length + 1).fill(0));
  for (let i = 0; i <= s.length; i++) dp[i][0] = i;
  for (let j = 0; j <= t.length; j++) dp[0][j] = j;

  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[s.length][t.length];
}

function sanitizeWagerTier(tier) {
  if (tier === 'confident' || tier === 'all_in') return tier;
  return 'normal';
}

function scrambleOrderingOptions(options = []) {
  const list = [...options];
  if (list.length <= 1) {
    return list.map((o, idx) => ({ id: o.id, option_text: o.option_text, display_index: idx }));
  }

  // Deterministic scramble seeded by option IDs so the solved order is never leaked
  const sortedIds = [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const sameOrder = sortedIds.every((o, i) => o.id === list[i].id);
  if (sameOrder && sortedIds.length >= 2) {
    const first = sortedIds.shift();
    sortedIds.push(first);
  }
  return sortedIds.map((o, idx) => ({
    id: o.id,
    option_text: o.option_text,
    display_index: idx
  }));
}

function gradeAnswer(question, payload = {}) {
  const qType = question.type || 'quiz_4';
  const options = Array.isArray(question.options) ? question.options : [];

  if (qType === 'type_answer') {
    const raw = typeof payload === 'object' && payload !== null ? payload.answerText : payload;
    if (typeof raw !== 'string' || !raw.trim()) {
      return { error: 'Please type an answer' };
    }
    const answerText = raw.trim().slice(0, 200);
    const normInput = normalizeText(answerText);
    const accepted = options
      .filter((o) => o.is_correct && o.option_text)
      .map((o) => normalizeText(o.option_text));

    if (accepted.includes(normInput)) {
      return {
        isCorrect: true,
        closeMatch: false,
        creditFactor: 1,
        optionId: null,
        answerText,
        answerJson: null,
        chosenOption: null
      };
    }

    // Typo-tolerant match: edit distance 1 when target length >= 5
    const closeMatch = accepted.some((target) => target.length >= 5 && levenshtein(normInput, target) === 1);
    return {
      isCorrect: closeMatch,
      closeMatch,
      creditFactor: closeMatch ? 1 : 0,
      optionId: null,
      answerText,
      answerJson: null,
      chosenOption: null
    };
  }

  if (qType === 'multi_select') {
    const rawIds = Array.isArray(payload?.optionIds)
      ? payload.optionIds
      : (payload?.optionId ? [payload.optionId] : []);
    const validIds = new Set(options.map((o) => o.id));
    const uniqueSelected = [...new Set(rawIds.filter((id) => typeof id === 'string' && validIds.has(id)))];
    if (uniqueSelected.length === 0) {
      return { error: 'Please select at least one option' };
    }

    const correctSet = new Set(options.filter((o) => o.is_correct).map((o) => o.id));
    let rightPicked = 0;
    let wrongPicked = 0;
    uniqueSelected.forEach((id) => {
      if (correctSet.has(id)) rightPicked += 1;
      else wrongPicked += 1;
    });

    const totalCorrect = Math.max(1, correctSet.size);
    const isExact = rightPicked === correctSet.size && wrongPicked === 0;
    const creditFactor = isExact
      ? 1
      : Math.max(0, Math.round(((rightPicked - wrongPicked * 0.5) / totalCorrect) * 100) / 100);

    return {
      isCorrect: isExact,
      closeMatch: !isExact && creditFactor > 0,
      creditFactor,
      optionId: uniqueSelected[0],
      selectedOptionIds: uniqueSelected,
      answerText: options.filter((o) => uniqueSelected.includes(o.id)).map((o) => o.option_text).join(', '),
      answerJson: { optionIds: uniqueSelected },
      chosenOption: options.find((o) => o.id === uniqueSelected[0]) || null
    };
  }

  if (qType === 'ordering') {
    const rawOrder = Array.isArray(payload?.orderedIds) ? payload.orderedIds : [];
    const canonical = [...options].sort((a, b) => (a.color_index ?? 0) - (b.color_index ?? 0));
    const validIds = new Set(canonical.map((o) => o.id));
    const uniqueOrder = [...new Set(rawOrder.filter((id) => typeof id === 'string' && validIds.has(id)))];
    if (uniqueOrder.length !== canonical.length) {
      return { error: 'Please arrange all items before submitting' };
    }

    let matches = 0;
    for (let i = 0; i < canonical.length; i++) {
      if (uniqueOrder[i] === canonical[i].id) matches += 1;
    }
    const isExact = matches === canonical.length;
    const creditFactor = isExact ? 1 : Math.round((matches / Math.max(1, canonical.length)) * 100) / 100;

    return {
      isCorrect: isExact,
      closeMatch: !isExact && creditFactor >= 0.5,
      creditFactor,
      optionId: null,
      answerText: uniqueOrder.map((id) => options.find((o) => o.id === id)?.option_text || '').join(' → '),
      answerJson: { orderedIds: uniqueOrder },
      chosenOption: null
    };
  }

  // Standard single-choice (quiz_4, quiz_2, poll)
  const rawOptId = typeof payload === 'object' && payload !== null ? payload.optionId : payload;
  if (typeof rawOptId !== 'string') {
    return { error: 'Invalid option selected' };
  }
  const chosenOption = options.find((o) => o.id === rawOptId);
  if (!chosenOption) {
    return { error: 'Invalid option selected' };
  }
  const isPoll = qType === 'poll';
  const isCorrect = isPoll ? true : !!chosenOption.is_correct;
  return {
    isCorrect,
    closeMatch: false,
    creditFactor: isPoll ? 0 : (isCorrect ? 1 : 0),
    optionId: chosenOption.id,
    answerText: null,
    answerJson: null,
    chosenOption
  };
}

function applyWager(basePoints, isCorrect, isPoll, wagerTier, currentScore) {
  const tier = sanitizeWagerTier(wagerTier);
  if (isPoll) {
    return { pointsDelta: 0, wagerTier: 'normal', wagerPenalty: 0 };
  }
  if (tier === 'confident') {
    if (isCorrect) return { pointsDelta: Math.round(basePoints * 1.3), wagerTier: tier, wagerPenalty: 0 };
    const penalty = Math.min(currentScore, 150);
    return { pointsDelta: -penalty, wagerTier: tier, wagerPenalty: penalty };
  }
  if (tier === 'all_in') {
    if (isCorrect) return { pointsDelta: Math.round(basePoints * 1.6), wagerTier: tier, wagerPenalty: 0 };
    const penalty = Math.min(currentScore, 300);
    return { pointsDelta: -penalty, wagerTier: tier, wagerPenalty: penalty };
  }
  return { pointsDelta: isCorrect ? basePoints : 0, wagerTier: 'normal', wagerPenalty: 0 };
}

module.exports = {
  normalizeText,
  levenshtein,
  sanitizeWagerTier,
  scrambleOrderingOptions,
  gradeAnswer,
  applyWager
};
