// Cloudflare Workers entry.
//
// Bindings (see wrangler.toml at the repo root):
//   DB        D1 database
//   FILES     R2 bucket
//   ASSETS    static assets (the built client)
// Secrets: BETTER_AUTH_SECRET (falls back to JWT_SECRET), SETUP_TOKEN
// (first-admin bootstrap), RESEND_API_KEY, MAIL_FROM, APP_BASE_URL, and
// optionally BRAVE_API_KEY, OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL
// for the announcement refresh.
//
// The fs-backed privileged handlers are disabled on Workers (no local
// filesystem): the handout import reports per-file errors and the source
// backup points at the Git repo, matching shims/ctx.ts.

import { drizzle } from "drizzle-orm/d1";
import m1 from "../../drizzle/0001_initial.sql";
import m2 from "../../drizzle/0002_study_space_tables.sql";
import m3 from "../../drizzle/0003_add_paper_files_library.sql";
import m4 from "../../drizzle/0004_add_course_lessons_zhixuetang.sql";
import m5 from "../../drizzle/0005_add_course_lesson_links_and_handout_files.sql";
import m6 from "../../drizzle/0006_multi_user.sql";
import * as schema from "./schema";
import {
  createApp,
  runAnnouncementRefresh,
  runMailResend,
  type AppDeps,
} from "./app";
import { runMigrations } from "./shims/ctx";
import { R2Storage } from "./shims/storage-r2";

interface Env {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  DB: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  FILES: any;
  ASSETS?: { fetch: (req: Request) => Promise<Response> };
  BETTER_AUTH_SECRET?: string;
  JWT_SECRET?: string;
  SETUP_TOKEN?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  APP_BASE_URL?: string;
  MIGRATION_TOKEN?: string;
  RK_STORAGE_CAP_BYTES?: string;
  BRAVE_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
}

const MIGRATIONS = [
  { name: "0001_initial.sql", sql: m1 },
  { name: "0002_study_space_tables.sql", sql: m2 },
  { name: "0003_add_paper_files_library.sql", sql: m3 },
  { name: "0004_add_course_lessons_zhixuetang.sql", sql: m4 },
  { name: "0005_add_course_lesson_links_and_handout_files.sql", sql: m5 },
  { name: "0006_multi_user.sql", sql: m6 },
];

let migrationsDone: Promise<void> | null = null;

function buildDeps(env: Env): AppDeps {
  const db = drizzle(env.DB, { schema });
  const storage = new R2Storage(env.FILES);
  return {
    host: {
      db,
      storage,
      env,
      privilegedEnabled: false,
      projectRoot: "",
      handoutDir: "",
      storageCapBytes: env.RK_STORAGE_CAP_BYTES
        ? Number(env.RK_STORAGE_CAP_BYTES)
        : undefined,
    },
    storage,
    authSecret: env.BETTER_AUTH_SECRET ?? env.JWT_SECRET ?? "",
    setupToken: env.SETUP_TOKEN ?? "",
    resendApiKey: env.RESEND_API_KEY ?? "",
    mailFrom: env.MAIL_FROM ?? "软考备考 <noreply@example.com>",
    appBaseUrl: env.APP_BASE_URL,
    migrationToken: env.MIGRATION_TOKEN ?? "",
  };
}

function ensureMigrations(env: Env): Promise<void> {
  if (!migrationsDone) {
    migrationsDone = runMigrations(
      {
        exec: async (sql) => {
          await env.DB.prepare(sql).run();
        },
        all: async (sql) => {
          const res = await env.DB.prepare(sql).all();
          return (res.results ?? []) as Array<Record<string, unknown>>;
        },
      },
      MIGRATIONS,
    ).then(() => undefined);
  }
  return migrationsDone;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api")) {
      await ensureMigrations(env);
      const app = createApp(buildDeps(env));
      return app.fetch(req);
    }
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(req);
      if (res.status === 404 && req.method === "GET") {
        return env.ASSETS.fetch(
          new Request(new URL("/index.html", req.url).toString(), req),
        );
      }
      return res;
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(event: { cron?: string }, env: Env): Promise<void> {
    await ensureMigrations(env);
    const deps = buildDeps(env);
    // "5 0 * * *" (00:05 UTC = 08:05 Asia/Shanghai): resend the mail the
    // Resend quota guard queued yesterday. Anything else is the daily
    // announcement refresh ("15 2 * * *").
    if (event?.cron === "5 0 * * *") {
      await runMailResend(deps);
      return;
    }
    await runAnnouncementRefresh(deps);
  },
};
