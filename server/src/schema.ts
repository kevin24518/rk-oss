// Schema for the 软考高级系统架构设计师备考空间.
//
// Tables:
//   settings       — key/value (expected exam date, plan start Monday)
//   plan_tasks     — the seeded 24-week study plan (shared template)
//   study_logs     — per-user study sessions (user_id)
//   paper_sessions — past exam sessions (shared reference rows)
//   paper_files    — real files stored in blobs, attached to a paper session
//   resources      — curated course/material links + user-added resources
//   materials      — user's essay project materials and essay practice records
//   announcements  — latest official-announcement check result (single row, id=1)
//   course_lessons — online course catalog (live sessions + recorded
//                    lessons grouped into plan stages); watched state
//                    lives in user_lesson_progress
//
// Multi-user tables (migration 0006):
//   user / session / account / verification — Better Auth standard tables
//   user_task_progress / user_lesson_progress / user_paper_progress /
//   user_settings  — per-user progress, split out of the content tables
//   registration_codes / code_redemptions — registration-code system
//   mail_log       — outbound mail ledger (quota counting, outbox capture,
//                    queued resends when the Resend free quota is exhausted)
//   course_files   — handout PDFs downloaded from the course's lesson
//                    pages, stored as blobs and attached to a lesson

import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const planTasks = sqliteTable("plan_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  phase: integer("phase").notNull(), // 1..4
  weekIndex: integer("week_index").notNull(), // 1..24
  weekStart: text("week_start").notNull(), // YYYY-MM-DD (Monday, Asia/Shanghai)
  dayOffset: integer("day_offset").notNull(), // 0=Mon .. 6=Sun
  dayLabel: text("day_label").notNull(), // 周一晚 / 周六 …
  subject: text("subject", {
    enum: ["综合知识", "案例分析", "论文", "模考复盘", "综合"],
  }).notNull(),
  title: text("title").notNull(),
  estMinutes: integer("est_minutes").notNull(),
  sort: integer("sort").notNull().default(0),
});

export const studyLogs = sqliteTable("study_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull().default(""),
  date: text("date").notNull(), // YYYY-MM-DD (Asia/Shanghai calendar date)
  minutes: integer("minutes").notNull(),
  subject: text("subject", {
    enum: ["综合知识", "案例分析", "论文", "模考复盘", "综合"],
  }).notNull(),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const paperSessions = sqliteTable("paper_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull(), // 2025年上半年
  year: integer("year").notNull(),
  sourceUrl: text("source_url"), // past papers + answer analyses (third-party)
  practiceUrl: text("practice_url"), // online practice page for this session
  note: text("note").notNull().default(""),
  sort: integer("sort").notNull().default(0),
});

export const paperFiles = sqliteTable("paper_files", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  paperSessionId: integer("paper_session_id"), // null = 未归档到场次
  title: text("title").notNull(),
  fileName: text("file_name").notNull(),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type").notNull().default("application/octet-stream"),
  sizeBytes: integer("size_bytes").notNull().default(0),
  category: text("category", {
    enum: ["真题试卷", "答案解析", "论文题目", "讲义笔记", "其他资料"],
  })
    .notNull()
    .default("真题试卷"),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const resources = sqliteTable("resources", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  category: text("category", {
    enum: ["官方", "教材", "课程", "真题库", "题库", "经验"],
  }).notNull(),
  url: text("url"),
  note: text("note").notNull().default(""),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const materials = sqliteTable("materials", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull().default(""),
  kind: text("kind", { enum: ["project", "essay"] }).notNull(),
  title: text("title").notNull(),
  background: text("background").notNull().default(""),
  techStack: text("tech_stack").notNull().default(""),
  points: text("points").notNull().default(""),
  score: integer("score"), // essay self-score, 0..75
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const courseLessons = sqliteTable("course_lessons", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["live", "recorded"] }).notNull(),
  chapter: text("chapter").notNull().default(""), // recorded: course chapter
  title: text("title").notNull(),
  durationSec: integer("duration_sec").notNull().default(0), // recorded only
  liveDate: text("live_date"), // YYYY-MM-DD; null = page showed no date
  liveTime: text("live_time"), // "19:30"
  stage: text("stage", {
    enum: ["基础期", "架构核心", "案例期", "论文期", "冲刺期"],
  }), // recorded: which plan stage the lesson is scheduled into
  elective: integer("elective").notNull().default(0), // 1 = 选修/选学
  note: text("note").notNull().default(""),
  videoUrl: text("video_url"), // per-lesson external playback / live-room URL
  sort: integer("sort").notNull().default(0),
});

