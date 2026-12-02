// 지표의 중요도 · API 검사
// 실행: 서버를 켠 뒤 npm test
// 배포 주소 검사: BASE_URL=https://내주소.onrender.com ADMIN_KEY=… npm test
// 검사가 만든 발표는 끝에 관리자 키로 지운다(키가 없으면 남는다).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const BASE = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 18090}`).replace(/\/$/, '');
const ADMIN = process.env.ADMIN_KEY || '';
const created = [];

async function call(method, path, { body, owner, admin, raw, type } = {}) {
  const headers = {};
  if (body !== undefined || raw !== undefined) headers['Content-Type'] = type || 'application/json';
  if (owner) headers['X-Owner-Token'] = owner;
  if (admin) headers['X-Admin-Key'] = admin;
  const res = await fetch(BASE + path, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  let data = null;
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, data };
}

async function newSession(topic = '검사용 발표') {
  const r = await call('POST', '/api/sessions', { body: { topic } });
  assert.equal(r.status, 201);
  created.push(r.data.session.id);
  return { id: r.data.session.id, owner: r.data.ownerToken };
}
async function addMetrics(s, names) {
  let last;
  for (const name of names) {
    last = await call('POST', `/api/sessions/${s.id}/metrics`, { owner: s.owner, body: { name, desc: `${name} 설명`, score: '' } });
    assert.equal(last.status, 201, JSON.stringify(last.data));
  }
  return last.data.session.metrics;
}
const ranksOf = (metrics, order) => Object.fromEntries(order.map((name, i) => [metrics.find(m => m.name === name).id, i + 1]));
const token = () => crypto.randomUUID();
const vote = (s, ranks, voterToken = token()) => call('POST', `/api/sessions/${s.id}/votes`, { body: { ranks, voterToken } });

after(async () => {
  if (!ADMIN) return;
  for (const id of created) await call('DELETE', `/api/sessions/${id}`, { admin: ADMIN });
});

test('R08 서버와 DB가 응답한다', async () => {
  const r = await call('GET', '/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, db: true });
  const page = await fetch(BASE + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /지표의 중요도/);
});

test('001 발표 만들기: 주제 검사와 잘못된 요청 거절', async () => {
  assert.equal((await call('POST', '/api/sessions', { body: { topic: '   ' } })).status, 400);
  assert.equal((await call('POST', '/api/sessions', { body: { topic: 'x'.repeat(81) } })).status, 400);
  assert.equal((await call('POST', '/api/sessions', { raw: '{"topic":' })).status, 400);
  assert.equal((await call('POST', '/api/sessions', { raw: 'topic=a', type: 'text/plain' })).status, 415);
  const s = await newSession('  공백 정리 확인  ');
  const r = await call('GET', `/api/sessions/${s.id}`, { owner: s.owner });
  assert.equal(r.data.session.topic, '공백 정리 확인');
  assert.equal(r.data.session.isOwner, true);
  const list = await call('GET', '/api/sessions');
  assert.ok(list.data.sessions.some(x => x.id === s.id), '목록에 보인다');
});

test('006 수정은 만든 사람만: 다른 사람·틀린 토큰은 403', async () => {
  const s = await newSession();
  assert.equal((await call('PATCH', `/api/sessions/${s.id}`, { body: { topic: '바꿈' } })).status, 403);
  assert.equal((await call('PATCH', `/api/sessions/${s.id}`, { owner: 'x'.repeat(32), body: { topic: '바꿈' } })).status, 403);
  assert.equal((await call('POST', `/api/sessions/${s.id}/metrics`, { body: { name: 'A' } })).status, 403);
  assert.equal((await call('POST', `/api/sessions/${s.id}/status`, { body: { status: 'open' } })).status, 403);
  const ok = await call('PATCH', `/api/sessions/${s.id}`, { owner: s.owner, body: { topic: '바꿈', note: '메모' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.session.topic, '바꿈');
});

test('001 지표: 같은 이름 거절, 2개 미만이면 투표를 열 수 없음, 투표 중에는 바꿀 수 없음', async () => {
  const s = await newSession();
  await addMetrics(s, ['Faithfulness']);
  const dup = await call('POST', `/api/sessions/${s.id}/metrics`, { owner: s.owner, body: { name: ' faithfulness ' } });
  assert.equal(dup.status, 400);
  assert.equal((await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'open' } })).status, 409);
  await addMetrics(s, ['Answer Relevancy']);
  assert.equal((await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'open' } })).status, 200);
  assert.equal((await call('POST', `/api/sessions/${s.id}/metrics`, { owner: s.owner, body: { name: 'C' } })).status, 409);
});

