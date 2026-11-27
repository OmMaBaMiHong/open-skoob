CREATE TABLE IF NOT EXISTS studio_agent_jobs (
 id text PRIMARY KEY, user_id text NOT NULL, request_key text NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','running','completed')),
 response jsonb, http_status integer, expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(user_id,request_key)
);

CREATE TABLE IF NOT EXISTS studio_task_snapshots (
 user_id text NOT NULL, session_id text NOT NULL, snapshot jsonb NOT NULL,
 updated_at bigint NOT NULL, expires_at timestamptz NOT NULL,
 cancel_requested boolean NOT NULL DEFAULT false, PRIMARY KEY(user_id,session_id)
);

ALTER TABLE chat_session ADD COLUMN IF NOT EXISTS message_count integer NOT NULL DEFAULT 0;
ALTER TABLE chat_session ADD COLUMN IF NOT EXISTS round_count integer NOT NULL DEFAULT 0;
ALTER TABLE chat_session ADD COLUMN IF NOT EXISTS last_content text;
ALTER TABLE chat_session ADD COLUMN IF NOT EXISTS last_sender text;
CREATE INDEX IF NOT EXISTS chat_message_session_round ON chat_message(session_id,round);
UPDATE chat_session s SET
 message_count=(SELECT count(*) FROM chat_message WHERE session_id=s.id),
 round_count=(SELECT count(DISTINCT round) FROM chat_message WHERE session_id=s.id),
 last_content=(SELECT content FROM chat_message WHERE session_id=s.id ORDER BY seq DESC LIMIT 1),
 last_sender=(SELECT sender_name FROM chat_message WHERE session_id=s.id ORDER BY seq DESC LIMIT 1);
