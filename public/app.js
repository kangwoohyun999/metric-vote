// 지표의 중요도 · 화면
// 9주차 「발표 지표 투표판」의 화면을 그대로 살리고, 저장 위치만 localStorage → 서버(API)+DB로 바꿨다.
// 브라우저에는 "이 브라우저가 만든 발표의 만든 사람 토큰"과 "청중 투표 토큰"만 남긴다.
import {
  MIN_METRICS, MAX_METRICS, LIMITS, validateTopic, validateMetric, hasErrors, validateRanking, topOfRanking,
} from "./logic.js";

const OWNER_KEY = "metric-vote.owner.v1";   // { 발표 id: 만든 사람 토큰 }
const VOTER_KEY = "metric-vote.voter.v1";   // 청중 투표 토큰 (같은 브라우저 한 표)
const VOTED_KEY = "metric-vote.voted.v1";   // 이 브라우저가 투표한 발표 id 목록
const ADMIN_KEY = "metric-vote.admin.v1";   // 관리자 키 (탭을 닫으면 사라지도록 sessionStorage)
const STEPS = [
  { id: "setup", label: "준비" },
  { id: "vote", label: "투표 받기" },
  { id: "result", label: "결과" },
  { id: "professor", label: "교수님 비교" }
];
const POLL_MS = 4000;

/* ---------- 브라우저 저장 ---------- */

let storageOk = true;
function readLocal(key, fallback, area = window.localStorage) {
  try {
    const raw = area.getItem(key);
    if (raw === null) return fallback;
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch (e) { if (e.name === "SecurityError") storageOk = false; return fallback; }
}
function writeLocal(key, value, area = window.localStorage) {
  try { area.setItem(key, JSON.stringify(value)); return true; } catch { storageOk = false; return false; }
}

let ownerTokens = readLocal(OWNER_KEY, {});
if (!ownerTokens || typeof ownerTokens !== "object" || Array.isArray(ownerTokens)) ownerTokens = {};
let voted = readLocal(VOTED_KEY, []);
if (!Array.isArray(voted)) voted = [];
let adminKey = readLocal(ADMIN_KEY, "", window.sessionStorage) || "";
let voterTokenCache = null;

function randomToken() {
  const a = new Uint8Array(18);
  crypto.getRandomValues(a); // http 주소(같은 와이파이 접속)에서도 동작한다
  return Array.from(a, b => b.toString(16).padStart(2, "0")).join("");
}
function voterToken() {
  if (voterTokenCache) return voterTokenCache;
  let t = readLocal(VOTER_KEY, "");
  if (typeof t !== "string" || t.length < 16) { t = randomToken(); writeLocal(VOTER_KEY, t); }
  return (voterTokenCache = t);
}
function rememberOwner(id, token) { ownerTokens[id] = token; writeLocal(OWNER_KEY, ownerTokens); }
function rememberVoted(id) { if (!voted.includes(id)) { voted.push(id); writeLocal(VOTED_KEY, voted); } }

/* ---------- 서버 요청 ---------- */

class ApiError extends Error {
  constructor(status, message, data) { super(message); this.status = status; this.data = data || {}; }
}

let slowTimer = null;
async function api(method, path, body, sessionId) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const tok = sessionId && ownerTokens[sessionId];
  if (tok) headers["X-Owner-Token"] = tok;
  if (adminKey) headers["X-Admin-Key"] = adminKey;
  clearTimeout(slowTimer);
  slowTimer = setTimeout(() => showSlow(true), 3000);
  let res;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    throw new ApiError(0, "서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.");
  } finally {
    clearTimeout(slowTimer);
    showSlow(false);
  }
  let data = {};
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  if (!res.ok) throw new ApiError(res.status, data.error || `요청을 처리하지 못했습니다 (${res.status}).`, data);
  return data;
}

function showSlow(on) {
  const el = document.getElementById("slow");
  if (on && !el) {
    put(document.getElementById("banner"), h("div", { class: "banner warn", id: "slow", role: "status" },
      h("p", { text: "서버 응답을 기다리는 중입니다. 한동안 쓰지 않은 서버는 깨어나는 데 30초~1분 걸릴 수 있습니다." })));
  } else if (!on && el) el.remove();
}

let busy = false;
/** 서버에 변경을 요청하고, 성공하면 받은 발표 상태로 화면을 다시 그린다. 실패하면 화면 상태를 바꾸지 않는다. */
async function act(run, okMessage) {
  if (busy) return false;
  busy = true;
  document.getElementById("main").setAttribute("aria-busy", "true");
  try {
    const data = await run();
    if (data && data.session) current = data.session;
    if (okMessage) toast(okMessage);
    render();
    return data || true;
  } catch (e) {
    toast(e.message);
    if (e.status === 403 || e.status === 409) refreshCurrent();
    return false;
  } finally {
    busy = false;
    document.getElementById("main").removeAttribute("aria-busy");
  }
}

/* ---------- 상태 ---------- */

let sessions = null;     // 첫 화면 목록 (null = 불러오는 중)
let current = null;      // 지금 보는 발표 (서버가 권한에 맞게 보낸 모양)
let netError = "";
let view = { step: "setup", ballot: {}, justVoted: false, editMetricId: null, paperOpen: false };
let pollTimer = null;

const sid = () => new URLSearchParams(location.search).get("s");

function defaultStep(s) {
  if (s.status === "draft") return "setup";
  if (s.status === "open") return "vote";
  return "result";
}

/** 관리 링크(?s=…#owner=…)로 들어오면 만든 사람 토큰을 이 브라우저에 저장한다. */
function importOwnerFromHash() {
  const m = location.hash.match(/^#owner=([A-Za-z0-9_-]{16,100})$/);
  const id = sid();
  if (m && id) {
    rememberOwner(id, m[1]);
    history.replaceState(null, "", location.pathname + location.search);
    setTimeout(() => toast("관리 링크로 들어왔습니다. 이 브라우저에서도 이 발표를 수정할 수 있습니다."), 0);
  }
}

function go(id) {
  history.pushState(null, "", id ? `/?s=${encodeURIComponent(id)}` : "/");
  load();
}
window.addEventListener("popstate", load);

async function load() {
  importOwnerFromHash();
  stopPolling();
  const id = sid();
  netError = "";
  if (!id) {
    current = null;
    render();
    try { sessions = (await api("GET", "/api/sessions")).sessions; }
    catch (e) { netError = e.message; sessions = sessions || []; }
    render();
    return;
  }
  if (!current || current.id !== id) { current = null; render(); }
  try {
    const d = await api("GET", `/api/sessions/${encodeURIComponent(id)}`, undefined, id);
    current = d.session;
    view = { step: defaultStep(current), ballot: {}, justVoted: false, editMetricId: null };
  } catch (e) {
    current = null;
    netError = e.status === 404 ? "발표를 찾을 수 없습니다. 삭제되었거나 주소가 잘못되었습니다." : e.message;
  }
  render();
}

async function refreshCurrent() {
  if (!current) return;
  try {
    const d = await api("GET", `/api/sessions/${current.id}`, undefined, current.id);
    current = d.session;
    render();
  } catch { /* 다음 동작에서 다시 시도 */ }
}

/** 투표 중 숫자·상태 변화를 주기적으로 확인한다. 입력 중인 투표지는 다시 그리지 않는다. */
function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (!current || busy || document.hidden) return;
    let next;
    try { next = (await api("GET", `/api/sessions/${current.id}`, undefined, current.id)).session; } catch { return; }
    if (!current || next.id !== current.id) return;
    const statusChanged = next.status !== current.status;
    if (current.isOwner) {
      current.voteCount = next.voteCount;
      current.invalidCount = next.invalidCount;
      const c = document.getElementById("voteCounter");
      if (c) c.textContent = String(next.voteCount);
      if (statusChanged) { current = next; render(); }
      return;
    }
    if (statusChanged) {
      current = next;
      view.justVoted = false;
      render();
      if (next.status === "closed") toast("투표가 끝났습니다. 결과가 나왔습니다.");
      if (next.status === "open") toast("투표가 열렸습니다.");
    }
  }, POLL_MS);
}
function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

