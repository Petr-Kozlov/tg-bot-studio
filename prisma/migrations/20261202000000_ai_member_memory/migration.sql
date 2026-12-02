CREATE TABLE ai_member_profiles (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  username TEXT,
  address_as TEXT,
  facts_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, chat_id, user_id)
);

CREATE INDEX ai_member_profiles_member ON ai_member_profiles(bot_id, user_id);

CREATE TABLE ai_member_extractions (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  member_key TEXT NOT NULL,
  day INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 0,
  last_extracted_at REAL,
  deleted_at REAL,
  updated_at REAL NOT NULL,
  PRIMARY KEY (bot_id, member_key)
);
CREATE INDEX ai_member_extractions_updated ON ai_member_extractions(updated_at);

CREATE TABLE ai_chat_messages (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL DEFAULT 0,
  message_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, chat_id, message_id)
);
CREATE INDEX ai_chat_messages_thread_message ON ai_chat_messages(bot_id, chat_id, thread_id, message_id);
CREATE INDEX ai_chat_messages_member ON ai_chat_messages(bot_id, user_id);
CREATE INDEX ai_chat_messages_time ON ai_chat_messages(created_at);
