-- 编剧室 3b：轮值主笔、提案、闸门默许通过 / 表决
-- （docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步）。
-- 只对多于一个写作者（发起人 + 共创者）的书生效；个人创作的书不写这些表。

-- 每本书的编剧室规则：按章还是按卷轮值、异议窗口与表决窗口多长。
CREATE TABLE IF NOT EXISTS book_room_settings (
  book_id        TEXT PRIMARY KEY,
  rotation_unit  TEXT NOT NULL DEFAULT 'chapter' CHECK (rotation_unit IN ('chapter','volume')),
  objection_hours INTEGER NOT NULL DEFAULT 12 CHECK (objection_hours BETWEEN 1 AND 168),
  vote_hours     INTEGER NOT NULL DEFAULT 12 CHECK (vote_hours BETWEEN 1 AND 168),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 换班：某个单元（如 chapter:5 / volume:2）指定由谁当主笔。
CREATE TABLE IF NOT EXISTS book_pen_override (
  book_id    TEXT NOT NULL,
  unit_key   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  set_by     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, unit_key)
);

-- 提案：成员对某个单元（或整本书，unit_key=''）的剧情意见，进当值主笔生成时的上下文。
CREATE TABLE IF NOT EXISTS book_proposal (
  id             BIGSERIAL PRIMARY KEY,
  book_id        TEXT NOT NULL,
  unit_key       TEXT NOT NULL DEFAULT '',
  author_user_id TEXT NOT NULL,
  content        TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','adopted','dismissed')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS book_proposal_book_idx ON book_proposal(book_id, status, created_at);

-- 闸门评审：主笔提交一个闸门 → 异议窗口 → （有异议）表决 → 通过 / 打回。
CREATE TABLE IF NOT EXISTS book_gate_review (
  id                 BIGSERIAL PRIMARY KEY,
  book_id            TEXT NOT NULL,
  loop_id            TEXT NOT NULL,
  step_id            TEXT NOT NULL,
  unit_key           TEXT NOT NULL DEFAULT '',
  pen_holder         TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'objection' CHECK (status IN ('objection','voting','passed','rejected')),
  feedback           TEXT NOT NULL DEFAULT '',
  objection_deadline TIMESTAMPTZ NOT NULL,
  vote_deadline      TIMESTAMPTZ,
  decision_reason    TEXT NOT NULL DEFAULT '',
  decided_at         TIMESTAMPTZ,
  applied_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 同一个闸门同一时刻只有一场进行中的评审。
CREATE UNIQUE INDEX IF NOT EXISTS book_gate_review_active_uniq
  ON book_gate_review(book_id, loop_id, step_id) WHERE status IN ('objection','voting');
CREATE INDEX IF NOT EXISTS book_gate_review_due_idx ON book_gate_review(status, objection_deadline, vote_deadline);

CREATE TABLE IF NOT EXISTS book_gate_vote (
  review_id  BIGINT NOT NULL,
  user_id    TEXT NOT NULL,
  choice     TEXT NOT NULL CHECK (choice IN ('approve','reject')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (review_id, user_id)
);