/* ---------- 화면 도우미 (9주차 그대로) ---------- */

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    Object.entries(attrs).forEach(([k, v]) => {
      if (v === null || v === undefined || v === false) return;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, v);
    });
  }
  children.flat().forEach(c => {
    if (c === null || c === undefined || c === false) return;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  });
  return el;
}
function clean(list) { return list.flat().filter(c => c !== null && c !== undefined && c !== false && c !== ""); }
function put(el, ...children) { el.append(...clean(children)); return el; }
function fill(el, ...children) { el.replaceChildren(...clean(children)); return el; }

let toastTimer = null;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

function metricName(session, id) {
  const m = session.metrics.find(x => x.id === id);
  return m ? m.name : "(삭제된 지표)";
}
const pct = r => Math.round(r * 100) + "%";
const voteUrl = s => `${location.origin}/?s=${s.id}`;

function field(id, labelText, control, hintText, errText) {
  const errId = id + "-err";
  const hintId = hintText ? id + "-hint" : null;
  control.id = id;
  const described = [hintId, errText ? errId : null].filter(Boolean).join(" ");
  if (described) control.setAttribute("aria-describedby", described);
  else control.removeAttribute("aria-describedby");
  if (errText) control.setAttribute("aria-invalid", "true");
  else control.removeAttribute("aria-invalid");
  return h("div", { class: "field" },
    h("label", { for: id, text: labelText }),
    control,
    hintText ? h("div", { class: "hint", id: hintId, text: hintText }) : null,
    h("div", { class: "err", id: errId, text: errText || "" })
  );
}

async function copyText(text, okMessage) {
  try { await navigator.clipboard.writeText(text); toast(okMessage); }
  catch { prompt("아래 주소를 복사하세요.", text); }
}

/* ---------- 렌더링 ---------- */

function render() {
  renderBanner();
  renderHeader();
  renderSteps();
  const main = document.getElementById("main");
  fill(main);
  if (!sid()) { put(main, renderHome()); return; }
  if (!current) {
    put(main, netError
      ? h("section", { class: "panel" }, h("h2", { text: "발표를 열 수 없습니다" }), h("p", { text: netError }),
          h("div", { class: "actions" },
            h("button", { type: "button", class: "primary", onclick: load }, "다시 시도"),
            h("button", { type: "button", onclick: () => go(null) }, "발표 목록으로")))
      : h("p", { class: "muted", text: "불러오는 중…" }));
    return;
  }
  const s = current;
  if (!s.isOwner) { put(main, renderAudience(s)); return; }
  if (view.step === "setup") put(main, renderSetup(s));
  else if (view.step === "vote") put(main, renderVote(s));
  else if (view.step === "result") put(main, renderResult(s));
  else put(main, renderProfessor(s));
  if (view.step === "vote" && s.status === "open") startPolling(); else stopPolling();
}

function renderBanner() {
  const box = document.getElementById("banner");
  fill(box);
  if (!storageOk) {
    put(box, h("div", { class: "banner warn", role: "status" },
      h("p", null, h("b", { text: "이 브라우저는 저장이 막혀 있습니다." }),
        " 발표 기록은 서버에 남지만, 이 브라우저가 만든 사람이라는 표시와 투표 여부는 새로고침하면 사라집니다.")));
  }
  if (adminKey) {
    put(box, h("div", { class: "banner warn", role: "status" },
      h("p", null, h("b", { text: "관리자 모드" }), " · 발표와 표를 삭제할 수 있습니다. ",
        h("button", { type: "button", class: "link", onclick: () => {
          adminKey = ""; try { sessionStorage.removeItem(ADMIN_KEY); } catch { /* 무시 */ }
          toast("관리자 모드를 껐습니다."); load();
        } }, "관리자 모드 끄기"))));
  }
  if (current && current.isSample && sid()) {
    put(box, h("div", { class: "banner warn" }, h("p", { text: "예시 발표입니다. Faithfulness 외 수치와 표는 둘러보기용 가상 데이터입니다." })));
  }
}

function renderHeader() {
  const box = document.getElementById("sessionPick");
  fill(box);
  if (!sid()) return;
  const s = current;
  put(box,
    s ? h("span", { class: "badge " + (s.isOwner ? "owner" : ""), text: s.isOwner ? "만든 사람" : "청중" }) : null,
    s && s.isAdmin ? h("span", { class: "badge admin", text: "관리자" }) : null,
    h("button", { type: "button", onclick: () => go(null) }, "발표 목록"));
}

function renderSteps() {
  const ol = document.getElementById("steps");
  fill(ol);
  const s = current;
  const show = !!(sid() && s && s.isOwner);
  document.querySelector("nav").hidden = !show;
  if (!show) return;
  STEPS.forEach((st, i) => {
    const btn = h("button", { type: "button", onclick: () => {
      view.step = st.id; view.justVoted = false; render();
      document.getElementById("main").querySelector("h2")?.focus();
    } }, h("span", { class: "n", text: String(i + 1) }), st.label);
    if (view.step === st.id) btn.setAttribute("aria-current", "step");
    put(ol, h("li", null, btn));
  });
}

/* 첫 화면: 새 발표 · 발표 목록 · 관리자 */

const STATUS_TEXT = { draft: "준비 중", open: "투표 중", closed: "투표 끝" };