export const courseFiles = sqliteTable("course_files", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  courseLessonId: integer("course_lesson_id").notNull(),
  title: text("title").notNull(),
  fileName: text("file_name").notNull(),
  blobKey: text("blob_key").notNull(),
  mimeType: text("mime_type").notNull().default("application/pdf"),
  sizeBytes: integer("size_bytes").notNull().default(0),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const announcements = sqliteTable("announcements", {
  id: integer("id").primaryKey(),
  examPlanStatus: text("exam_plan_status").notNull(), // 未公布 / 已公布
  examPlanDetail: text("exam_plan_detail").notNull().default(""),
  zhejiangStatus: text("zhejiang_status").notNull(), // 未公布 / 已公布
  zhejiangDetail: text("zhejiang_detail").notNull().default(""),
  summary: text("summary").notNull().default(""),
  sourceUrls: text("source_urls").notNull().default("[]"), // JSON array of URLs
  checkedAt: integer("checked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------------------------------------------------------------------------
// Better Auth standard tables (generated with @better-auth/cli against the
// config in server/src/auth.ts: email+password, admin plugin).
// ---------------------------------------------------------------------------

const baCreatedAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .notNull();
const baUpdatedAt = () =>
  integer("updated_at", { mode: "timestamp_ms" })
    .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
    .$onUpdate(() => new Date())
    .notNull();

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" })
    .default(false)
    .notNull(),
  image: text("image"),
  createdAt: baCreatedAt(),
  updatedAt: baUpdatedAt(),
  role: text("role"),
  banned: integer("banned", { mode: "boolean" }).default(false),
  banReason: text("ban_reason"),
  banExpires: integer("ban_expires", { mode: "timestamp_ms" }),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: baCreatedAt(),
    updatedAt: baUpdatedAt(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    impersonatedBy: text("impersonated_by"),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: baCreatedAt(),
    updatedAt: baUpdatedAt(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: baCreatedAt(),
    updatedAt: baUpdatedAt(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

// ---------------------------------------------------------------------------
// Per-user progress (split out of the shared content tables in 0006)
// ---------------------------------------------------------------------------

export const userTaskProgress = sqliteTable(
  "user_task_progress",
  {
    userId: text("user_id").notNull(),
    taskId: integer("task_id").notNull(),
    done: integer("done").notNull().default(0),
    doneAt: integer("done_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.taskId] })],
);

export const userLessonProgress = sqliteTable(
  "user_lesson_progress",
  {
    userId: text("user_id").notNull(),
    lessonId: integer("lesson_id").notNull(),
    done: integer("done").notNull().default(0),
    doneAt: integer("done_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.lessonId] })],
);

export const userPaperProgress = sqliteTable(
  "user_paper_progress",
  {
    userId: text("user_id").notNull(),
    sessionId: integer("session_id").notNull(),
    status: text("status", {
      enum: ["not_started", "done", "reviewed"],
    })
      .notNull()
      .default("not_started"),
    scoreZonghe: integer("score_zonghe"),
    scoreAnli: integer("score_anli"),
    scoreLunwen: integer("score_lunwen"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.sessionId] })],
);

export const userSettings = sqliteTable("user_settings", {
  userId: text("user_id").primaryKey(),
  // null = fall back to the global settings.exam_date default
  examDate: text("exam_date"),
});

// ---------------------------------------------------------------------------
// Registration codes (long-term system; see design doc sections 4.2 / 5.1)
// ---------------------------------------------------------------------------

export const registrationCodes = sqliteTable("registration_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // SHA-256 hex of the normalized code; the plaintext is shown once at
  // generation time only, never stored.
  codeHash: text("code_hash").notNull().unique(),
  // First segment of the code, kept in plaintext so admins can identify a
  // code a user quotes without being able to reconstruct it.
  prefix: text("prefix").notNull(),
  batch: text("batch").notNull().default(""),
  maxUses: integer("max_uses").notNull().default(1),
  usedCount: integer("used_count").notNull().default(0),
  status: text("status", {
    enum: ["active", "exhausted", "revoked", "expired"],
  })
    .notNull()
    .default("active"),
  // Redemption deadline for the code itself; accounts never expire.
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  note: text("note").notNull().default(""),
  createdBy: text("created_by").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Reserved for the future paid-code flow (unused in this phase).
  priceCents: integer("price_cents"),
  channel: text("channel"),
  orderRef: text("order_ref"),
  soldAt: integer("sold_at", { mode: "timestamp_ms" }),
});

export const codeRedemptions = sqliteTable("code_redemptions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  codeId: integer("code_id").notNull(),
  // Filled in by the sign-up after-hook once the user row exists.
  userId: text("user_id"),
  email: text("email").notNull().default(""),
  ip: text("ip"),
  redeemedAt: integer("redeemed_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ---------------------------------------------------------------------------
// Outbound mail ledger: quota counting (Resend free tier 100/day,
// 3000/month), outbox capture when RESEND_API_KEY is unset, and the queue
// of verification/reset mails waiting for the daily 08:05 resend run.
// ---------------------------------------------------------------------------

export const mailLog = sqliteTable("mail_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["verify", "reset"] }).notNull(),
  recipient: text("recipient").notNull(),
  subject: text("subject").notNull().default(""),
  status: text("status", {
    enum: ["sent", "queued", "failed", "outbox"],
  }).notNull(),
  // In outbox mode: the full link that would have been mailed, so local
  // smoke tests (and the operator) can complete the flow. In queued mode:
  // kept for reference; the resend job regenerates a fresh link instead.
  capturedUrl: text("captured_url"),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  sentAt: integer("sent_at", { mode: "timestamp_ms" }),
});
