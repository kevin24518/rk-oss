DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE plan_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phase INTEGER NOT NULL,
  week_index INTEGER NOT NULL,
  week_start TEXT NOT NULL,
  day_offset INTEGER NOT NULL,
  day_label TEXT NOT NULL,
  subject TEXT NOT NULL,
  title TEXT NOT NULL,
  est_minutes INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  sort INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE study_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  subject TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE paper_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  year INTEGER NOT NULL,
  source_url TEXT,
  practice_url TEXT,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'not_started',
  score_zonghe INTEGER,
  score_anli INTEGER,
  score_lunwen INTEGER,
  sort INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  url TEXT,
  note TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  background TEXT NOT NULL DEFAULT '',
  tech_stack TEXT NOT NULL DEFAULT '',
  points TEXT NOT NULL DEFAULT '',
  score INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE announcements (
  id INTEGER PRIMARY KEY,
  exam_plan_status TEXT NOT NULL,
  exam_plan_detail TEXT NOT NULL DEFAULT '',
  zhejiang_status TEXT NOT NULL,
  zhejiang_detail TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source_urls TEXT NOT NULL DEFAULT '[]',
  checked_at INTEGER NOT NULL
);