function renderHome() {
  const wrap = h("div");
  let topicErr = "";
  const intro = h("section", { class: "panel empty", "aria-labelledby": "emptyTitle" });
  function draw() {
    const topic = h("input", { type: "text", maxlength: String(LIMITS.topic), placeholder: "예: Self-RAG 법률 챗봇 평가 결과", autocomplete: "off" });
    const form = h("form", { novalidate: true, onsubmit: e => {
      e.preventDefault();
      const err = validateTopic(topic.value);
      if (err) { topicErr = err; draw(); intro.querySelector("#newTopic").focus(); return; }
      createSession(topic.value.trim());
    } },
      field("newTopic", "발표 주제", topic, "", topicErr),
      h("div", { class: "actions" },
        h("button", { type: "submit", class: "primary" }, "새 발표 만들기"),
        h("button", { type: "button", onclick: loadSample }, "예시 발표 불러오기"))
    );
    fill(intro,
      h("h2", { id: "emptyTitle", tabindex: "-1", text: "어떤 지표를 먼저 말할지, 청중 표로 정하세요" }),
      h("p", { class: "muted", text: "평가 지표가 여러 개인 발표에서 강조할 지표 하나를 고르는 도구입니다. 진행 순서는 이렇습니다." }),
      h("ol", { class: "flow" },
        h("li", { text: "주제와 지표를 등록하고, 강조할 지표를 임시로 고릅니다." }),
        h("li", { text: "모든 지표를 같은 분량으로, 강조 없이 연습 발표를 합니다." }),
        h("li", { text: "청중이 각자 휴대폰으로 QR 코드나 링크에 들어와 지표 순위를 매깁니다. 종이 표는 발표자가 옮겨 적습니다." }),
        h("li", { text: "투표를 닫고 \"n명 중 m명\" 결과를 보고 최종 지표를 정합니다." }),
        h("li", { text: "교수님 순위와 비교해 이 방식을 계속 쓸지 판단합니다." })
      ),
      form,
      h("p", { class: "small muted", style: "margin-top:16px", text: "발표 기록은 서버에 저장되어 다른 기기에서도 보입니다. 수정은 발표를 만든 브라우저에서만, 삭제는 관리자만 할 수 있습니다." })
    );
  }
  draw();
  put(wrap, intro);

  const list = h("section", { class: "panel", "aria-labelledby": "listTitle" }, h("h3", { id: "listTitle", text: "발표 목록" }));
  if (netError) put(list, h("div", { class: "banner error", role: "alert" }, h("p", { text: netError }),
    h("div", { class: "actions" }, h("button", { type: "button", onclick: load }, "다시 불러오기"))));
  if (sessions === null) put(list, h("p", { class: "muted", text: "불러오는 중…" }));
  else if (!sessions.length && !netError) put(list, h("p", { class: "muted", text: "아직 만든 발표가 없습니다." }));
  else if (sessions.length) {
    const ul = h("ul", { class: "session-list" });
    sessions.forEach(x => {
      put(ul, h("li", null,
        h("a", { href: `/?s=${x.id}`, onclick: e => { e.preventDefault(); go(x.id); } }, (x.isSample ? "[예시] " : "") + x.topic),
        ownerTokens[x.id] ? h("span", { class: "tag", text: "내가 만든 발표" }) : null,
        h("span", { class: "tag plain", text: STATUS_TEXT[x.status] }),
        h("span", { class: "small muted num", text: `표 ${x.voteCount}장` }),
        adminKey ? h("button", { type: "button", class: "danger", "aria-label": x.topic + " 삭제", onclick: () => deleteSession(x) }, "삭제") : null
      ));
    });
    put(list, ul);
  }
  put(wrap, list);
  put(wrap, renderAdminLogin());
  return wrap;
}

function renderAdminLogin() {
  if (adminKey) return null;
  const key = h("input", { type: "password", autocomplete: "off" });
  const err = h("div", { class: "err", role: "alert" });
  const form = h("form", { novalidate: true, onsubmit: async e => {
    e.preventDefault();
    const k = key.value.trim();
    if (!k) { err.textContent = "관리자 키를 입력하세요."; return; }
    const prev = adminKey;
    adminKey = k;
    try {
      await api("POST", "/api/admin/check");
      writeLocal(ADMIN_KEY, k, window.sessionStorage);
      toast("관리자 모드로 바꿨습니다.");
      load();
    } catch (ex) { adminKey = prev; err.textContent = ex.message; }
  } }, field("adminKey", "관리자 키", key, "발표와 표 삭제는 관리자만 할 수 있습니다."), err,
    h("div", { class: "actions" }, h("button", { type: "submit" }, "관리자 모드 켜기")));
  return h("details", { class: "panel" }, h("summary", { text: "관리자" }), form);
}

async function createSession(topic) {
  const data = await act(() => api("POST", "/api/sessions", { topic }), "발표를 만들었습니다.");
  if (!data) return;
  rememberOwner(data.session.id, data.ownerToken);
  history.pushState(null, "", `/?s=${data.session.id}`);
  current = data.session;
  view = { step: "setup", ballot: {}, justVoted: false, editMetricId: null };
  render();
}

async function loadSample() {
  const data = await act(() => api("POST", "/api/sessions/sample"), "예시 발표를 불러왔습니다. 결과 단계부터 둘러보세요.");
  if (!data) return;
  rememberOwner(data.session.id, data.ownerToken);
  history.pushState(null, "", `/?s=${data.session.id}`);
  current = data.session;
  view = { step: "result", ballot: {}, justVoted: false, editMetricId: null };
  render();
}

async function deleteSession(x) {
  if (!confirm(`'${x.topic}' 발표와 받은 표를 모두 삭제할까요? 되돌릴 수 없습니다.`)) return;
  const ok = await act(() => api("DELETE", `/api/sessions/${x.id}`, undefined, x.id), "발표를 삭제했습니다.");
  if (ok) { delete ownerTokens[x.id]; writeLocal(OWNER_KEY, ownerTokens); if (sid()) go(null); else load(); }
}

/* 1. 준비 (만든 사람) */

