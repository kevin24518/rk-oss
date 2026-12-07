// Self-hosted entry (Bun runtime, also used by the Docker image).
//
// Data lives under DATA_DIR (default ./data):
//   app.db          SQLite database (drizzle, bun:sqlite)
//   files/          blob files (papers, handouts, backups)
//   .auth-secret    generated Better Auth secret when BETTER_AUTH_SECRET
//                   is unset
//
// Env: PORT (default 8787), DATA_DIR, BETTER_AUTH_SECRET (falls back to
// JWT_SECRET), SETUP_TOKEN (first-admin bootstrap), RESEND_API_KEY,
// MAIL_FROM, APP_BASE_URL, HANDOUT_SRC_DIR, BRAVE_API_KEY,
// OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL.

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { serveStatic } from "hono/bun";
import * as schema from "./schema";
import {
  createApp,
  runAnnouncementRefresh,
  runMailResend,
  type AppDeps,
} from "./app";
import { attachSequentialBatch, runMigrations } from "./shims/ctx";
import { DiskStorage } from "./shims/storage-disk";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dataDir = process.env.DATA_DIR ?? join(projectRoot, "data");
mkdirSync(dataDir, { recursive: true });

function persistedSecret(file: string): string {
  const path = join(dataDir, file);
  if (existsSync(path)) return readFileSync(path, "utf8").trim();
  const value = crypto.randomUUID() + crypto.randomUUID();
  writeFileSync(path, value, { mode: 0o600 });
  return value;
}

const port = Number(process.env.PORT ?? 8787);
const authSecret =
  process.env.BETTER_AUTH_SECRET ??
  process.env.JWT_SECRET ??
  persistedSecret(".auth-secret");
if (!process.env.BETTER_AUTH_SECRET && !process.env.JWT_SECRET) {
  console.log(
    `[ruankao] BETTER_AUTH_SECRET 未设置，已生成并保存在 ${join(dataDir, ".auth-secret")}`,
  );
}

// --- database ------------------------------------------------------------
const sqlite = new Database(join(dataDir, "app.db"));
sqlite.exec("PRAGMA journal_mode = WAL;");
const migrationFiles = readdirSync(join(projectRoot, "drizzle"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((name) => ({
    name,
    sql: readFileSync(join(projectRoot, "drizzle", name), "utf8"),
  }));
const applied = await runMigrations(
  {
    exec: async (sql) => {
      sqlite.exec(sql);
    },
    all: async (sql) =>
      sqlite.query(sql).all() as Array<Record<string, unknown>>,
  },
  migrationFiles,
);
if (applied.length > 0) {
  console.log(`[ruankao] 已应用数据库迁移: ${applied.join(", ")}`);
}

const db = drizzle(sqlite, { schema });
attachSequentialBatch(db);
const storage = new DiskStorage(join(dataDir, "files"));

const deps: AppDeps = {
  host: {
    db,
    storage,
    env: {
      BRAVE_API_KEY: process.env.BRAVE_API_KEY,
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      OPENAI_MODEL: process.env.OPENAI_MODEL,
    },
    privilegedEnabled: true,
    projectRoot,
    handoutDir:
      process.env.HANDOUT_SRC_DIR ?? join(dataDir, "handout-src"),
    storageCapBytes: process.env.RK_STORAGE_CAP_BYTES
      ? Number(process.env.RK_STORAGE_CAP_BYTES)
      : undefined,
  },
  storage,
  authSecret,
  setupToken: process.env.SETUP_TOKEN ?? "",
  resendApiKey: process.env.RESEND_API_KEY ?? "",
  mailFrom:
    process.env.MAIL_FROM ?? "软考备考 <noreply@example.com>",
  appBaseUrl: process.env.APP_BASE_URL ?? `http://localhost:${port}`,
  migrationToken: process.env.MIGRATION_TOKEN ?? "",
};

const app = createApp(deps);

// --- static client ---------------------------------------------------------
const distDir = join(projectRoot, "client", "dist");
if (existsSync(join(distDir, "index.html"))) {
  app.use("/*", serveStatic({ root: distDir }));
  app.get("*", async (c) => {
    if (c.req.path.startsWith("/api")) {
      return c.json({ error: "not found" }, 404);
    }
    const file = Bun.file(join(distDir, "index.html"));
    return new Response(await file.bytes(), {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
} else {
  console.log(
    "[ruankao] client/dist 不存在，仅提供 API。先运行 bun run build:client 构建前端。",
  );
}

// --- daily jobs (Asia/Shanghai) ---------------------------------------------
// Announcement refresh at/after 10:00; queued-mail resend at/after 08:05
// (the Resend UTC-day quota resets at 08:00 CST). Both are checked on a
// 30-minute timer and run at most once per day each. On Workers the same
// two jobs are Cron Triggers (see wrangler.toml).
let lastRefreshDay = "";
let lastMailResendDay = "";
async function maybeRunDailyJobs() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  if (minutes >= 8 * 60 + 5 && lastMailResendDay !== day) {
    lastMailResendDay = day;
    try {
      const r = await runMailResend(deps);
      if (r.resent > 0 || r.remaining > 0) {
        console.log(
          `[ruankao] 待发邮件补发: 已发 ${r.resent}，跳过 ${r.skipped}，剩余 ${r.remaining} (${day})`,
        );
      }
    } catch (e) {
      console.log(`[ruankao] 待发邮件补发失败: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (Number(get("hour")) >= 10 && lastRefreshDay !== day) {
    lastRefreshDay = day;
    try {
      await runAnnouncementRefresh(deps);
      console.log(`[ruankao] 公告刷新完成 (${day})`);
    } catch (e) {
      console.log(`[ruankao] 公告刷新失败: ${e instanceof Error ? e.message : e}`);
    }
  }
}
setInterval(() => void maybeRunDailyJobs(), 30 * 60 * 1000);
setTimeout(() => void maybeRunDailyJobs(), 60 * 1000);

console.log(`[ruankao] 服务已启动: http://localhost:${port}`);
export default { port, fetch: app.fetch };
