CREATE TABLE ai_context_summaries (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL DEFAULT 0,
  user_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  pending_json TEXT,
  updated_at TEXT NOT NULL,
  next_attempt_at TEXT,
  PRIMARY KEY (bot_id, chat_id, thread_id, user_id)
);
CREATE INDEX ai_context_summaries_member ON ai_context_summaries(bot_id, user_id);
CREATE INDEX ai_context_summaries_updated ON ai_context_summaries(updated_at);