function renderSetup(s) {
  const sec = h("section", { "aria-labelledby": "setupTitle" });
  const locked = s.status !== "draft";
  const base = `/api/sessions/${s.id}`;
  put(sec,
    h("h2", { id: "setupTitle", tabindex: "-1", text: "준비" }),
    h("p", { class: "muted lead", text: "주제와 지표를 등록하고, 지금 생각에 가장 중요한 지표를 임시로 고릅니다." })
  );

  // 주제
  const topicIn = h("input", { type: "text", maxlength: String(LIMITS.topic), value: s.topic });
  const noteIn = h("textarea", { maxlength: String(LIMITS.note) }); noteIn.value = s.note || "";
  const topicPanel = h("form", { class: "panel", novalidate: true, onsubmit: e => {
    e.preventDefault();
    const err = validateTopic(topicIn.value);
    if (err) {
      topicPanel.querySelector("#topicIn-err").textContent = err;
      topicIn.setAttribute("aria-invalid", "true");
      topicIn.focus();
      return;
    }
    act(() => api("PATCH", base, { topic: topicIn.value.trim(), note: noteIn.value.trim() }, s.id), "주제를 저장했습니다.");
  } },
    h("h3", { text: "발표 주제" }),
    field("topicIn", "주제", topicIn, "", ""),
    field("noteIn", "프로젝트 맥락 메모 (선택)", noteIn, "청중이 누구인지, 프로젝트가 무엇을 하려는지 적어 두면 임시 선택에 도움이 됩니다. 청중 화면에는 보이지 않습니다."),
    h("div", { class: "actions" }, h("button", { type: "submit" }, "주제 저장"))
  );
  put(sec, topicPanel);

  // 지표
  const mp = h("div", { class: "panel" }, h("h3", { text: `지표 (${s.metrics.length}/${MAX_METRICS})` }));
  if (locked) put(mp, h("p", { class: "hint", text: "투표를 연 뒤에는 지표를 바꿀 수 없습니다. 이미 받은 표의 순위가 어긋나기 때문입니다." }));
  if (!s.metrics.length) put(mp, h("p", { class: "muted", text: "아직 지표가 없습니다. 발표에서 설명할 평가 지표를 추가하세요." }));
  else {
    const ul = h("ul", { class: "metric-list" });
    s.metrics.forEach(m => {
      if (view.editMetricId === m.id && !locked) { put(ul, h("li", null, metricForm(s, m))); return; }
      put(ul, h("li", null,
        h("div", { class: "body" },
          h("div", null, h("span", { class: "name", text: m.name }), m.score ? h("span", { class: "score", text: m.score }) : null,
            s.tentative && s.tentative.metricId === m.id ? h("span", { class: "tag", text: "임시 선택" }) : null),
          m.desc ? h("div", { class: "muted small", text: m.desc }) : h("div", { class: "muted small", text: "청중용 설명 없음" })
        ),
        h("div", { class: "actions" },
          h("button", { type: "button", disabled: locked, onclick: () => { view.editMetricId = m.id; render(); } }, "수정"),
          h("button", { type: "button", class: "danger", disabled: locked, "aria-label": m.name + " 빼기", onclick: () => {
            if (!confirm(`'${m.name}' 지표를 목록에서 뺄까요?`)) return;
            act(() => api("DELETE", `${base}/metrics/${m.id}`, undefined, s.id), "지표를 뺐습니다.");
          } }, "빼기"))
      ));
    });
    put(mp, ul);
  }
  if (!locked && view.editMetricId === null) {
    put(mp, h("h3", { text: "지표 추가", style: "margin-top:16px" }), metricForm(s, null));
  }
  put(sec, mp);

  // 임시 선택
  const tp = h("form", { class: "panel", novalidate: true });
  put(tp, h("h3", { text: "강조할 지표 임시로 고르기" }));
  if (s.metrics.length < 1) {
    put(tp, h("p", { class: "muted", text: "지표를 추가하면 고를 수 있습니다." }));
  } else {
    const sel = h("select", null, h("option", { value: "", text: "고르지 않음" }));
    s.metrics.forEach(m => {
      const o = h("option", { value: m.id, text: m.name });
      if (s.tentative && s.tentative.metricId === m.id) o.selected = true;
      put(sel, o);
    });
    const reason = h("textarea", { maxlength: "300", placeholder: "예: 법률 상담이라 근거 없는 답이 가장 위험하다" });
    reason.value = s.tentative ? s.tentative.reason || "" : "";
    put(tp,
      field("tentSel", "임시 강조 지표", sel),
      field("tentReason", "이 지표를 고른 이유", reason, "투표 뒤에 이 이유와 결과를 비교합니다. 투표가 끝나기 전에는 청중에게 보이지 않습니다."),
      h("div", { class: "actions" }, h("button", { type: "submit" }, "임시 선택 저장"))
    );
    tp.addEventListener("submit", e => {
      e.preventDefault();
      act(() => api("PUT", `${base}/tentative`, { metricId: sel.value || null, reason: reason.value.trim() }, s.id),
        sel.value ? "임시 선택을 저장했습니다." : "임시 선택을 비웠습니다.");
    });
  }
  put(sec, tp);

  // 연습 발표 안내 (REQ-003, 앱 밖 행동)
  put(sec, h("div", { class: "panel" },
    h("h3", { text: "다음: 강조 없이 연습 발표하기" }),
    h("p", { text: "투표 전에 모든 지표를 같은 분량과 같은 말투로 설명합니다. 임시로 고른 지표를 먼저 말하거나 더 길게 말하지 않습니다." }),
    h("div", { class: "actions" },
      h("button", { type: "button", class: "primary", onclick: () => { view.step = "vote"; render(); } }, "투표 받기로 이동"))
  ));

  // 관리 링크 · 삭제
  const ownerLink = `${voteUrl(s)}#owner=${ownerTokens[s.id]}`;
  put(sec, h("details", { class: "panel" },
    h("summary", { text: "다른 기기에서 이 발표 수정하기" }),
    h("p", { class: "small", text: "아래 관리 링크를 열면 그 브라우저도 만든 사람으로 인정됩니다. 청중에게 보여 주지 마세요. 이 브라우저의 기록을 지우면 수정 권한도 사라지므로, 필요하면 따로 보관해 두세요." }),
    h("div", { class: "actions" },
      h("button", { type: "button", onclick: () => copyText(ownerLink, "관리 링크를 복사했습니다.") }, "관리 링크 복사")),
    s.isAdmin ? h("div", { class: "actions", style: "margin-top:16px" },
      h("button", { type: "button", class: "danger", onclick: () => deleteSession(s) }, "이 발표 삭제 (관리자)")) : null
  ));
  return sec;
}

function metricForm(s, m) {
  const editing = !!m;
  const p = editing ? "em" : "nm";
  const name = h("input", { type: "text", maxlength: String(LIMITS.name), value: m ? m.name : "", placeholder: "예: Faithfulness" });
  const desc = h("input", { type: "text", maxlength: String(LIMITS.desc), value: m ? m.desc : "", placeholder: "청중이 이해할 수 있는 한 줄 설명" });
  const score = h("input", { type: "text", maxlength: String(LIMITS.score), value: m ? m.score : "", placeholder: "예: 0.872" });
  const form = h("form", { novalidate: true });
  function draw(errors) {
    fill(form,
      h("div", { class: "row" },
        h("div", null, field(p + "Name", "지표 이름", name, "", errors.name)),
        h("div", null, field(p + "Score", "결과 수치 (선택)", score, "", errors.score)),
        h("div", { class: "wide" }, field(p + "Desc", "청중용 설명 (선택)", desc, "투표지에 이 설명이 보입니다. 수치는 보이지 않습니다.", errors.desc))
      ),
      errors.count ? h("div", { class: "err", role: "alert", text: errors.count }) : null,
      h("div", { class: "actions" },
        h("button", { type: "submit", class: editing ? "primary" : "" }, editing ? "수정 저장" : "지표 추가"),
        editing ? h("button", { type: "button", onclick: () => { view.editMetricId = null; render(); } }, "취소") : null)
    );
  }
  draw({});
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const input = { name: name.value, desc: desc.value, score: score.value };
    const errors = validateMetric(input, s.metrics, editing ? m.id : null);
    if (hasErrors(errors)) {
      draw(errors);
      (errors.name ? name : errors.desc ? desc : errors.score ? score : name).focus();
      return;
    }
    const path = editing ? `/api/sessions/${s.id}/metrics/${m.id}` : `/api/sessions/${s.id}/metrics`;
    view.editMetricId = null;
    const ok = await act(() => api(editing ? "PATCH" : "POST", path, input, s.id), editing ? "지표를 수정했습니다." : "지표를 추가했습니다.");
    if (ok && !editing) document.getElementById("nmName")?.focus();
    if (!ok && editing) { view.editMetricId = m.id; render(); }
  });
  return form;
}

/* 2. 투표 받기 (만든 사람) */

