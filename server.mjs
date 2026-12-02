// 지표의 중요도 · 서버
// 화면 파일을 내보내고(/), 투표판 API(/api/...)를 처리하고, Postgres에 저장한다.
//
// 권한 (PRD v1.1 · 스펙 006)
//   누구나:      발표 목록·발표 보기, 새 발표 만들기, 열린 투표에 한 표 내기
//   만든 사람:   주제·지표·임시 선택·투표 열기/닫기·무효 처리·최종 결정·교수님 순위 등 "수정"
//                (발표를 만들 때 받은 만든 사람 토큰을 X-Owner-Token 헤더로 보낸다)
//   관리자:      발표 삭제, 표 삭제 (환경변수 ADMIN_KEY 값을 X-Admin-Key 헤더로 보낸다)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import QRCode from 'qrcode';
import { pool } from './db.mjs';
import {
  MIN_METRICS, LIMITS, validateTopic, validateMetric, hasErrors, validateRanking,
  tallyVotes, topOfRanking, judgeExperiment,
} from './public/logic.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const files = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['public/index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['public/style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ['/logic.js', ['public/logic.js', 'text/javascript; charset=utf-8']],
]);
const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 18090);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ---------- 응답 도우미 ---------- */

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const fail = (status, message, code) => { throw new HttpError(status, message, code); };

function send(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }).end(JSON.stringify(value));
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) fail(415, 'JSON으로 보내야 합니다.');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > 16 * 1024) fail(413, '요청이 너무 큽니다.');
  }
  try {
    const value = JSON.parse(text || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('shape');
    return value;
  } catch { fail(400, '요청 형식(JSON)이 올바르지 않습니다.'); }
}

const str = v => (typeof v === 'string' ? v : '');
const hash = token => createHash('sha256').update(String(token)).digest('hex');
function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/* ---------- 읽기 ---------- */

async function loadSession(id, db = pool) {
  if (!UUID.test(id)) fail(404, '발표를 찾을 수 없습니다.');
  const { rows } = await db.query('SELECT * FROM sessions WHERE id = $1', [id]);
  if (!rows.length) fail(404, '발표를 찾을 수 없습니다.');
  const s = rows[0];
  const metrics = (await db.query(
    'SELECT id, name, description, score FROM metrics WHERE session_id = $1 ORDER BY position, created_at', [id])).rows
    .map(m => ({ id: m.id, name: m.name, desc: m.description, score: m.score }));
  const votes = (await db.query(
    `SELECT id, ranks, invalid, invalid_reason, voter_token_hash IS NOT NULL AS from_audience, created_at
       FROM votes WHERE session_id = $1 ORDER BY created_at, id`, [id])).rows
    .map(v => ({ id: v.id, ranks: v.ranks, invalid: v.invalid, invalidReason: v.invalid_reason,
                 fromAudience: v.from_audience, createdAt: v.created_at }));
  return { row: s, metrics, votes };
}

function roleOf(req, row) {
  const ownerToken = str(req.headers['x-owner-token']);
  const adminKey = str(req.headers['x-admin-key']);
  return {
    owner: !!ownerToken && sameHash(hash(ownerToken), row.owner_token_hash),
    admin: !!ADMIN_KEY && !!adminKey && sameHash(hash(adminKey), hash(ADMIN_KEY)),
  };
}

