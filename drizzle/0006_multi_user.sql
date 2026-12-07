-- Multi-user phase (design doc 2026-12-05):
--   * Better Auth standard tables (user/session/account/verification)
--   * per-user progress split out of the shared content tables
--     (plan_tasks/course_lessons lose done+done_at, paper_sessions loses
--     status+scores; the live data was verified all-zero beforehand)
--   * study_logs/materials gain user_id
--   * registration_codes + code_redemptions, mail_log
CREATE TABLE user (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  image TEXT,
  created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
  updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
  role TEXT,
  banned INTEGER DEFAULT 0,
  ban_reason TEXT,
  ban_expires INTEGER
);
--> statement-breakpoint
CREATE TABLE session (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
  updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
  ip_address TEXT,
  user_agent TEXT,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  impersonated_by TEXT
);
--> statement-breakpoint
CREATE INDEX session_userId_idx ON session (user_id);
--> statement-breakpoint
CREATE TABLE account (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  access_token TEXT,
  refresh_token TEXT,
  id_token TEXT,
  access_token_expires_at INTEGER,
  refresh_token_expires_at INTEGER,
  scope TEXT,
  password TEXT,
  created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
  updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
);
--> statement-breakpoint
CREATE INDEX account_userId_idx ON account (user_id);
--> statement-breakpoint
CREATE TABLE verification (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)),
  updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
);
--> statement-breakpoint
CREATE INDEX verification_identifier_idx ON verification (identifier);
--> statement-breakpoint
CREATE TABLE user_task_progress (
  user_id TEXT NOT NULL,
  task_id INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  PRIMARY KEY (user_id, task_id)
);
--> statement-breakpoint
CREATE TABLE user_lesson_progress (
  user_id TEXT NOT NULL,
  lesson_id INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  PRIMARY KEY (user_id, lesson_id)
);
--> statement-breakpoint
CREATE TABLE user_paper_progress (
  user_id TEXT NOT NULL,
  session_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_started',
  score_zonghe INTEGER,
  score_anli INTEGER,
  score_lunwen INTEGER,
  PRIMARY KEY (user_id, session_id)
);
--> statement-breakpoint
CREATE TABLE user_settings (
  user_id TEXT PRIMARY KEY,
  exam_date TEXT
);
--> statement-breakpoint
CREATE TABLE registration_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  batch TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  expires_at INTEGER,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  price_cents INTEGER,
  channel TEXT,
  order_ref TEXT,
  sold_at INTEGER
);
--> statement-breakpoint
CREATE TABLE code_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id INTEGER NOT NULL,
  user_id TEXT,
  email TEXT NOT NULL DEFAULT '',
  ip TEXT,
  redeemed_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  captured_url TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
--> statement-breakpoint
ALTER TABLE study_logs ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE materials ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE plan_tasks DROP COLUMN done;
--> statement-breakpoint
ALTER TABLE plan_tasks DROP COLUMN done_at;
--> statement-breakpoint
ALTER TABLE course_lessons DROP COLUMN done;
--> statement-breakpoint
ALTER TABLE course_lessons DROP COLUMN done_at;
--> statement-breakpoint
ALTER TABLE paper_sessions DROP COLUMN status;
--> statement-breakpoint
ALTER TABLE paper_sessions DROP COLUMN score_zonghe;
--> statement-breakpoint
ALTER TABLE paper_sessions DROP COLUMN score_anli;
--> statement-breakpoint
ALTER TABLE paper_sessions DROP COLUMN score_lunwen;
