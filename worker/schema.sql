-- 利用記録のテーブル（Worker が最初に使うときにも自動で作ります。手で作るときは：
--   npx wrangler d1 execute gpt-live-tab-share --remote --file=schema.sql ）
CREATE TABLE IF NOT EXISTS sessions (
  rid TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  started INTEGER NOT NULL DEFAULT 0,
  ended INTEGER NOT NULL DEFAULT 0,
  seconds INTEGER NOT NULL DEFAULT 0,
  kind TEXT,
  mode TEXT,       -- この版では「話しかけ方」（ask・hint・guide）
  character TEXT,  -- この版では「あなたの慣れ」（beginner・user・expert）
  reason TEXT,
  openai_session_id TEXT,
  owner TEXT,      -- Access の発行元と利用者 ID から生成。既存の行は NULL
  usage_modes TEXT, -- 開始日と翌日の音声・映像・待機秒数（JSON）
  next_day TEXT,  -- 4時間以内に日付が変わる場合の翌日
  day_seconds INTEGER,  -- 開始日の日付境界までの秒数
  parent_rid TEXT  -- 再接続元。1件の会話から重複して再開しない
);
CREATE INDEX IF NOT EXISTS sessions_day_owner ON sessions(day, owner);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_rid);
CREATE INDEX IF NOT EXISTS sessions_next_owner ON sessions(next_day, owner);
CREATE INDEX IF NOT EXISTS sessions_active ON sessions(owner, last_seen) WHERE started = 1 AND ended = 0;