/** 권한에 따라 보여 줄 것만 담는다. 투표 중에는 결과·임시 선택·교수님 순위를 청중에게 보내지 않는다. */
function view({ row, metrics, votes }, role) {
  const closed = row.status === 'closed';
  const out = {
    id: row.id,
    topic: row.topic,
    note: row.note,
    status: row.status,
    isSample: row.is_sample,
    createdAt: row.created_at,
    metrics,
    voteCount: votes.length,
    isOwner: role.owner,
    isAdmin: role.admin,
  };
  if (role.owner || closed) {
    out.tentative = row.tentative_metric_id ? { metricId: row.tentative_metric_id, reason: row.tentative_reason } : null;
  }
  if (closed) {
    const tally = tallyVotes({ metrics, votes });
    out.tally = tally;
    out.final = row.final_metric_id ? { metricId: row.final_metric_id, reason: row.final_reason, decidedAt: row.final_decided_at } : null;
    out.experiment = row.experiment_decision ? { decision: row.experiment_decision, note: row.experiment_note } : null;
    const profTop = topOfRanking(row.professor_ranks);
    out.judge = row.professor_ranks && validateRanking(metrics, row.professor_ranks).ok ? judgeExperiment(tally, profTop) : null;
  }
  if (role.owner || closed) out.professor = row.professor_ranks || null;
  else out.professorEntered = !!row.professor_ranks;
  if ((role.owner || role.admin) && closed) {
    out.votes = votes.map(v => ({ id: v.id, ranks: v.ranks, invalid: v.invalid, invalidReason: v.invalidReason,
                                  fromAudience: v.fromAudience, createdAt: v.createdAt }));
  }
  if (role.owner || role.admin) out.invalidCount = votes.filter(v => v.invalid).length;
  return out;
}

async function respondSession(req, res, id, status = 200) {
  const data = await loadSession(id);
  send(res, status, { session: view(data, roleOf(req, data.row)) });
}

/* ---------- 권한 검사 ---------- */

async function requireOwner(req, id) {
  const data = await loadSession(id);
  if (!roleOf(req, data.row).owner) fail(403, '이 발표를 만든 사람만 수정할 수 있습니다.', 'not-owner');
  return data;
}
function requireAdmin(req) {
  if (!ADMIN_KEY) fail(403, '서버에 관리자 키(ADMIN_KEY)가 설정되지 않아 삭제할 수 없습니다.', 'no-admin-key');
  const key = str(req.headers['x-admin-key']);
  if (!key || !sameHash(hash(key), hash(ADMIN_KEY))) fail(403, '삭제는 관리자만 할 수 있습니다.', 'not-admin');
}
const requireStatus = (data, status, message) => { if (data.row.status !== status) fail(409, message, 'wrong-status'); };
const touch = (db, id) => db.query('UPDATE sessions SET updated_at = now() WHERE id = $1', [id]);

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

/* ---------- 발표 만들기 ---------- */

async function createSession(topic, { sample = false } = {}) {
  const id = randomUUID();
  const ownerToken = randomBytes(24).toString('base64url');
  await tx(async db => {
    await db.query('INSERT INTO sessions (id, topic, owner_token_hash, is_sample) VALUES ($1, $2, $3, $4)',
      [id, topic, hash(ownerToken), sample]);
    if (sample) await fillSample(db, id);
  });
  return { id, ownerToken };
}

/** 9주차 예시 발표와 같은 데이터. Faithfulness 외 수치와 표는 가상이다. */
async function fillSample(db, id) {
  const ms = [
    ['Faithfulness', '답변이 찾아온 문서 내용과 어긋나지 않는 정도', '0.872'],
    ['Answer Relevancy', '답변이 질문에 맞는 내용을 말하는 정도', '0.81 (예시)'],
    ['Context Precision', '찾아온 문서 중 실제로 쓸모 있는 문서의 비율', '0.74 (예시)'],
    ['Context Recall', '답에 필요한 문서를 빠짐없이 찾아온 정도', '0.69 (예시)'],
  ].map(([name, desc, score]) => ({ id: randomUUID(), name, desc, score }));
  for (const [i, m] of ms.entries()) {
    await db.query('INSERT INTO metrics (id, session_id, name, description, score, position) VALUES ($1,$2,$3,$4,$5,$6)',
      [m.id, id, m.name, m.desc, m.score, i]);
  }
  const [F, A, P, R] = ms.map(m => m.id);
  const patterns = [[12, [F, A, P, R]], [6, [A, F, R, P]], [3, [P, F, A, R]], [2, [R, A, F, P]]];
  for (const [count, order] of patterns) {
    for (let k = 0; k < count; k++) {
      const ranks = Object.fromEntries(order.map((mid, idx) => [mid, idx + 1]));
      await db.query('INSERT INTO votes (id, session_id, ranks, voter_token_hash) VALUES ($1,$2,$3,$4)',
        [randomUUID(), id, ranks, hash(randomUUID())]);
    }
  }
  await db.query('INSERT INTO votes (id, session_id, ranks, invalid, invalid_reason) VALUES ($1,$2,NULL,true,$3)',
    [randomUUID(), id, '종이 표에 1순위를 두 개 적음']);
  await db.query(
    `UPDATE sessions SET note = $2, status = 'closed', tentative_metric_id = $3, tentative_reason = $4, professor_ranks = $5
      WHERE id = $1`,
    [id, '예시 데이터입니다. Faithfulness 외 수치와 표는 가상입니다.', A,
     '질문에 맞게 답하는지가 사용자에게 가장 먼저 보인다고 생각함', { [F]: 1, [P]: 2, [A]: 3, [R]: 4 }]);
}

