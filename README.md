# 지표의 중요도

AI/ML 프로젝트 결과를 발표하는 학부생이, 강조 없는 연습 발표 뒤 **청중 투표**로 먼저 말할 지표를 정하는 서비스.
9주차 「발표 지표 투표판」(한 브라우저 localStorage)을 **화면 + 서버 + DB**로 옮겨, 청중이 각자 휴대폰으로 투표할 수 있게 했다.

| 구분 | 선택 |
|---|---|
| 화면 | HTML + 바닐라 JS (9주차 화면 그대로, `public/`) |
| 서버 | Node.js 22 `node:http` (`server.mjs`) — 화면 파일과 API를 한 서버가 낸다 |
| DB | PostgreSQL (로컬: Docker / 배포: Neon) |
| 배포 | Render Web Service + Neon |

## 구조

```text
metric-vote/
├── server.mjs          ← 서버: 화면 파일 + /api/… + /health
├── db.mjs              ← DB 연결 (DATABASE_URL 또는 PG* 값)
├── db/schema.sql       ← 테이블 3개: sessions · metrics · votes
├── scripts/init-db.mjs ← 테이블 만들기 (npm run db:init)
├── public/
│   ├── index.html
│   ├── style.css
│   ├── app.js          ← 화면 (서버에 요청)
│   └── logic.js        ← 검증·집계 규칙. 화면과 서버가 같은 파일을 쓴다
├── test/api.test.mjs   ← API 검사 (로컬·배포 주소 모두)
├── compose.yaml        ← 로컬 DB(Postgres) + Adminer
└── .env.example
```

## 로컬 실행

Docker Desktop이 켜져 있어야 한다.

```bash
cp .env.example .env          # 이미 있으면 덮어쓰지 않는다
docker compose up -d          # DB + Adminer(http://localhost:18091)
npm ci
npm run db:init               # 테이블 준비 완료: metrics, sessions, votes
npm start                     # http://localhost:18090
```

다른 터미널에서 검사:

```bash
ADMIN_KEY=local-admin-key npm test      # Windows PowerShell: $env:ADMIN_KEY="local-admin-key"; npm test
```

같은 와이파이의 휴대폰에서 `http://내PC의IP:18090` 으로 들어가 청중 투표를 미리 시험할 수 있다.

## 권한

| 누가 | 할 수 있는 것 | 확인 방법 |
|---|---|---|
| 누구나 (청중) | 발표 목록·발표 보기, 새 발표 만들기, 열린 투표에 한 표 | 같은 브라우저는 한 발표에 한 표 (투표 토큰) |
| 만든 사람 | 주제·지표·임시 선택 수정, 투표 열기/닫기, 종이 표 옮겨 적기, **무효 처리**, 최종 결정, 교수님 순위 | 발표를 만든 브라우저에 저장된 만든 사람 토큰 (`X-Owner-Token`) · 관리 링크로 다른 기기에 옮길 수 있음 |
| 관리자 | 발표 삭제, 표 삭제 | 서버 환경변수 `ADMIN_KEY` (`X-Admin-Key`) · 첫 화면 맨 아래 「관리자」 |

투표가 닫히기 전에는 서버가 청중에게 결과·임시 선택·교수님 순위를 보내지 않는다.

## API