function renderVote(s) {
  const sec = h("section", { "aria-labelledby": "voteTitle" });
  const inv = s.invalidCount || 0;
  put(sec,
    h("h2", { id: "voteTitle", tabindex: "-1", text: "투표 받기" }),
    h("p", { class: "muted lead" }, "받은 표 ", h("span", { class: "counter", id: "voteCounter", text: String(s.voteCount) }), "장",
      inv ? ` (무효 ${inv}장 포함)` : "", ". 결과는 투표를 닫은 뒤에 열립니다.")
  );
  const statusUrl = `/api/sessions/${s.id}/status`;

  if (s.status === "draft") {
    const enough = s.metrics.length >= MIN_METRICS;
    put(sec, h("div", { class: "panel" },
      h("h3", { text: "투표가 아직 열리지 않았습니다" }),
      enough
        ? h("p", { text: "연습 발표가 끝나면 투표를 엽니다. 연 뒤에는 지표를 바꿀 수 없습니다." })
        : h("p", { text: `투표를 열려면 지표가 ${MIN_METRICS}개 이상 필요합니다. 준비 단계에서 지표를 추가하세요.` }),
      !s.tentative && enough ? h("p", { class: "hint", text: "임시 강조 지표를 아직 고르지 않았습니다. 고르지 않아도 투표는 열 수 있습니다." }) : null,
      h("div", { class: "actions" },
        h("button", { type: "button", class: "primary", disabled: !enough, onclick: () => {
          view.ballot = {}; view.justVoted = false;
          act(() => api("POST", statusUrl, { status: "open" }, s.id), "투표를 열었습니다.");
        } }, "투표 열기"),
        !enough ? h("button", { type: "button", onclick: () => { view.step = "setup"; render(); } }, "준비로 돌아가기") : null)
    ));
    return sec;
  }

  if (s.status === "closed") {
    put(sec, h("div", { class: "panel" },
      h("h3", { text: "투표를 닫았습니다" }),
      h("p", { text: "받은 표로 결과를 확인하세요. 표를 더 받아야 하면 다시 열 수 있습니다." }),
      h("div", { class: "actions" },
        h("button", { type: "button", class: "primary", onclick: () => { view.step = "result"; render(); } }, "결과 보기"),
        h("button", { type: "button", onclick: () => {
          view.ballot = {}; view.justVoted = false;
          act(() => api("POST", statusUrl, { status: "open" }, s.id), "투표를 다시 열었습니다.");
        } }, "투표 다시 열기"))
    ));
    return sec;
  }

  // 열림: 청중에게 링크·QR 보여 주기
  const url = voteUrl(s);
  put(sec, h("div", { class: "panel" },
    h("h3", { text: "청중에게 보여 주세요" }),
    h("div", { class: "share" },
      h("img", { src: `/api/sessions/${s.id}/qr.svg`, alt: "청중용 투표 주소 QR 코드" }),
      h("div", null,
        h("p", { text: "휴대폰 카메라로 QR 코드를 찍거나 아래 주소로 들어오면 투표지가 열립니다. 이름은 받지 않고, 한 브라우저에서 한 번만 투표할 수 있습니다." }),
        h("code", { text: url }),
        h("div", { class: "actions" }, h("button", { type: "button", onclick: () => copyText(url, "투표 주소를 복사했습니다.") }, "주소 복사"))))
  ));

  // 종이 표 옮겨 적기
  const paper = h("details", { class: "panel", open: !!view.paperOpen,
    ontoggle: e => { view.paperOpen = e.target.open; } });
  put(paper, h("summary", { text: "종이 투표지 옮겨 적기" }));
  if (view.justVoted) {
    put(paper, h("div", { class: "done-screen", role: "status" },
      h("div", { class: "mark", "aria-hidden": "true", text: "✓" }),
      h("h3", { text: "기록했습니다" }),
      h("div", { class: "actions", style: "justify-content:center" },
        h("button", { type: "button", class: "primary", id: "nextBallot", onclick: () => { view.justVoted = false; view.ballot = {}; render(); document.getElementById("b-first")?.focus(); } }, "다음 표 입력"))));
    setTimeout(() => document.getElementById("nextBallot")?.focus(), 0);
  } else {
    put(paper, renderBallot(s, { paper: true }), renderInvalidRecord(s));
  }
  put(sec, paper);

  put(sec, h("div", { class: "panel" },
    h("h3", { text: "발표자용" }),
    h("p", { class: "small muted", text: "받은 표 수는 몇 초마다 자동으로 바뀝니다. 표를 모두 받았으면 투표를 닫으세요." }),
    h("div", { class: "actions" },
      h("button", { type: "button", class: "primary", onclick: async () => {
        await refreshCurrent();
        if (!confirm(`받은 표 ${current.voteCount}장으로 투표를 닫을까요?`)) return;
        view.justVoted = false;
        const ok = await act(() => api("POST", statusUrl, { status: "closed" }, s.id), "투표를 닫았습니다.");
        if (ok) { view.step = "result"; render(); }
      } }, "투표 닫기"))
  ));
  return sec;
}

/** 투표지. paper=true면 발표자가 종이 표를 옮겨 적는 것(토큰 없이 여러 장), 아니면 청중 본인의 한 표. */
function renderBallot(s, { paper = false } = {}) {
  const n = s.metrics.length;
  const ballot = view.ballot;
  const check = validateRanking(s.metrics, ballot);
  const dupSet = new Set(check.duplicates);
  const form = h("form", { class: (paper ? "" : "panel ") + "ballot", novalidate: true, "aria-labelledby": "ballotTitle" });
  put(form,
    h("h3", { id: "ballotTitle", text: paper ? "종이 표 한 장" : "투표지" }),
    h("p", { text: `방금 들은 발표에서 이 주제에 중요한 순서대로 1부터 ${n}까지 하나씩 매겨 주세요. 같은 숫자는 한 번만 쓸 수 있습니다. 이름은 받지 않습니다.` })
  );
  s.metrics.forEach((m, mi) => {
    const fs = h("fieldset", { class: dupSet.has(m.id) ? "conflict" : "" },
      h("legend", { text: m.name }),
      m.desc ? h("p", { class: "desc", text: m.desc }) : null);
    const ranks = h("div", { class: "ranks" });
    for (let r = 1; r <= n; r++) {
      const inp = h("input", { type: "radio", name: "rank-" + m.id, value: String(r), "aria-label": `${m.name} ${r}순위`,
        id: mi === 0 && r === 1 ? "b-first" : null,
        onchange: () => { view.ballot[m.id] = r; refreshBallot(form, s); } });
      if (ballot[m.id] === r) inp.checked = true;
      put(ranks, h("label", { class: "rank" }, inp, h("span", { "aria-hidden": "true", text: String(r) })));
    }
    put(fs, ranks, h("div", { class: "rank-label err", "data-for": m.id, text: dupSet.has(m.id) ? `${ballot[m.id]}순위를 다른 지표에도 매겼습니다.` : "" }));
    put(form, fs);
  });
  const msg = h("div", { class: "err", role: "alert", id: "ballotErr" });
  put(form, msg, h("div", { class: "actions" }, h("button", { type: "submit", class: "primary" }, paper ? "이 표 기록" : "제출")));
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const res = validateRanking(s.metrics, view.ballot);
    if (!res.ok) {
      const parts = [];
      if (res.missing.length) parts.push(`순위를 매기지 않은 지표: ${res.missing.map(id => metricName(s, id)).join(", ")}`);
      if (res.duplicates.length) parts.push("같은 순위를 두 지표 이상에 매겼습니다");
      msg.textContent = parts.join(" · ") + ". 고친 뒤 다시 제출하세요.";
      return;
    }
    const body = paper ? { ranks: { ...view.ballot } } : { ranks: { ...view.ballot }, voterToken: voterToken() };
    if (busy) return;
    busy = true;
    try {
      const d = await api("POST", `/api/sessions/${s.id}/votes`, body, paper ? s.id : undefined);
      current.voteCount = d.voteCount;
      if (!paper) rememberVoted(s.id);
      view.ballot = {}; view.justVoted = true;
      render();
    } catch (ex) {
      if (ex.data && ex.data.code === "already-voted") { rememberVoted(s.id); view.ballot = {}; view.justVoted = true; render(); toast(ex.message); }
      else if (ex.data && (ex.data.code === "closed" || ex.data.code === "not-open")) { toast(ex.message); await refreshCurrent(); }
      else msg.textContent = ex.message;
    } finally { busy = false; }
  });
  return form;
}