/* ---------- API ---------- */

async function api(req, res, parts) {
  const method = req.method;

  // /api/sessions
  if (parts.length === 1) {
    if (method === 'GET') {
      const { rows } = await pool.query(
        `SELECT s.id, s.topic, s.status, s.is_sample, s.created_at, count(v.id)::int AS vote_count
           FROM sessions s LEFT JOIN votes v ON v.session_id = s.id
          GROUP BY s.id ORDER BY s.created_at DESC LIMIT 100`);
      return send(res, 200, { sessions: rows.map(r => ({ id: r.id, topic: r.topic, status: r.status,
        isSample: r.is_sample, createdAt: r.created_at, voteCount: r.vote_count })) });
    }
    if (method === 'POST') {
      const body = await readJson(req);
      const err = validateTopic(body.topic);
      if (err) fail(400, err);
      const { id, ownerToken } = await createSession(str(body.topic).trim());
      const data = await loadSession(id);
      return send(res, 201, { session: view(data, { owner: true, admin: false }), ownerToken });
    }
    fail(405, '지원하지 않는 요청입니다.');
  }

  // /api/sessions/sample
  if (parts.length === 2 && parts[1] === 'sample') {
    if (method !== 'POST') fail(405, '지원하지 않는 요청입니다.');
    const { id, ownerToken } = await createSession('Self-RAG 법률 챗봇 평가 결과', { sample: true });
    const data = await loadSession(id);
    return send(res, 201, { session: view(data, { owner: true, admin: false }), ownerToken });
  }

  const id = parts[1];

  // /api/sessions/:id
  if (parts.length === 2) {
    if (method === 'GET') return respondSession(req, res, id);
    if (method === 'PATCH') {
      await requireOwner(req, id);
      const body = await readJson(req);
      const err = validateTopic(body.topic);
      if (err) fail(400, err);
      const note = str(body.note).trim();
      if (note.length > LIMITS.note) fail(400, `메모는 ${LIMITS.note}자 이하로 입력하세요.`);
      await pool.query('UPDATE sessions SET topic = $2, note = $3, updated_at = now() WHERE id = $1',
        [id, str(body.topic).trim(), note]);
      return respondSession(req, res, id);
    }
    if (method === 'DELETE') {
      requireAdmin(req);
      const { rowCount } = await pool.query('DELETE FROM sessions WHERE id = $1', [UUID.test(id) ? id : null]);
      if (!rowCount) fail(404, '발표를 찾을 수 없습니다.');
      return send(res, 200, { deleted: true });
    }
    fail(405, '지원하지 않는 요청입니다.');
  }

  const sub = parts[2];

  // /api/sessions/:id/qr.svg  — 청중용 투표 주소 QR
  if (sub === 'qr.svg' && parts.length === 3 && method === 'GET') {
    await loadSession(id);
    const proto = str(req.headers['x-forwarded-proto']).split(',')[0] || 'http';
    const url = `${proto}://${req.headers.host}/?s=${id}`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).end(svg);
    return;
  }

  // /api/sessions/:id/metrics[/:mid]
  if (sub === 'metrics') {
    const data = await requireOwner(req, id);
    requireStatus(data, 'draft', '투표를 연 뒤에는 지표를 바꿀 수 없습니다. 이미 받은 표의 순위가 어긋나기 때문입니다.');
    const mid = parts[3];
    if (parts.length === 3 && method === 'POST') {
      const body = await readJson(req);
      const errors = validateMetric(body, data.metrics, null);
      if (hasErrors(errors)) return send(res, 400, { error: Object.values(errors).find(Boolean), fields: errors });
      await tx(async db => {
        const { rows } = await db.query('SELECT coalesce(max(position), -1) + 1 AS p FROM metrics WHERE session_id = $1', [id]);
        await db.query('INSERT INTO metrics (id, session_id, name, description, score, position) VALUES ($1,$2,$3,$4,$5,$6)',
          [randomUUID(), id, str(body.name).trim().replace(/\s+/g, ' '), str(body.desc).trim(), str(body.score).trim(), rows[0].p]);
        await db.query('UPDATE sessions SET professor_ranks = NULL, updated_at = now() WHERE id = $1', [id]);
      });
      return respondSession(req, res, id, 201);
    }
    if (parts.length === 4) {
      if (!data.metrics.some(m => m.id === mid)) fail(404, '지표를 찾을 수 없습니다.');
      if (method === 'PATCH') {
        const body = await readJson(req);
        const errors = validateMetric(body, data.metrics, mid);
        if (hasErrors(errors)) return send(res, 400, { error: Object.values(errors).find(Boolean), fields: errors });
        await pool.query('UPDATE metrics SET name = $2, description = $3, score = $4 WHERE id = $1',
          [mid, str(body.name).trim().replace(/\s+/g, ' '), str(body.desc).trim(), str(body.score).trim()]);
        await touch(pool, id);
        return respondSession(req, res, id);
      }
      if (method === 'DELETE') {
        // 투표 전 준비 단계의 지표 빼기는 "수정"으로 본다 (스펙 006 결정 D-3)
        await tx(async db => {
          await db.query('DELETE FROM metrics WHERE id = $1', [mid]);
          await db.query(
            `UPDATE sessions SET professor_ranks = NULL,
                    tentative_metric_id = CASE WHEN tentative_metric_id = $2 THEN NULL ELSE tentative_metric_id END,
                    tentative_reason    = CASE WHEN tentative_metric_id = $2 THEN '' ELSE tentative_reason END,
                    updated_at = now() WHERE id = $1`, [id, mid]);
        });
        return respondSession(req, res, id);
      }
    }
    fail(405, '지원하지 않는 요청입니다.');
  }

  // /api/sessions/:id/tentative
  if (sub === 'tentative' && parts.length === 3 && method === 'PUT') {
    const data = await requireOwner(req, id);
    const body = await readJson(req);
    const metricId = body.metricId || null;
    if (metricId && !data.metrics.some(m => m.id === metricId)) fail(400, '이 발표에 없는 지표입니다.');
    const reason = str(body.reason).trim();
    if (reason.length > 300) fail(400, '이유는 300자 이하로 입력하세요.');
    await pool.query('UPDATE sessions SET tentative_metric_id = $2, tentative_reason = $3, updated_at = now() WHERE id = $1',
      [id, metricId, metricId ? reason : '']);
    return respondSession(req, res, id);
  }

  // /api/sessions/:id/status   { status: "open" | "closed" }
  if (sub === 'status' && parts.length === 3 && method === 'POST') {
    const data = await requireOwner(req, id);
    const body = await readJson(req);
    const to = body.status;
    if (to === 'open') {
      if (data.metrics.length < MIN_METRICS) fail(409, `투표를 열려면 지표가 ${MIN_METRICS}개 이상 필요합니다.`);
      if (data.row.status === 'open') fail(409, '이미 투표가 열려 있습니다.');
    } else if (to === 'closed') {
      if (data.row.status !== 'open') fail(409, '열려 있는 투표만 닫을 수 있습니다.');
    } else fail(400, 'status는 open 또는 closed여야 합니다.');
    await pool.query('UPDATE sessions SET status = $2, updated_at = now() WHERE id = $1', [id, to]);
    return respondSession(req, res, id);
  }

  // /api/sessions/:id/votes[/:vid]
  if (sub === 'votes') {
    if (parts.length === 3 && method === 'POST') return submitVote(req, res, id);
    const vid = parts[3];
    if (parts.length === 4 && method === 'PATCH') {
      const data = await requireOwner(req, id);
      const vote = data.votes.find(v => v.id === vid);
      if (!vote) fail(404, '표를 찾을 수 없습니다.');
      const body = await readJson(req);
      if (body.invalid === true) {
        const reason = str(body.invalidReason).trim();
        if (!reason) fail(400, '무효 사유를 적어 주세요.');
        if (reason.length > LIMITS.invalidReason) fail(400, `무효 사유는 ${LIMITS.invalidReason}자 이하로 입력하세요.`);
        await pool.query('UPDATE votes SET invalid = true, invalid_reason = $2 WHERE id = $1', [vid, reason]);
      } else if (body.invalid === false) {
        if (!vote.ranks) fail(409, '순위가 없는 종이 무효표는 되돌릴 수 없습니다.');
        await pool.query("UPDATE votes SET invalid = false, invalid_reason = '' WHERE id = $1", [vid]);
      } else fail(400, 'invalid 값(true/false)이 필요합니다.');
      await touch(pool, id);
      return respondSession(req, res, id);
    }
    if (parts.length === 4 && method === 'DELETE') {
      requireAdmin(req);
      if (!UUID.test(vid)) fail(404, '표를 찾을 수 없습니다.');
      const { rowCount } = await pool.query('DELETE FROM votes WHERE id = $1 AND session_id = $2', [vid, UUID.test(id) ? id : null]);
      if (!rowCount) fail(404, '표를 찾을 수 없습니다.');
      return respondSession(req, res, id);
    }
    fail(405, '지원하지 않는 요청입니다.');
  }

  // /api/sessions/:id/final
  if (sub === 'final' && parts.length === 3 && method === 'PUT') {
    const data = await requireOwner(req, id);
    requireStatus(data, 'closed', '최종 결정은 투표를 닫은 뒤에 저장할 수 있습니다.');
    const body = await readJson(req);
    if (!data.metrics.some(m => m.id === body.metricId)) fail(400, '최종 강조 지표를 고르세요.');
    const reason = str(body.reason).trim();
    if (reason.length > LIMITS.reason) fail(400, `이유는 ${LIMITS.reason}자 이하로 입력하세요.`);
    await pool.query('UPDATE sessions SET final_metric_id = $2, final_reason = $3, final_decided_at = now(), updated_at = now() WHERE id = $1',
      [id, body.metricId, reason]);
    return respondSession(req, res, id);
  }

  // /api/sessions/:id/professor
  if (sub === 'professor' && parts.length === 3 && method === 'PUT') {
    const data = await requireOwner(req, id);
    if (data.metrics.length < MIN_METRICS) fail(409, `지표가 ${MIN_METRICS}개 이상 있어야 입력할 수 있습니다.`);
    const body = await readJson(req);
    if (!validateRanking(data.metrics, body.ranks).ok) fail(400, '모든 지표에 서로 다른 순위를 하나씩 매겨 주세요.');
    await pool.query('UPDATE sessions SET professor_ranks = $2, updated_at = now() WHERE id = $1', [id, body.ranks]);
    return respondSession(req, res, id);
  }

  // /api/sessions/:id/experiment
  if (sub === 'experiment' && parts.length === 3 && method === 'PUT') {
    const data = await requireOwner(req, id);
    requireStatus(data, 'closed', '실험 결정은 투표를 닫은 뒤에 저장할 수 있습니다.');
    if (!data.row.professor_ranks) fail(409, '교수님 순위를 먼저 저장하세요.');
    const body = await readJson(req);
    if (!['keep', 'reduce', 'change'].includes(body.decision)) fail(400, '결정을 고르세요.');
    const note = str(body.note).trim();
    if (note.length > LIMITS.reason) fail(400, `메모는 ${LIMITS.reason}자 이하로 입력하세요.`);
    await pool.query('UPDATE sessions SET experiment_decision = $2, experiment_note = $3, updated_at = now() WHERE id = $1',
      [id, body.decision, note]);
    return respondSession(req, res, id);
  }

  fail(404, '없는 주소입니다.');
}

