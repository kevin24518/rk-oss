// HTTP layer for the port: a Hono app exposing the original Space
// actions over POST /api/actions ({action, args} -> {result}), blob files
// under /api/files/<key>, and Better Auth at /api/auth/* (multi-user
// phase: email sign-up with registration codes, email verification,
// server-side sessions; the single-password gate is retired).
//
// Authorization (design doc section 3): every /api/actions call needs a
// Better Auth session; content-writing actions additionally need the
// admin role. Per-user data is scoped inside the actions via ctx.user.

import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { Actions } from "./actions";
import {
  createAuth,
  rollbackRedemption,
  runWithAuthFlow,
  type Auth,
  type AuthFlowInfo,
} from "./auth";
import { drainMailQueue, getMailUsage } from "./mail";
import * as schema from "./schema";
import { makeCtx, type HostOptions } from "./shims/ctx";
import type { SessionUser } from "./shims/space-sdk";
import type { BlobStorage } from "./shims/storage";

export interface AppDeps {
  host: HostOptions;
  storage: BlobStorage;
  /** Better Auth secret (session signing / token hashing). */
  authSecret: string;
  /**
   * One-time setup token. While the user table is empty, POST /api/setup
   * with this token creates the first admin; afterwards the endpoint is
   * permanently closed.
   */
  setupToken: string;
  /** Resend API key; empty = outbox capture mode (see mail.ts). */
  resendApiKey: string;
  mailFrom: string;
  /** Public base URL for links in outgoing mail (optional). */
  appBaseUrl?: string;
  /**
   * One-time data-migration token. When empty (the normal state), the
   * /api/admin/* migration endpoints respond 404. Set only while a
   * migration runs, then remove the secret and redeploy.
   */
  migrationToken?: string;
}

/** Actions only an admin may call (content writes; design doc section 3). */
const ADMIN_ACTIONS = new Set([
  "seedInitial",
  "seedSampleCourse",
  "importPaperFilesFromGithub",
  "importMissingPaperFiles",
  "uploadPaperFile",
  "deletePaperFile",
  "uploadCourseFile",
  "beginCourseFileUpload",
  "uploadCourseFilePart",
  "finishCourseFileUpload",
  "abortCourseFileUpload",
  "deleteCourseFile",
  "addResource",
  "deleteResource",
  "refreshAnnouncements",
  "exportSourceBackup",
  "getStorageUsage",
  "adminGenerateCodes",
  "adminListCodes",
  "adminRevokeCode",
  "adminListRedemptions",
  "adminMailUsage",
]);

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i % Math.max(ab.length, 1)] ?? 0) ^ (bb[i % Math.max(bb.length, 1)] ?? 0);
  }
  return diff === 0;
}