function refreshBallot(form, s) {
  const check = validateRanking(s.metrics, view.ballot);
  const dup = new Set(check.duplicates);
  form.querySelectorAll("fieldset").forEach((fs, i) => {
    const m = s.metrics[i];
    fs.classList.toggle("conflict", dup.has(m.id));
    fs.querySelector(".rank-label").textContent = dup.has(m.id) ? `${view.ballot[m.id]}순위를 다른 지표에도 매겼습니다.` : "";
  });
  const msg = form.querySelector("#ballotErr");
  if (msg) msg.textContent = "";
}

function renderInvalidRecord(s) {
  const reason = h("input", { type: "text", maxlength: String(LIMITS.invalidReason), placeholder: "예: 1순위를 두 개 적음" });
  const err = h("div", { class: "err", id: "invReason-err" });
  reason.id = "invReason";
  reason.setAttribute("aria-describedby", "invReason-err");
  return h("details", { style: "margin-top:16px" },
    h("summary", { text: "종이 투표지가 잘못 적혀 있나요?" }),
    h("p", { class: "small muted", text: "읽을 수 없거나 규칙대로 적히지 않은 종이 표는 무효표로 기록합니다. 받은 표 수에는 들어가고 집계에서는 빠집니다." }),
    h("label", { for: "invReason", text: "무효 사유" }), reason, err,
    h("div", { class: "actions" }, h("button", { type: "button", onclick: () => {
      const r = reason.value.trim();
      if (!r) { err.textContent = "무효 사유를 적어 주세요."; reason.setAttribute("aria-invalid", "true"); reason.focus(); return; }
      act(async () => {
        const d = await api("POST", `/api/sessions/${s.id}/votes`, { invalid: true, invalidReason: r }, s.id);
        current.voteCount = d.voteCount;
        current.invalidCount = (current.invalidCount || 0) + 1;
        return d;
      }, "무효표 1장을 기록했습니다.");
    } }, "무효표로 기록"))
  );
}

/* 3. 결과 */

function lockedPanel(title, text) {
  return h("div", { class: "panel" }, h("h3", { text: title }), h("p", { text }),
    h("div", { class: "actions" }, h("button", { type: "button", class: "primary", onclick: () => { view.step = "vote"; render(); } }, "투표 받기로 이동")));
}

function tieText(tally, s) {
  if (tally.tieRule === "second") {
    return `1순위 득표가 같은 지표가 있었습니다(${tally.leaderIds.map(id => metricName(s, id)).join(", ")}). 규칙에 따라 2순위 득표가 더 많은 지표를 최다 득표로 정했습니다.`;
  }
  if (tally.tieRule === "tie") {
    return `1순위와 2순위 득표가 모두 같아 공동 1위입니다(${tally.winnerIds.map(id => metricName(s, id)).join(", ")}). 발표자가 최종 결정에서 직접 고릅니다.`;
  }
  return "";
}

/** 집계 화면. 만든 사람·청중 공통. */
function renderTally(s) {
  const tally = s.tally;
  const frag = [];
  frag.push(h("p", { class: "muted lead" }, "받은 표 ", h("span", { class: "num", text: String(s.voteCount) }),
    "장 중 유효 ", h("span", { class: "num", text: String(tally.validCount) }), "장, 무효 ",
    h("span", { class: "num", text: String(tally.invalidCount) }), "장. 1순위 표만 셉니다."));
  const main = h("div", { class: "panel" });
  if (tally.validCount === 0) {
    put(main, h("h3", { text: "유효한 표가 없습니다" }),
      h("p", { text: s.isOwner ? "투표를 다시 열어 표를 받거나, 무효 처리한 표를 되돌리세요." : "발표자가 표를 더 받으면 결과가 나옵니다." }));
    frag.push(main);
    return frag;
  }
  const winnerId = tally.winnerIds.length === 1 ? tally.winnerIds[0] : null;
  const head = h("div", { class: "headline" });
  if (winnerId) {
    put(head,
      h("h3", { text: "1순위 최다 득표: " + metricName(s, winnerId) }),
      h("div", { class: "big", "aria-hidden": "true" }, String(tally.winnerFirst), h("small", { text: ` / ${tally.validCount}명` })),
      h("p", { text: `유효 ${tally.validCount}명 중 ${tally.winnerFirst}명(${pct(tally.winnerFirst / tally.validCount)})이 ${metricName(s, winnerId)}을(를) 1순위로 골랐습니다.` })
    );
  } else {
    put(head,
      h("h3", { text: "공동 1위: " + tally.winnerIds.map(id => metricName(s, id)).join(", ") }),
      h("div", { class: "big", "aria-hidden": "true" }, String(tally.winnerFirst), h("small", { text: ` / ${tally.validCount}명씩` })),
      h("p", { text: `유효 ${tally.validCount}명 중 각각 ${tally.winnerFirst}명이 1순위로 골랐습니다.` })
    );
  }
  const dots = h("ul", { class: "dots", "aria-hidden": "true" });
  for (let i = 0; i < tally.validCount; i++) put(dots, h("li", { class: i < tally.winnerFirst ? "on" : "" }));
  put(head, dots);
  put(main, head);
  const tt = tieText(tally, s);
  if (tt) put(main, h("div", { class: "banner warn", role: "status" }, h("p", { text: tt })));

  const bars = h("ul", { class: "bars" });
  tally.rows.slice().sort((a, b) => b.first - a.first || b.second - a.second).forEach(r => {
    const win = tally.winnerIds.includes(r.metricId);
    const bar = h("div", { class: "bar", "aria-hidden": "true" }, h("i", { style: `width:${(r.ratio * 100).toFixed(1)}%` }));
    put(bars, h("li", { class: win ? "win" : "" },
      h("span", { class: "label", text: metricName(s, r.metricId) }),
      bar,
      h("span", { class: "val" }, `${r.first}표 · ${pct(r.ratio)}`, h("span", { class: "sub", text: `2순위 ${r.second}표` }))
    ));
  });
  put(main, h("h3", { text: "지표별 1순위 득표", style: "margin-top:20px" }), bars);
  frag.push(main);
  return frag;
}

function renderResult(s) {
  const sec = h("section", { "aria-labelledby": "resTitle" }, h("h2", { id: "resTitle", tabindex: "-1", text: "결과" }));
  if (s.status !== "closed") {
    put(sec, lockedPanel(s.status === "open" ? "투표가 진행 중입니다" : "아직 투표를 열지 않았습니다",
      "결과는 투표를 닫은 뒤에만 보입니다. 투표 중 결과가 보이면 다음 사람의 선택에 영향을 줄 수 있습니다."));
    return sec;
  }
  put(sec, renderTally(s));
  put(sec, renderDecision(s, s.tally));
  put(sec, renderVoteList(s));
  return sec;
}