/** 표 제출. 청중은 투표 토큰으로 한 번만, 만든 사람은 종이 표를 옮겨 적을 수 있다(토큰 없이 여러 장). */
async function submitVote(req, res, id) {
  const data = await loadSession(id);
  const role = roleOf(req, data.row);
  if (data.row.status === 'draft') fail(409, '아직 투표가 열리지 않았습니다. 발표자가 투표를 열면 다시 시도하세요.', 'not-open');
  if (data.row.status === 'closed') fail(409, '투표가 이미 닫혔습니다.', 'closed');
  const body = await readJson(req);

  // 만든 사람이 종이 무효표를 기록 (빈칸 3: 발표자의 무효 처리)
  if (body.invalid === true) {
    if (!role.owner) fail(403, '무효표 기록은 발표를 만든 사람만 할 수 있습니다.', 'not-owner');
    const reason = str(body.invalidReason).trim();
    if (!reason) fail(400, '무효 사유를 적어 주세요.');
    if (reason.length > LIMITS.invalidReason) fail(400, `무효 사유는 ${LIMITS.invalidReason}자 이하로 입력하세요.`);
    await pool.query('INSERT INTO votes (id, session_id, ranks, invalid, invalid_reason) VALUES ($1,$2,NULL,true,$3)',
      [randomUUID(), id, reason]);
    return send(res, 201, { saved: true, invalid: true, voteCount: data.votes.length + 1 });
  }

  const check = validateRanking(data.metrics, body.ranks);
  if (!check.ok) return send(res, 400, { error: '모든 지표에 서로 다른 순위를 하나씩 매겨 주세요.', check });

  let voterHash = null;
  if (!role.owner) {
    const token = str(body.voterToken);
    if (token.length < 16 || token.length > 100) fail(400, '투표 확인 값이 없습니다. 새로고침 후 다시 시도하세요.');
    voterHash = hash(`${id}:${token}`);
  }
  try {
    await pool.query('INSERT INTO votes (id, session_id, ranks, voter_token_hash) VALUES ($1,$2,$3,$4)',
      [randomUUID(), id, body.ranks, voterHash]);
  } catch (e) {
    if (e.code === '23505') fail(409, '이 브라우저에서는 이미 투표했습니다. 한 사람이 한 번만 투표할 수 있습니다.', 'already-voted');
    throw e;
  }
  return send(res, 201, { saved: true, voteCount: data.votes.length + 1 });
}

