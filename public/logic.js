// 화면(브라우저)과 서버가 함께 쓰는 검증·집계 규칙.
// 9주차 「발표 지표 투표판」의 함수를 그대로 옮겼다. 서버가 같은 규칙으로 다시 검사하므로
// 화면을 거치지 않은 직접 요청도 같은 기준으로 거절된다 (스펙 002 AC-4).

export const MIN_METRICS = 2;
export const MAX_METRICS = 8;
export const LIMITS = { topic: 80, note: 300, name: 40, desc: 120, score: 20, reason: 500, invalidReason: 80 };

export function normName(name) { return String(name || "").trim().replace(/\s+/g, " ").toLowerCase(); }

export function validateTopic(topic) {
  const t = String(topic || "").trim();
  if (!t) return "발표 주제를 입력하세요.";
  if (t.length > LIMITS.topic) return `발표 주제는 ${LIMITS.topic}자 이하로 입력하세요.`;
  return "";
}

/** 지표 입력 검사. 반환: 항목별 오류 문구(없으면 빈 문자열) */
export function validateMetric(input, metrics, editingId) {
  const errors = { name: "", desc: "", score: "", count: "" };
  const name = String(input.name || "").trim();
  if (!name) errors.name = "지표 이름을 입력하세요.";
  else if (name.length > LIMITS.name) errors.name = `지표 이름은 ${LIMITS.name}자 이하로 입력하세요.`;
  else if (metrics.some(m => m.id !== editingId && normName(m.name) === normName(name))) {
    errors.name = "같은 이름의 지표가 이미 있습니다.";
  }
  if (String(input.desc || "").trim().length > LIMITS.desc) errors.desc = `설명은 ${LIMITS.desc}자 이하로 입력하세요.`;
  if (String(input.score || "").trim().length > LIMITS.score) errors.score = `결과 수치는 ${LIMITS.score}자 이하로 입력하세요.`;
  if (!editingId && metrics.length >= MAX_METRICS) errors.count = `지표는 최대 ${MAX_METRICS}개까지 등록할 수 있습니다.`;
  return errors;
}

export function hasErrors(errors) { return Object.values(errors).some(Boolean); }

/** 순위 표 검사: 모든 지표에 1~N이 한 번씩 들어가야 한다. */
export function validateRanking(metrics, ranks) {
  const n = metrics.length;
  const missing = [];
  const outOfRange = [];
  const byRank = {};
  const isObj = ranks && typeof ranks === "object" && !Array.isArray(ranks);
  metrics.forEach(m => {
    const r = isObj ? ranks[m.id] : undefined;
    if (r === undefined || r === null || r === "") { missing.push(m.id); return; }
    if (!Number.isInteger(r) || r < 1 || r > n) { outOfRange.push(m.id); return; }
    (byRank[r] = byRank[r] || []).push(m.id);
  });
  const duplicates = [];
  Object.keys(byRank).forEach(r => { if (byRank[r].length > 1) duplicates.push(...byRank[r]); });
  const extra = isObj ? Object.keys(ranks).filter(id => !metrics.some(m => m.id === id)) : [];
  const ok = isObj && missing.length === 0 && outOfRange.length === 0 && duplicates.length === 0 && extra.length === 0;
  return { ok, missing, outOfRange, duplicates, extra };
}

/** 1순위 기준 집계. 동점이면 2순위 득표로, 그래도 같으면 공동 1위. */
export function tallyVotes(session) {
  const metrics = session.metrics;
  const valid = session.votes.filter(v => !v.invalid && v.ranks && validateRanking(metrics, v.ranks).ok);
  const invalidCount = session.votes.length - valid.length;
  const rows = metrics.map(m => {
    let first = 0, second = 0;
    valid.forEach(v => {
      if (v.ranks[m.id] === 1) first++;
      if (v.ranks[m.id] === 2) second++;
    });
    return { metricId: m.id, first, second, ratio: valid.length ? first / valid.length : 0 };
  });
  if (valid.length === 0) {
    return { validCount: 0, invalidCount, rows, winnerIds: [], leaderIds: [], tieRule: null, winnerFirst: 0 };
  }
  const maxFirst = Math.max(...rows.map(r => r.first));
  const leaders = rows.filter(r => r.first === maxFirst);
  let winners = leaders;
  let tieRule = "single";
  if (leaders.length > 1) {
    const maxSecond = Math.max(...leaders.map(r => r.second));
    winners = leaders.filter(r => r.second === maxSecond);
    tieRule = winners.length === 1 ? "second" : "tie";
  }
  return {
    validCount: valid.length,
    invalidCount,
    rows,
    leaderIds: leaders.map(r => r.metricId),
    winnerIds: winners.map(r => r.metricId),
    tieRule,
    winnerFirst: maxFirst
  };
}

export function topOfRanking(ranks) {
  if (!ranks) return null;
  const entry = Object.entries(ranks).find(([, r]) => r === 1);
  return entry ? entry[0] : null;
}

/** PRD §4 실험 판정. 분모는 유효 표 수. */
export function judgeExperiment(tally, professorTopId) {
  const n = tally.validCount;
  if (!n || !professorTopId) return null;
  const row = tally.rows.find(r => r.metricId === professorTopId);
  const m = row ? row.first : 0;
  const ratio = m / n;
  const isLeader = tally.leaderIds.includes(professorTopId);
  const soleLeader = isLeader && tally.leaderIds.length === 1;
  let verdict;
  if (!isLeader) verdict = "fail";
  else if (soleLeader && ratio >= 0.5) verdict = "success";
  else verdict = "ambiguous";
  return { verdict, n, m, ratio, soleLeader, isLeader };
}