function renderDecision(s, tally) {
  const form = h("form", { class: "panel", novalidate: true });
  const winnerId = tally.winnerIds.length === 1 ? tally.winnerIds[0] : null;
  put(form, h("h3", { text: "최종 강조 지표 정하기" }),
    h("div", { class: "compare" },
      h("div", null, h("span", { class: "small muted", text: "처음 임시 선택" }),
        h("b", { text: s.tentative ? metricName(s, s.tentative.metricId) : "고르지 않음" }),
        s.tentative && s.tentative.reason ? h("span", { class: "small muted", text: s.tentative.reason }) : null),
      h("div", null, h("span", { class: "small muted", text: "청중 1순위 최다 득표" }),
        h("b", { text: tally.validCount ? (winnerId ? metricName(s, winnerId) : "공동 1위") : "유효 표 없음" }))
    ));
  if (s.tentative && winnerId) {
    put(form, h("p", { class: "small", text: s.tentative.metricId === winnerId
      ? "임시 선택과 청중 결과가 같습니다."
      : "임시 선택과 청중 결과가 다릅니다. 결과를 참고해 최종 지표를 정하세요." }));
  }
  const sel = h("select", null, h("option", { value: "", text: "고르세요" }));
  const preset = s.final ? s.final.metricId : winnerId;
  s.metrics.forEach(m => {
    const o = h("option", { value: m.id, text: m.name });
    if (preset === m.id) o.selected = true;
    put(sel, o);
  });
  const reason = h("textarea", { maxlength: String(LIMITS.reason), placeholder: "예: 청중 23명 중 12명이 1순위로 골랐고, 법률 상담은 근거 없는 답이 가장 위험하다. 나머지는 …" });
  reason.value = s.final ? s.final.reason : "";
  const err = h("div", { class: "err", role: "alert" });
  put(form,
    field("finalSel", "최종 강조 지표", sel, "발표에서 가장 먼저, 가장 길게 설명할 지표입니다."),
    field("finalReason", "나머지 지표가 덜 중요한 이유", reason, "발표에서 그대로 말할 수 있게 적어 두세요."),
    err,
    h("div", { class: "actions" }, h("button", { type: "submit", class: "primary" }, "최종 결정 저장")),
    s.final ? h("p", { class: "small muted", text: "저장됨: " + metricName(s, s.final.metricId) }) : null
  );
  form.addEventListener("submit", e => {
    e.preventDefault();
    if (!sel.value) { err.textContent = "최종 강조 지표를 고르세요."; sel.focus(); return; }
    act(() => api("PUT", `/api/sessions/${s.id}/final`, { metricId: sel.value, reason: reason.value.trim() }, s.id), "최종 결정을 저장했습니다.");
  });
  return form;
}

/** 받은 표 목록. 무효 처리·되돌리기는 만든 사람, 삭제는 관리자. */
function renderVoteList(s) {
  const votes = s.votes || [];
  const det = h("details", { class: "panel" }, h("summary", { text: `받은 표 ${votes.length}장 확인·정정` }));
  if (!votes.length) { put(det, h("p", { class: "muted", text: "받은 표가 없습니다." })); return det; }
  put(det, h("p", { class: "small muted", text: s.isAdmin
    ? "무효 처리는 받은 표 수에 남고 집계에서만 빠집니다. 삭제는 표 자체를 없앱니다(관리자)."
    : "잘못된 표는 무효 처리합니다. 받은 표 수에는 남고 집계에서만 빠집니다. 표 삭제는 관리자만 할 수 있습니다." }));
  const table = h("table", null, h("thead", null, h("tr", null,
    h("th", { scope: "col", text: "번호" }), h("th", { scope: "col", text: "1순위" }), h("th", { scope: "col", text: "받은 곳" }),
    h("th", { scope: "col", text: "상태" }), h("th", { scope: "col", text: "정정" }))));
  const tb = h("tbody");
  const base = `/api/sessions/${s.id}/votes`;
  votes.forEach((v, i) => {
    const top = topOfRanking(v.ranks);
    const fix = [];
    if (s.isOwner) {
      fix.push(v.invalid
        ? (v.ranks ? h("button", { type: "button", onclick: () =>
            act(() => api("PATCH", `${base}/${v.id}`, { invalid: false }, s.id), `${i + 1}번 표를 다시 유효로 바꿨습니다.`) }, "되돌리기") : null)
        : h("button", { type: "button", onclick: () => {
            const r = (prompt(`${i + 1}번 표를 무효 처리하는 사유를 적어 주세요.`) || "").trim();
            if (!r) { toast("사유가 없어 무효 처리하지 않았습니다."); return; }
            act(() => api("PATCH", `${base}/${v.id}`, { invalid: true, invalidReason: r }, s.id), `${i + 1}번 표를 무효 처리했습니다.`);
          } }, "무효 처리"));
    }
    if (s.isAdmin) {
      fix.push(h("button", { type: "button", class: "danger", onclick: () => {
        if (!confirm(`${i + 1}번 표를 삭제할까요? 되돌릴 수 없습니다.`)) return;
        act(() => api("DELETE", `${base}/${v.id}`, undefined, s.id), `${i + 1}번 표를 삭제했습니다.`);
      } }, "삭제"));
    }
    put(tb, h("tr", null,
      h("td", { class: "num", text: String(i + 1) }),
      h("td", { text: top ? metricName(s, top) : "—" }),
      h("td", { text: v.fromAudience ? "청중" : "종이" }),
      h("td", { text: v.invalid ? "무효 · " + v.invalidReason : "유효" }),
      h("td", null, h("div", { class: "actions", style: "margin:0" }, ...fix))
    ));
  });
  put(table, tb);
  put(det, h("div", { class: "table-scroll" }, table));
  return det;
}

/* 4. 교수님 비교 */

const VERDICT_TEXT = {
  success: { label: "성공", suggest: "keep", body: "교수님 1순위 지표가 최다 득표이고, 유효 표의 50% 이상이 같은 지표를 1순위로 골랐습니다." },
  ambiguous: { label: "애매", suggest: "reduce", body: "교수님 1순위 지표가 최다 득표에 들었지만 50%에 못 미치거나 공동 최다입니다." },
  fail: { label: "실패", suggest: "change", body: "청중 최다 득표 지표가 교수님 1순위와 다릅니다." }
};
const DECISIONS = [
  { id: "keep", label: "유지", text: "B 방식을 그대로 둔다. 투표 결과를 발표의 근거로 쓴다." },
  { id: "reduce", label: "축소", text: "투표 결과를 발표의 근거로는 쓰지 않고, 내 판단을 확인하는 데만 쓴다." },
  { id: "change", label: "변경", text: "B를 접고 A로 간다. 투표 없이 주제를 보고 스스로 판단한다." }
];

function renderJudge(s) {
  const j = s.judge;
  const profTop = topOfRanking(s.professor);
  const cp = h("div", { class: "panel" });
  if (!j) { put(cp, h("h3", { text: "유효한 표가 없어 판정할 수 없습니다" })); return cp; }
  const vt = VERDICT_TEXT[j.verdict];
  const topVoted = s.tally.leaderIds.map(id => metricName(s, id)).join(", ");
  put(cp,
    h("h3", { text: "실험 판정" }),
    h("div", { class: "verdict " + j.verdict, text: vt.label }),
    h("p", { text: vt.body }),
    h("div", { class: "compare" },
      h("div", null, h("span", { class: "small muted", text: "교수님 1순위" }), h("b", { text: metricName(s, profTop) })),
      h("div", null, h("span", { class: "small muted", text: s.tally.leaderIds.length > 1 ? "청중 1순위 공동 최다" : "청중 1순위 최다 득표" }), h("b", { text: topVoted }))
    ),
    h("p", { class: "num" }, `유효 ${j.n}명 중 ${j.m}명(${pct(j.ratio)})이 교수님 1순위와 같은 지표를 1순위로 골랐습니다. 성공 기준은 50% 이상이면서 그 지표가 단독 최다 득표인 경우입니다.`),
    h("p", { class: "small muted", text: "한계: 연습 발표 1회, 교수님 1명의 판단입니다. 교수님이 심사위원 전체를 대표한다는 것은 가정입니다." })
  );
  return cp;
}