| 요청 | 누가 | 성공 | 주요 오류 |
|---|---|---|---|
| `GET /health` | 누구나 | 200 `{ok:true, db:true}` | DB 끊김 503 |
| `GET /api/sessions` | 누구나 | 200 목록 | |
| `POST /api/sessions` `{topic}` | 누구나 | 201 `{session, ownerToken}` | 주제 오류 400 · JSON 아님 415 |
| `POST /api/sessions/sample` | 누구나 | 201 예시 발표 | |
| `GET /api/sessions/:id` | 누구나 (권한별로 다르게 보임) | 200 | 없음 404 |
| `PATCH /api/sessions/:id` `{topic, note}` | 만든 사람 | 200 | 403 |
| `POST /api/sessions/:id/metrics` · `PATCH`·`DELETE …/metrics/:mid` | 만든 사람, 준비 중에만 | 201/200 | 같은 이름 400 · 투표 연 뒤 409 |
| `PUT /api/sessions/:id/tentative` | 만든 사람 | 200 | |
| `POST /api/sessions/:id/status` `{status:"open"\|"closed"}` | 만든 사람 | 200 | 지표 2개 미만 409 |
| `POST /api/sessions/:id/votes` `{ranks, voterToken}` | 청중 | 201 | 잘못된 순위 400 · 열리기 전/닫힌 뒤 409 · 이미 투표 409 |
| `POST /api/sessions/:id/votes` `{ranks}` 또는 `{invalid:true, invalidReason}` | 만든 사람 (종이 표) | 201 | |
| `PATCH /api/sessions/:id/votes/:vid` `{invalid, invalidReason}` | 만든 사람 | 200 | |
| `DELETE /api/sessions/:id/votes/:vid` | 관리자 | 200 | 403 |
| `PUT /api/sessions/:id/final` · `/professor` · `/experiment` | 만든 사람 | 200 | 닫기 전 409 |
| `DELETE /api/sessions/:id` | 관리자 | 200 `{deleted:true}` | 403 |
| `GET /api/sessions/:id/qr.svg` | 누구나 | 투표 주소 QR | |

## 배포 (Neon + Render)

### 1. GitHub에 올리기

GitHub Desktop에서 이 폴더를 새 저장소로 올린다. `.env`는 `.gitignore`에 있어 올라가지 않는다.

### 2. Neon에서 DB 만들기

1. https://console.neon.tech → **New Project** (Region은 Singapore 등 가까운 곳)
2. **Connect** 버튼 → 연결 문자열(`postgresql://…?sslmode=require&channel_binding=require`)을 복사한다.
   이 문자열에 비밀번호가 들어 있다. 문서·캡처·AI 대화에 붙이지 않는다.

### 3. Render에서 서버 만들기

1. https://dashboard.render.com → **New → Web Service** → GitHub 저장소 선택
2. 설정

   | 항목 | 값 |
   |---|---|
   | Language | Node |
   | Build Command | `npm ci && npm run db:init` |
   | Start Command | `npm start` |
   | Instance Type | Free |
   | Health Check Path | `/health` (Advanced) |

3. **Environment Variables**

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | Neon 연결 문자열 |
   | `ADMIN_KEY` | 길고 추측하기 어려운 값 (예: 비밀번호 생성기 20자) |

4. **Deploy** → 로그에 `테이블 준비 완료: metrics, sessions, votes`와 `지표의 중요도: http://localhost:…`가 보이면 성공.

### 4. 배포 확인

```bash
curl https://내주소.onrender.com/health        # {"ok":true,"db":true}
BASE_URL=https://내주소.onrender.com ADMIN_KEY=내관리자키 npm test
```

PowerShell: `$env:BASE_URL="https://내주소.onrender.com"; $env:ADMIN_KEY="내관리자키"; npm test`

브라우저에서는 PC로 새 발표를 만들고 투표를 연 뒤, 휴대폰으로 QR을 찍어 투표 → PC에서 받은 표 수가 바뀌는지 → 투표 닫기 → 휴대폰에 결과가 뜨는지 본다.
Neon 콘솔의 **Tables**에서 `votes` 행이 늘었는지도 확인한다.

### 막힐 때

| 증상 | 확인할 것 |
|---|---|
| 빌드 로그에 `테이블을 만들지 못했습니다` | `DATABASE_URL` 값 앞뒤 공백·따옴표, Neon 프로젝트가 켜져 있는지 |
| `channel_binding` 관련 오류 | 연결 문자열 끝의 `&channel_binding=require`를 지우고 다시 배포 |
| `/health`가 503 | 서버는 떴지만 DB 연결 실패. Render 로그의 `DB connection:` 줄 확인 |
| 첫 접속이 30초~1분 걸림 | 무료 Render는 15분 동안 요청이 없으면 잠든다. **발표 2~3분 전에 주소를 한 번 열어 둔다** |
| 삭제 버튼이 안 보임 | 첫 화면 맨 아래 「관리자」에 `ADMIN_KEY` 값을 넣었는지 |