/* ---------- 서버 ---------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') {
      try { await pool.query('SELECT 1'); send(res, 200, { ok: true, db: true }); }
      catch { send(res, 503, { ok: false, db: false }); }
      return;
    }
    if (url.pathname === '/api/admin/check') {
      if (req.method !== 'POST') fail(405, '지원하지 않는 요청입니다.');
      requireAdmin(req);
      return send(res, 200, { admin: true });
    }
    if (url.pathname.startsWith('/api/sessions')) {
      const parts = url.pathname.slice(5).split('/').filter(Boolean); // ['sessions', id, sub, subId]
      return await api(req, res, parts);
    }
    if (url.pathname.startsWith('/api/')) fail(404, '없는 주소입니다.');

    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    const file = files.get(url.pathname);
    if (!file) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found'); return; }
    const content = await readFile(path.join(root, file[0]));
    res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
      .end(req.method === 'HEAD' ? undefined : content);
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message, code: error.code });
    console.error(`${req.method} ${url.pathname}:`, error.code || error.message);
    const dbDown = ['ECONNREFUSED', 'ENOTFOUND', '57P01', '08006', '08001'].includes(error.code) || /timeout/i.test(error.message);
    send(res, dbDown ? 503 : 500, { error: dbDown
      ? '데이터베이스에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.'
      : '서버에서 처리하지 못했습니다. 잠시 뒤 다시 시도하세요.' });
  }
});

server.listen(port, host, () => {
  console.log(`지표의 중요도: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  if (!ADMIN_KEY) console.log('ADMIN_KEY가 없어 삭제 기능이 꺼져 있습니다.');
});