function renderProfessor(s) {
  const sec = h("section", { "aria-labelledby": "profTitle" },
    h("h2", { id: "profTitle", tabindex: "-1", text: "교수님 비교" }),
    h("p", { class: "muted lead", text: "같은 발표에 대해 교수님께 따로 받은 지표 순위와 청중 결과를 비교해, 이 방식을 계속 쓸지 판단합니다." }));

  const n = s.metrics.length;
  const draft = Object.assign({}, s.professor || {});
  const form = h("form", { class: "panel ballot", novalidate: true });
  put(form, h("h3", { text: "교수님 순위" }));
  if (n < MIN_METRICS) {
    put(form, h("p", { class: "muted", text: `지표가 ${MIN_METRICS}개 이상 있어야 입력할 수 있습니다.` }));
    put(sec, form);
  } else {
    if (s.status !== "closed" && s.professor) {
      put(form, h("p", { class: "small", text: "입력됨. 청중에게 보이지 않도록 투표가 끝날 때까지 접어 둡니다. 서버도 투표가 끝나기 전에는 청중에게 보내지 않습니다." }));
    }
    const body = h("div", { hidden: s.status !== "closed" && !!s.professor });
    s.metrics.forEach(m => {
      const fs = h("fieldset", null, h("legend", { text: m.name }));
      const ranks = h("div", { class: "ranks" });
      for (let r = 1; r <= n; r++) {
        const inp = h("input", { type: "radio", name: "prof-" + m.id, value: String(r), "aria-label": `교수님 ${m.name} ${r}순위`,
          onchange: () => { draft[m.id] = r; } });
        if (draft[m.id] === r) inp.checked = true;
        put(ranks, h("label", { class: "rank" }, inp, h("span", { "aria-hidden": "true", text: String(r) })));
      }
      put(fs, ranks);
      put(body, fs);
    });
    const err = h("div", { class: "err", role: "alert" });
    put(body, err, h("div", { class: "actions" }, h("button", { type: "submit" }, "교수님 순위 저장")));
    put(form, body);
    if (body.hidden) {
      const reveal = h("div", { class: "actions" });
      put(reveal, h("button", { type: "button", onclick: () => {
        if (!confirm("청중이 화면을 볼 수 있다면 열지 마세요. 교수님 순위를 열까요?")) return;
        body.hidden = false; reveal.remove();
      } }, "교수님 순위 열어 보기"));
      put(form, reveal);
    }
    form.addEventListener("submit", e => {
      e.preventDefault();
      const res = validateRanking(s.metrics, draft);
      if (!res.ok) { err.textContent = "모든 지표에 서로 다른 순위를 하나씩 매겨 주세요."; return; }
      act(() => api("PUT", `/api/sessions/${s.id}/professor`, { ranks: draft }, s.id), "교수님 순위를 저장했습니다.");
    });
    put(sec, form);
  }

  if (s.status !== "closed") {
    put(sec, h("div", { class: "panel" }, h("h3", { text: "비교는 투표를 닫은 뒤에 열립니다" }),
      h("p", { text: "PRD 실험 방법대로 교수님 답은 청중 투표가 끝난 뒤에 공개합니다." })));
    return sec;
  }
  if (!s.professor || !validateRanking(s.metrics, s.professor).ok) {
    put(sec, h("div", { class: "panel" }, h("h3", { text: "교수님 순위를 입력하면 비교할 수 있습니다" }),
      h("p", { class: "muted", text: "위에서 모든 지표의 순위를 저장하세요." })));
    return sec;
  }
  put(sec, renderJudge(s));
  if (!s.judge) return sec;

  const vt = VERDICT_TEXT[s.judge.verdict];
  const df = h("form", { class: "panel", novalidate: true });
  const currentDecision = s.experiment ? s.experiment.decision : vt.suggest;
  const group = h("div", { class: "choices", role: "radiogroup", "aria-labelledby": "decTitle" });
  DECISIONS.forEach(d => {
    const inp = h("input", { type: "radio", name: "decision", value: d.id });
    if (currentDecision === d.id) inp.checked = true;
    put(group, h("label", null, inp, h("span", null, h("b", { text: d.label }), d.id === vt.suggest ? " (판정에 따른 결정)" : "", h("br"), h("span", { class: "small muted", text: d.text }))));
  });
  const note = h("textarea", { maxlength: String(LIMITS.reason), placeholder: "예: 교수님은 법률 분야라 Faithfulness를 가장 중요하게 봤다" });
  note.value = s.experiment ? s.experiment.note : "";
  put(df, h("h3", { id: "decTitle", text: "이 방식을 계속 쓸까요?" }), group,
    field("expNote", "메모 (선택)", note),
    h("div", { class: "actions" }, h("button", { type: "submit", class: "primary" }, "결정 저장")));
  if (s.experiment && s.experiment.decision !== vt.suggest) {
    put(df, h("p", { class: "small", text: "판정과 다른 결정을 저장했습니다. 메모에 이유를 남겨 두세요." }));
  }
  df.addEventListener("submit", e => {
    e.preventDefault();
    const picked = df.querySelector("input[name=decision]:checked");
    if (!picked) return;
    act(() => api("PUT", `/api/sessions/${s.id}/experiment`, { decision: picked.value, note: note.value.trim() }, s.id), "결정을 저장했습니다.");
  });
  put(sec, df);
  return sec;
}

/* ---------- 청중 화면 ---------- */

function renderAudience(s) {
  const sec = h("section", { "aria-labelledby": "audTitle" },
    h("h2", { id: "audTitle", tabindex: "-1", text: s.topic }));

  if (s.status === "draft") {
    put(sec, h("div", { class: "panel", role: "status" },
      h("h3", { text: "아직 투표가 열리지 않았습니다" }),
      h("p", { text: "발표자가 투표를 열면 이 화면이 자동으로 투표지로 바뀝니다." })));
    startPolling();
  } else if (s.status === "open") {
    if (view.justVoted || voted.includes(s.id)) {
      put(sec, h("div", { class: "panel done-screen", role: "status" },
        h("div", { class: "mark", "aria-hidden": "true", text: "✓" }),
        h("h3", { text: "제출했습니다" }),
        h("p", { class: "muted", text: "발표자가 투표를 닫으면 이 화면에 결과가 나옵니다." })));
      startPolling();
    } else {
      put(sec, renderBallot(s));
      stopPolling();
    }
  } else {
    stopPolling();
    put(sec, renderTally(s));
    if (s.final) {
      put(sec, h("div", { class: "panel" }, h("h3", { text: "발표자의 최종 결정" }),
        h("p", null, h("b", { text: metricName(s, s.final.metricId) }), "을(를) 가장 먼저 설명합니다."),
        s.final.reason ? h("p", { class: "muted", text: s.final.reason }) : null));
    }
    if (s.professor && s.judge) put(sec, renderJudge(s));
    if (s.isAdmin) put(sec, renderVoteList(s));
    put(sec, h("div", { class: "actions" }, h("button", { type: "button", onclick: refreshCurrent }, "결과 새로고침")));
  }

  if (s.isAdmin) {
    put(sec, h("div", { class: "panel" }, h("h3", { text: "관리자" }),
      h("div", { class: "actions" }, h("button", { type: "button", class: "danger", onclick: () => deleteSession(s) }, "이 발표 삭제"))));
  }
  put(sec, h("p", { class: "small muted", style: "margin-top:16px", text: "이 발표를 만든 브라우저가 아니라서 보기와 투표만 할 수 있습니다." }));
  return sec;
}

load();