test('002 투표: 열기 전·닫은 뒤 거절, 같은 브라우저 한 표, 잘못된 표는 직접 요청도 거절', async () => {
  const s = await newSession();
  const ms = await addMetrics(s, ['F', 'A', 'P', 'R']);
  const good = ranksOf(ms, ['F', 'A', 'P', 'R']);
  const draft = await vote(s, good);
  assert.equal(draft.status, 409);
  assert.equal(draft.data.code, 'not-open');

  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'open' } });
  const t = token();
  assert.equal((await vote(s, good, t)).status, 201);
  const again = await vote(s, good, t);
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'already-voted');
  assert.equal((await vote(s, ranksOf(ms, ['A', 'F', 'P', 'R']))).status, 201, '다른 브라우저는 투표 가능');

  const [F, A, P, R] = ms.map(m => m.id);
  const bad = [
    { [F]: 1, [A]: 2, [P]: 3 },                       // 누락
    { [F]: 1, [A]: 1, [P]: 3, [R]: 4 },               // 중복
    { [F]: 1, [A]: 2, [P]: 3, [R]: 5 },               // 범위 밖
    { [F]: 1, [A]: 2, [P]: 3, [R]: '4' },             // 숫자가 아님
    { [F]: 1, [A]: 2, [P]: 3, [R]: 4, [crypto.randomUUID()]: 5 }, // 이 발표에 없는 지표
    [1, 2, 3, 4],                                     // 배열
  ];
  for (const ranks of bad) assert.equal((await vote(s, ranks)).status, 400, JSON.stringify(ranks));
  assert.equal((await call('POST', `/api/sessions/${s.id}/votes`, { body: { ranks: good } })).status, 400, '투표 토큰 없음');

  // 만든 사람은 종이 표를 토큰 없이 여러 장 옮겨 적는다
  assert.equal((await call('POST', `/api/sessions/${s.id}/votes`, { owner: s.owner, body: { ranks: good } })).status, 201);
  assert.equal((await call('POST', `/api/sessions/${s.id}/votes`, { owner: s.owner, body: { ranks: good } })).status, 201);
  // 종이 무효표 기록은 만든 사람만
  assert.equal((await call('POST', `/api/sessions/${s.id}/votes`, { body: { invalid: true, invalidReason: '장난' } })).status, 403);
  assert.equal((await call('POST', `/api/sessions/${s.id}/votes`, { owner: s.owner, body: { invalid: true, invalidReason: '' } })).status, 400);
  assert.equal((await call('POST', `/api/sessions/${s.id}/votes`, { owner: s.owner, body: { invalid: true, invalidReason: '1순위 두 개' } })).status, 201);

  const ownerView = await call('GET', `/api/sessions/${s.id}`, { owner: s.owner });
  assert.equal(ownerView.data.session.voteCount, 5, '002 AC-6 받은 표 수');

  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'closed' } });
  const late = await vote(s, good);
  assert.equal(late.status, 409);
  assert.equal(late.data.code, 'closed');
});

