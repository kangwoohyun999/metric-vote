-- 지표의 중요도 · DB 구조
-- 여러 번 실행해도 안전하다 (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS sessions (
  id                  uuid PRIMARY KEY,
  topic               text NOT NULL CHECK (char_length(topic) BETWEEN 1 AND 80),
  note                text NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  owner_token_hash    text NOT NULL,                       -- 만든 사람 확인용. 원문 토큰은 저장하지 않는다
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  is_sample           boolean NOT NULL DEFAULT false,
  tentative_metric_id uuid,
  tentative_reason    text NOT NULL DEFAULT '' CHECK (char_length(tentative_reason) <= 300),
  final_metric_id     uuid,
  final_reason        text NOT NULL DEFAULT '' CHECK (char_length(final_reason) <= 500),
  final_decided_at    timestamptz,
  professor_ranks     jsonb,                               -- 투표를 닫기 전에는 만든 사람에게만 보낸다
  experiment_decision text CHECK (experiment_decision IN ('keep', 'reduce', 'change')),
  experiment_note     text NOT NULL DEFAULT '' CHECK (char_length(experiment_note) <= 500),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS metrics (
  id          uuid PRIMARY KEY,
  session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 120),
  score       text NOT NULL DEFAULT '' CHECK (char_length(score) <= 20),
  position    integer NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS metrics_session_idx ON metrics (session_id, position);

CREATE TABLE IF NOT EXISTS votes (
  id               uuid PRIMARY KEY,
  session_id       uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  ranks            jsonb,                                   -- 종이 무효표는 NULL
  invalid          boolean NOT NULL DEFAULT false,
  invalid_reason   text NOT NULL DEFAULT '' CHECK (char_length(invalid_reason) <= 80),
  voter_token_hash text,                                    -- 청중 브라우저 표시. 발표자가 옮겨 적은 종이 표는 NULL
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS votes_session_idx ON votes (session_id, created_at);
-- 같은 브라우저(같은 투표 토큰)는 한 발표에 한 표만 (빈칸 3-A)
CREATE UNIQUE INDEX IF NOT EXISTS votes_one_per_voter
  ON votes (session_id, voter_token_hash) WHERE voter_token_hash IS NOT NULL;
