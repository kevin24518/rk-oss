CREATE TABLE paper_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  paper_session_id INTEGER,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT '真题试卷',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