test('003 투표 중에는 결과·임시 선택·교수님 순위를 청중에게 보내지 않는다', async () => {
  const s = await newSession();
  const ms = await addMetrics(s, ['F', 'A']);
  await call('PUT', `/api/sessions/${s.id}/tentative`, { owner: s.owner, body: { metricId: ms[0].id, reason: '이유' } });
  await call('PUT', `/api/sessions/${s.id}/professor`, { owner: s.owner, body: { ranks: ranksOf(ms, ['F', 'A']) } });
  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'open' } });
  await vote(s, ranksOf(ms, ['F', 'A']));
  const pub = (await call('GET', `/api/sessions/${s.id}`)).data.session;
  for (const key of ['tally', 'tentative', 'professor', 'votes', 'judge']) assert.equal(pub[key], undefined, key);
  assert.equal(pub.isOwner, false);
  assert.equal(pub.professorEntered, true);
  assert.equal((await call('GET', `/api/sessions/${s.id}`, { owner: s.owner })).data.session.tally, undefined, '만든 사람도 닫기 전엔 집계 없음');
});

test('003·004 집계·판정: 10표 중 F 5표(50%) 단독 최다 → 교수님 F면 성공, A면 실패', async () => {
  const s = await newSession();
  const ms = await addMetrics(s, ['F', 'A', 'P', 'R']);
  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'open' } });
  const plan = [[5, ['F', 'A', 'P', 'R']], [3, ['A', 'F', 'P', 'R']], [2, ['P', 'F', 'A', 'R']]];
  for (const [n, order] of plan) for (let i = 0; i < n; i++) assert.equal((await vote(s, ranksOf(ms, order))).status, 201);
  await call('POST', `/api/sessions/${s.id}/votes`, { owner: s.owner, body: { invalid: true, invalidReason: '읽을 수 없음' } });
  await call('PUT', `/api/sessions/${s.id}/professor`, { owner: s.owner, body: { ranks: ranksOf(ms, ['F', 'P', 'A', 'R']) } });
  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'closed' } });

  const v = (await call('GET', `/api/sessions/${s.id}`)).data.session;
  const name = id => ms.find(m => m.id === id).name;
  assert.equal(v.voteCount, 11);
  assert.equal(v.tally.validCount, 10);
  assert.equal(v.tally.invalidCount, 1);
  assert.deepEqual(v.tally.winnerIds.map(name), ['F']);
  assert.equal(v.tally.winnerFirst, 5);
  assert.equal(v.tally.tieRule, 'single');
  assert.equal(v.judge.verdict, 'success');
  assert.equal(v.votes, undefined, '청중에게는 개별 표 목록을 보내지 않는다');

  // 만든 사람이 F 1순위 표 하나를 무효 처리 → 9표 중 4표(44%) → 애매
  const ownerView = (await call('GET', `/api/sessions/${s.id}`, { owner: s.owner })).data.session;
  const fVote = ownerView.votes.find(x => x.ranks && x.ranks[ms[0].id] === 1);
  assert.equal((await call('PATCH', `/api/sessions/${s.id}/votes/${fVote.id}`, { body: { invalid: true, invalidReason: 'x' } })).status, 403);
  const inv = await call('PATCH', `/api/sessions/${s.id}/votes/${fVote.id}`, { owner: s.owner, body: { invalid: true, invalidReason: '같은 사람이 두 번 냄' } });
  assert.equal(inv.status, 200);
  assert.equal(inv.data.session.tally.validCount, 9);
  assert.equal(inv.data.session.judge.verdict, 'ambiguous');
  const back = await call('PATCH', `/api/sessions/${s.id}/votes/${fVote.id}`, { owner: s.owner, body: { invalid: false } });
  assert.equal(back.data.session.judge.verdict, 'success', '되돌리면 다시 성공');

  await call('PUT', `/api/sessions/${s.id}/professor`, { owner: s.owner, body: { ranks: ranksOf(ms, ['A', 'F', 'P', 'R']) } });
  assert.equal((await call('GET', `/api/sessions/${s.id}`)).data.session.judge.verdict, 'fail');

  const fin = await call('PUT', `/api/sessions/${s.id}/final`, { owner: s.owner, body: { metricId: ms[0].id, reason: '10명 중 5명' } });
  assert.equal(fin.status, 200);
  assert.equal((await call('PUT', `/api/sessions/${s.id}/experiment`, { owner: s.owner, body: { decision: 'change', note: '' } })).status, 200);
});