export function createApp(deps: AppDeps) {
  const app = new Hono();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = deps.host.db as any;
  const auth: Auth = createAuth(db, {
    secret: deps.authSecret,
    baseURL: deps.appBaseUrl,
    resendApiKey: deps.resendApiKey,
    mailFrom: deps.mailFrom,
  });
  // System ctx for the token-gated migration endpoints (no user).
  const systemCtx = makeCtx(deps.host);

  async function sessionUser(
    headers: Headers,
  ): Promise<SessionUser | null> {
    const result = await auth.api
      .getSession({ headers })
      .catch(() => null);
    if (!result?.user) return null;
    if (result.user.banned) return null;
    return {
      id: result.user.id,
      email: result.user.email,
      role: result.user.role ?? "user",
    };
  }

  async function userCount(): Promise<number> {
    const rows = await db.select({ id: schema.user.id }).from(schema.user).limit(1);
    return rows.length;
  }

  app.get("/api/health", (c) => c.json({ ok: true }));

  // ----- Better Auth -------------------------------------------------------
  // Sign-up bodies carry our extra `registrationCode` field: strip it
  // before Better Auth sees the body (its schema would reject unknown
  // fields) and hand it to the database hook via AsyncLocalStorage.
  app.all("/api/auth/*", async (c) => {
    const url = new URL(c.req.url);
    const isSignUp =
      c.req.method === "POST" && url.pathname.endsWith("/sign-up/email");
    const isInternalAdmin = url.pathname.includes("/admin/");
    let request = c.req.raw;
    let registrationCode: string | undefined;
    if (isSignUp) {
      const parsed = (await c.req.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.registrationCode === "string") {
          registrationCode = parsed.registrationCode;
        }
        const { registrationCode: _dropped, ...rest } = parsed;
        const headers = new Headers(c.req.raw.headers);
        headers.delete("content-length");
        request = new Request(c.req.raw.url, {
          method: c.req.raw.method,
          headers,
          body: JSON.stringify(rest),
        });
      }
    }
    const ip =
      c.req.header("cf-connecting-ip") ??
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
      null;
    const flow: AuthFlowInfo = {
      registrationCode,
      ip,
      internal: isInternalAdmin || undefined,
    };
    const response = await runWithAuthFlow(flow, () => auth.handler(request));
    // If a code was redeemed but the sign-up produced no user (e.g. the
    // email turned out to be taken), give the use back. The hooks mutate
    // this same flow object, so its final state is readable here.
    if (flow.redemptionId && !flow.linkedUserId) {
      await rollbackRedemption(db, flow.redemptionId).catch(() => {});
    }
    return response;
  });

  // ----- public state for the auth pages -----------------------------------
  app.get("/api/public/setup-state", async (c) => {
    return c.json({ needsSetup: (await userCount()) === 0 });
  });

  app.get("/api/public/mail-quota", async (c) => {
    const usage = await getMailUsage(db);
    return c.json({
      dayUsed: usage.dayUsed,
      dayLimit: usage.dayLimit,
      monthUsed: usage.monthUsed,
      monthLimit: usage.monthLimit,
      dayExhausted: usage.dayExhausted,
      monthExhausted: usage.monthExhausted,
    });
  });

  // ----- one-time first-admin setup -----------------------------------------
  app.post("/api/setup", async (c) => {
    if ((await userCount()) > 0) {
      return c.json({ error: "初始化已完成" }, 404);
    }
    const body = (await c.req.json().catch(() => null)) as {
      token?: string;
      email?: string;
      password?: string;
      name?: string;
    } | null;
    if (!body?.token || !deps.setupToken || !timingSafeEqual(body.token, deps.setupToken)) {
      return c.json({ error: "初始化口令不正确" }, 401);
    }
    const email = body.email;
    const pw = body.password;
    const displayName = body.name;
    if (!email || !pw || !displayName) {
      return c.json({ error: "邮箱、密码与姓名均为必填" }, 400);
    }
    try {
      const created = await runWithAuthFlow({ internal: true }, () =>
        auth.api.createUser({
          body: { email, password: pw, name: displayName, role: "admin" },
        }),
      );
      // The bootstrap admin owns the mailbox by definition (they hold the
      // setup token): mark verified so they can sign in immediately.
      await db
        .update(schema.user)
        .set({ emailVerified: true })
        .where(eq(schema.user.id, created.user.id));
      return c.json({ ok: true, email: created.user.email });
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "初始化失败" },
        400,
      );
    }
  });

  // ----- one-time data migration endpoints -----
  // Active only while MIGRATION_TOKEN is set; the token travels in the
  // x-migration-token header (the login cookie is not accepted here).
  const requireMigration = async (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    c: any,
    next: () => Promise<void>,
  ) => {
    if (!deps.migrationToken) return c.json({ error: "not found" }, 404);
    const t = c.req.header("x-migration-token") ?? "";
    if (!timingSafeEqual(t, deps.migrationToken)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return next();
  };

  app.post("/api/admin/import-file", requireMigration, async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      key?: string;
      contentType?: string;
      dataBase64?: string;
    } | null;
    if (!body?.key || typeof body.dataBase64 !== "string") {
      return c.json({ error: "缺少 key 或 dataBase64" }, 400);
    }
    let bin: string;
    try {
      bin = atob(body.dataBase64);
    } catch {
      return c.json({ error: "dataBase64 不合法" }, 400);
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await deps.storage.put(
      body.key,
      bytes,
      body.contentType || "application/octet-stream",
    );
    return c.json({ sizeBytes: bytes.byteLength });
  });

  app.post("/api/admin/import-rows", requireMigration, async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      paperFiles?: Array<{
        id: number;
        paperSessionId: number | null;
        title: string;
        fileName: string;
        blobKey: string;
        mimeType: string;
        sizeBytes: number;
        category: "真题试卷" | "答案解析" | "论文题目" | "讲义笔记" | "其他资料";
        note: string;
        createdAt: string;
      }>;
      courseFiles?: Array<{
        id: number;
        courseLessonId: number;
        title: string;
        fileName: string;
        blobKey: string;
        mimeType: string;
        sizeBytes: number;
        note: string;
      }>;
      announcement?: {
        examPlanStatus: string;
        examPlanDetail: string;
        zhejiangStatus: string;
        zhejiangDetail: string;
        summary: string;
        sourceUrls: string[];
        checkedAt: string;
      } | null;
    } | null;
    if (!body) return c.json({ error: "请求体不合法" }, 400);
    const idb = systemCtx.db<typeof schema>();
    let papers = 0;
    let courses = 0;
    for (const f of body.paperFiles ?? []) {
      const values = {
        id: f.id,
        paperSessionId: f.paperSessionId,
        title: f.title,
        fileName: f.fileName,
        blobKey: f.blobKey,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        category: f.category,
        note: f.note,
        createdAt: new Date(f.createdAt),
      };
      await idb
        .insert(schema.paperFiles)
        .values(values)
        .onConflictDoUpdate({
          target: schema.paperFiles.id,
          set: { ...values, id: undefined },
        });
      papers++;
    }
    for (const f of body.courseFiles ?? []) {
      const values = {
        id: f.id,
        courseLessonId: f.courseLessonId,
        title: f.title,
        fileName: f.fileName,
        blobKey: f.blobKey,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        note: f.note,
      };
      await idb
        .insert(schema.courseFiles)
        .values(values)
        .onConflictDoUpdate({
          target: schema.courseFiles.id,
          set: { ...values, id: undefined },
        });
      courses++;
    }
    let announcement = 0;
    if (body.announcement) {
      const a = body.announcement;
      const values = {
        id: 1,
        examPlanStatus: a.examPlanStatus,
        examPlanDetail: a.examPlanDetail,
        zhejiangStatus: a.zhejiangStatus,
        zhejiangDetail: a.zhejiangDetail,
        summary: a.summary,
        sourceUrls: JSON.stringify(a.sourceUrls ?? []),
        checkedAt: new Date(a.checkedAt),
      };
      await idb
        .insert(schema.announcements)
        .values(values)
        .onConflictDoUpdate({
          target: schema.announcements.id,
          set: { ...values, id: undefined },
        });
      announcement = 1;
    }
    return c.json({ paperFiles: papers, courseFiles: courses, announcement });
  });

  // ----- actions -------------------------------------------------------------
  app.post("/api/actions", async (c) => {
    const user = await sessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "未登录" }, 401);
    const body = (await c.req.json().catch(() => null)) as {
      action?: string;
      args?: unknown;
    } | null;
    if (!body?.action) return c.json({ error: "缺少 action" }, 400);
    const def = (Actions as Record<string, (typeof Actions)[keyof typeof Actions]>)[body.action];
    if (!def) return c.json({ error: `未知动作: ${body.action}` }, 404);
    if (ADMIN_ACTIONS.has(body.action) && user.role !== "admin") {
      return c.json({ error: "需要管理员权限" }, 403);
    }
    let args: unknown;
    try {
      args = def.request.parse(body.args ?? {});
    } catch (e) {
      const msg =
        e instanceof Error ? e.message : "参数不合法";
      return c.json({ error: msg }, 400);
    }
    try {
      const ctx = makeCtx(deps.host, { user, isSystem: false });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (def.handler as any)(ctx, args);
      // 课程文件备注是内部维护记录（含来源与采集说明），只下发给管理员：
      // 普通用户拿到的是清空后的备注（页面不渲染还不够，数据层也要清）。
      if (
        body.action === "getState" &&
        user.role !== "admin" &&
        result &&
        Array.isArray(result.courseFiles)
      ) {
        result.courseFiles = result.courseFiles.map(
          (f: { note?: string }) => ({ ...f, note: "" }),
        );
      }
      return c.json({ result: result ?? null });
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : "服务器内部错误" },
        500,
      );
    }
  });

  // ----- blob files ------------------------------------------------------------
  app.get("/api/files/*", async (c) => {
    const user = await sessionUser(c.req.raw.headers);
    if (!user) return c.json({ error: "未登录" }, 401);
    const raw = c.req.path.replace(/^\/api\/files\//, "");
    let key: string;
    try {
      key = raw.split("/").map(decodeURIComponent).join("/");
    } catch {
      return c.json({ error: "路径不合法" }, 400);
    }
    const head = await deps.storage.head(key).catch(() => null);
    if (!head) return c.json({ error: "文件不存在" }, 404);
    // HTTP Range support so uploaded lecture videos can seek in the
    // browser player instead of downloading whole before playing.
    const rangeHeader = c.req.header("range");
    const m = rangeHeader
      ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      : null;
    if (m && (m[1] !== "" || m[2] !== "")) {
      const total = head.sizeBytes;
      let start: number;
      let end: number;
      if (m[1] === "") {
        start = Math.max(0, total - Number(m[2]));
        end = total - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
      }
      if (total === 0 || start > end || start >= total) {
        return new Response(null, {
          status: 416,
          headers: { "content-range": `bytes */${total}` },
        });
      }
      const range = await deps.storage
        .getRange(key, start, end - start + 1)
        .catch(() => null);
      if (!range) return c.json({ error: "文件不存在" }, 404);
      return new Response(range.bytes, {
        status: 206,
        headers: {
          "content-type": range.contentType,
          "content-range": `bytes ${range.offset}-${range.offset + range.bytes.byteLength - 1}/${range.sizeBytes}`,
          "accept-ranges": "bytes",
          "content-length": String(range.bytes.byteLength),
          "cache-control": "private, max-age=300",
        },
      });
    }
    const blob = await deps.storage.get(key).catch(() => null);
    if (!blob) return c.json({ error: "文件不存在" }, 404);
    return new Response(blob.bytes, {
      headers: {
        "content-type": blob.contentType,
        "accept-ranges": "bytes",
        "cache-control": "private, max-age=300",
      },
    });
  });

  return app;
}

