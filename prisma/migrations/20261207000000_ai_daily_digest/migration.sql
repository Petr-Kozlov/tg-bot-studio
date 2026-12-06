CREATE TABLE ai_daily_stats (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  day TEXT NOT NULL,
  user_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bot_id, chat_id, day, user_id)
);
CREATE INDEX ai_daily_stats_member ON ai_daily_stats(bot_id, user_id);
CREATE INDEX ai_daily_stats_day ON ai_daily_stats(day);

CREATE TABLE ai_daily_notes (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  day TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, chat_id, day)
);
CREATE INDEX ai_daily_notes_day ON ai_daily_notes(day);

CREATE TABLE ai_daily_digests (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  day TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  message_id INTEGER,
  next_attempt_at TEXT,
  PRIMARY KEY (bot_id, chat_id, day)
);
CREATE INDEX ai_daily_digests_day ON ai_daily_digests(day);
