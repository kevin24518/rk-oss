ALTER TABLE course_lessons ADD COLUMN video_url TEXT;
--> statement-breakpoint
CREATE TABLE course_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  course_lesson_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/pdf',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