test('003 동점 규칙: 1순위 같으면 2순위 득표, 그래도 같으면 공동 1위', async () => {
  const a = await newSession();
  const ms = await addMetrics(a, ['X', 'Y', 'Z']);
  await call('POST', `/api/sessions/${a.id}/status`, { owner: a.owner, body: { status: 'open' } });
  for (const order of [['X', 'Y', 'Z'], ['X', 'Z', 'Y'], ['Y', 'X', 'Z'], ['Y', 'X', 'Z'], ['Z', 'X', 'Y']]) await vote(a, ranksOf(ms, order));
  await call('POST', `/api/sessions/${a.id}/status`, { owner: a.owner, body: { status: 'closed' } });
  const t = (await call('GET', `/api/sessions/${a.id}`)).data.session.tally;
  assert.equal(t.tieRule, 'second');
  assert.deepEqual(t.winnerIds, [ms[0].id]);

  const b = await newSession();
  const mb = await addMetrics(b, ['X', 'Y']);
  await call('POST', `/api/sessions/${b.id}/status`, { owner: b.owner, body: { status: 'open' } });
  await vote(b, ranksOf(mb, ['X', 'Y']));
  await vote(b, ranksOf(mb, ['Y', 'X']));
  await call('POST', `/api/sessions/${b.id}/status`, { owner: b.owner, body: { status: 'closed' } });
  const tb = (await call('GET', `/api/sessions/${b.id}`)).data.session.tally;
  assert.equal(tb.tieRule, 'tie');
  assert.equal(tb.winnerIds.length, 2);
});

test('006 삭제는 관리자만: 만든 사람도 발표·표를 지울 수 없다', async () => {
  const s = await newSession();
  const ms = await addMetrics(s, ['F', 'A']);
  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'open' } });
  await vote(s, ranksOf(ms, ['F', 'A']));
  await call('POST', `/api/sessions/${s.id}/status`, { owner: s.owner, body: { status: 'closed' } });
  const vid = (await call('GET', `/api/sessions/${s.id}`, { owner: s.owner })).data.session.votes[0].id;

  assert.equal((await call('DELETE', `/api/sessions/${s.id}/votes/${vid}`, { owner: s.owner })).status, 403);
  assert.equal((await call('DELETE', `/api/sessions/${s.id}`, { owner: s.owner })).status, 403);
  assert.equal((await call('DELETE', `/api/sessions/${s.id}`, { admin: 'wrong-key' })).status, 403);
  assert.equal((await call('POST', '/api/admin/check', { admin: 'wrong-key' })).status, 403);
  if (!ADMIN) return;
  assert.equal((await call('POST', '/api/admin/check', { admin: ADMIN })).status, 200);
  const dv = await call('DELETE', `/api/sessions/${s.id}/votes/${vid}`, { admin: ADMIN });
  assert.equal(dv.status, 200);
  assert.equal(dv.data.session.voteCount, 0);
  assert.equal((await call('DELETE', `/api/sessions/${s.id}`, { admin: ADMIN })).status, 200);
  assert.equal((await call('GET', `/api/sessions/${s.id}`)).status, 404, '지운 발표는 찾을 수 없다');
});

test('없는 발표·이상한 주소는 404', async () => {
  assert.equal((await call('GET', `/api/sessions/${crypto.randomUUID()}`)).status, 404);
  assert.equal((await call('GET', '/api/sessions/not-a-uuid')).status, 404);
  assert.equal((await call('GET', '/api/nothing')).status, 404);
});

test('예시 발표 불러오기: 9주차와 같은 23명 결과', async () => {
  const r = await call('POST', '/api/sessions/sample');
  assert.equal(r.status, 201);
  created.push(r.data.session.id);
  const s = r.data.session;
  assert.equal(s.voteCount, 24);
  assert.equal(s.tally.validCount, 23);
  assert.equal(s.tally.winnerFirst, 12);
  assert.equal(s.judge.verdict, 'success');
});