/** Runs the announcement refresh once (used by both schedulers). */
export async function runAnnouncementRefresh(deps: AppDeps): Promise<void> {
  const ctx = makeCtx(deps.host);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (Actions.refreshAnnouncements.handler as any)(ctx, {});
}

/**
 * The daily 08:05 (Asia/Shanghai) mail resend job: regenerates fresh
 * verification / reset mails for everything the quota guard queued the
 * day before (the Resend UTC-day quota resets at 08:00 CST). Fresh links
 * are produced by asking Better Auth to send again; whether the new mail
 * actually went out is read back from mail_log.
 */
export async function runMailResend(
  deps: AppDeps,
): Promise<{ resent: number; skipped: number; remaining: number }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = deps.host.db as any;
  const auth = createAuth(db, {
    secret: deps.authSecret,
    baseURL: deps.appBaseUrl,
    resendApiKey: deps.resendApiKey,
    mailFrom: deps.mailFrom,
  });
  return drainMailQueue(db, async (kind, recipient) => {
    const before = await db
      .select({ id: schema.mailLog.id })
      .from(schema.mailLog)
      .orderBy(desc(schema.mailLog.id))
      .limit(1);
    const lastId = before[0]?.id ?? 0;
    try {
      if (kind === "verify") {
        await auth.api.sendVerificationEmail({ body: { email: recipient } });
      } else {
        await auth.api.requestPasswordReset({
          body: {
            email: recipient,
            redirectTo: "/reset-password",
          },
        });
      }
    } catch {
      return "skip";
    }
    const after = await db
      .select()
      .from(schema.mailLog)
      .orderBy(schema.mailLog.id);
    const fresh = after.filter(
      (r: typeof schema.mailLog.$inferSelect) =>
        r.id > lastId && r.recipient === recipient && r.kind === kind,
    );
    const latest = fresh[fresh.length - 1];
    if (!latest) return "skip";
    if (latest.status === "sent" || latest.status === "outbox") return "sent";
    if (latest.status === "queued") return "queued";
    return "skip";
  });
}
