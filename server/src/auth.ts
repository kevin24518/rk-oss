// Better Auth integration (design doc sections 2.1 / 5).
//
// The library is embedded in this process (Hono mounts its handler at
// /api/auth/*); its user/session/account/verification tables live in our
// own database via the Drizzle adapter, on both targets (Workers + D1,
// Bun + SQLite) with the same code path.
//
// What is ours on top of the framework:
//   * registration-code redemption, hooked into user creation
//     (databaseHooks): the sign-up page sends the code as an extra
//     `registrationCode` field in the sign-up request body; the Hono
//     layer (app.ts) strips it from the body and parks it — together
//     with the client IP — in this module's AsyncLocalStorage, and the
//     create.before hook validates + redeems it before the user row is
//     inserted. Server-side creations that must skip the code (the
//     one-time setup flow, the admin plugin's create-user) run inside
//     runWithAuthFlow({ internal: true }, ...).
//   * the disposable-email-domain blocklist check in the same hook;
//   * mail delivery through mail.ts (Resend + quota guard + outbox
//     capture) for both verification and password-reset mails.

import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { admin } from "better-auth/plugins";
import { and, eq, sql } from "drizzle-orm";
import {
  codePrefix,
  hashRegistrationCode,
  normalizeRegistrationCode,
} from "./codes";
import { isDisposableEmail } from "./disposableDomains";
import { sendMail, type MailConfig } from "./mail";
import * as schema from "./schema";

export interface AuthFlowInfo {
  /** Raw registration code from the sign-up request body, if any. */
  registrationCode?: string;
  ip?: string | null;
  /** True for server-initiated creation (setup / admin): skips the code. */
  internal?: boolean;
  /** Set by the create.before hook once a code has been redeemed. */
  redemptionId?: number;
  /** Set by the create.after hook once the redemption is linked. */
  linkedUserId?: string;
}

export const authFlowContext = new AsyncLocalStorage<AuthFlowInfo>();

export function runWithAuthFlow<T>(
  info: AuthFlowInfo,
  fn: () => Promise<T>,
): Promise<T> {
  return authFlowContext.run(info, fn);
}

export interface AuthConfig extends MailConfig {
  secret: string;
  /**
   * Public base URL of the deployment (used to build the links inside
   * verification / reset mails). When unset, Better Auth derives it from
   * each request; the scheduled resend job has no request, so production
   * should set APP_BASE_URL.
   */
  baseURL?: string;
}

const CODE_INVALID_MESSAGE = "注册码无效或已失效";
const CODE_REQUIRED_MESSAGE = "注册需要提供注册码";
const DISPOSABLE_MESSAGE =
  "该邮箱域名不受支持（一次性/临时邮箱无法注册），请使用常用邮箱";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/**
 * Validates a registration code and redeems one use of it. The use-count
 * increment is a guarded UPDATE (used_count < max_uses AND still active),
 * so two sign-ups racing for the last use of a code cannot both succeed.
 * Returns the redemption row id; the caller links it to the created user
 * in the after hook, and app.ts rolls the redemption back if the overall
 * sign-up still fails afterwards.
 */
export async function redeemRegistrationCode(
  db: Db,
  rawCode: string | undefined,
  email: string,
  ip: string | null | undefined,
): Promise<number> {
  const normalized = rawCode ? normalizeRegistrationCode(rawCode) : "";
  if (!normalized) {
    throw new APIError("BAD_REQUEST", { message: CODE_REQUIRED_MESSAGE });
  }
  const hash = await hashRegistrationCode(normalized);
  const rows = await db
    .select()
    .from(schema.registrationCodes)
    .where(eq(schema.registrationCodes.codeHash, hash))
    .limit(1);
  const row = rows[0] as typeof schema.registrationCodes.$inferSelect | undefined;
  const now = Date.now();
  if (!row || row.status === "revoked" || row.status === "exhausted") {
    throw new APIError("BAD_REQUEST", { message: CODE_INVALID_MESSAGE });
  }
  if (
    row.status === "expired" ||
    (row.expiresAt && row.expiresAt.getTime() <= now)
  ) {
    if (row.status === "active") {
      await db
        .update(schema.registrationCodes)
        .set({ status: "expired" })
        .where(eq(schema.registrationCodes.id, row.id));
    }
    throw new APIError("BAD_REQUEST", { message: CODE_INVALID_MESSAGE });
  }
  if (row.usedCount >= row.maxUses) {
    await db
      .update(schema.registrationCodes)
      .set({ status: "exhausted" })
      .where(eq(schema.registrationCodes.id, row.id));
    throw new APIError("BAD_REQUEST", { message: CODE_INVALID_MESSAGE });
  }
  const inc = await db
    .update(schema.registrationCodes)
    .set({ usedCount: sql`${schema.registrationCodes.usedCount} + 1` })
    .where(
      and(
        eq(schema.registrationCodes.id, row.id),
        sql`${schema.registrationCodes.usedCount} < ${schema.registrationCodes.maxUses}`,
        eq(schema.registrationCodes.status, "active"),
      ),
    )
    .returning({ usedCount: schema.registrationCodes.usedCount });
  if (!inc[0]) {
    // Lost a race for the last use.
    throw new APIError("BAD_REQUEST", { message: CODE_INVALID_MESSAGE });
  }
  if (inc[0].usedCount >= row.maxUses) {
    await db
      .update(schema.registrationCodes)
      .set({ status: "exhausted" })
      .where(eq(schema.registrationCodes.id, row.id));
  }
  const ins = await db
    .insert(schema.codeRedemptions)
    .values({ codeId: row.id, userId: null, email, ip: ip ?? null })
    .returning({ id: schema.codeRedemptions.id });
  if (!ins[0]) throw new Error("code redemption insert returned no rows");
  return ins[0].id;
}

/** Undoes a redemption whose sign-up did not produce a user. */
export async function rollbackRedemption(db: Db, redemptionId: number) {
  const rows = await db
    .select()
    .from(schema.codeRedemptions)
    .where(eq(schema.codeRedemptions.id, redemptionId))
    .limit(1);
  const redemption = rows[0] as
    | typeof schema.codeRedemptions.$inferSelect
    | undefined;
  if (!redemption || redemption.userId) return;
  await db
    .delete(schema.codeRedemptions)
    .where(eq(schema.codeRedemptions.id, redemptionId));
  const dec = await db
    .update(schema.registrationCodes)
    .set({ usedCount: sql`${schema.registrationCodes.usedCount} - 1` })
    .where(
      and(
        eq(schema.registrationCodes.id, redemption.codeId),
        sql`${schema.registrationCodes.usedCount} > 0`,
      ),
    )
    .returning({
      usedCount: schema.registrationCodes.usedCount,
      maxUses: schema.registrationCodes.maxUses,
      status: schema.registrationCodes.status,
    });
  const code = dec[0];
  if (code && code.status === "exhausted" && code.usedCount < code.maxUses) {
    await db
      .update(schema.registrationCodes)
      .set({ status: "active" })
      .where(eq(schema.registrationCodes.id, redemption.codeId));
  }
}

function mailHtml(heading: string, body: string, url: string, cta: string) {
  return [
    `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:0 auto;padding:24px">`,
    `<h1 style="font-size:18px">${heading}</h1>`,
    `<p style="font-size:14px;line-height:1.7">${body}</p>`,
    `<p><a href="${url}" style="display:inline-block;background:#2f55e6;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-size:14px">${cta}</a></p>`,
    `<p style="font-size:12px;color:#888;line-height:1.7">如果按钮无法点击，请复制此链接到浏览器打开：<br/>${url}<br/>若非本人操作，请忽略本邮件。</p>`,
    `</div>`,
  ].join("");
}

export function createAuth(db: Db, cfg: AuthConfig) {
  return betterAuth({
    appName: "软考备考",
    secret: cfg.secret,
    ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
    // With an explicit baseURL only that origin is trusted; without one
    // (self-hosted behind an arbitrary domain) the request's own origin
    // is trusted, which is the deployment's own origin by construction.
    ...(cfg.baseURL
      ? {}
      : {
          trustedOrigins: async (request?: Request) => {
            if (!request) return [];
            try {
              return [new URL(request.url).origin];
            } catch {
              return [];
            }
          },
        }),
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
      },
    }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 10,
      resetPasswordTokenExpiresIn: 60 * 60, // reset links live 1 hour
      sendResetPassword: async ({ user, url }) => {
        await sendMail(db, cfg, {
          kind: "reset",
          to: user.email,
          subject: "重置密码 · 软考备考",
          html: mailHtml(
            "重置你的密码",
            "你正在重置软考备考应用的登录密码。点击下方按钮设置新密码，链接 1 小时内有效。",
            url,
            "重置密码",
          ),
          url,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      expiresIn: 60 * 60 * 24, // verification links live 24 hours
      sendVerificationEmail: async ({ user, url }) => {
        await sendMail(db, cfg, {
          kind: "verify",
          to: user.email,
          subject: "验证你的邮箱 · 软考备考",
          html: mailHtml(
            "验证你的邮箱",
            "欢迎注册软考备考应用。点击下方按钮完成邮箱验证后即可登录，链接 24 小时内有效。",
            url,
            "验证邮箱",
          ),
          url,
        });
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // refresh the session at most daily
    },
    // The framework's built-in limiter covers the sensitive endpoints by
    // client IP. (The design doc's IP+email failure counters are a
    // possible later hardening; the registration code itself is the main
    // brute-force barrier for sign-up.)
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60, max: 10 },
        "/request-password-reset": { window: 60, max: 5 },
        "/send-verification-email": { window: 60, max: 5 },
      },
    },
    plugins: [admin({ defaultRole: "user", adminRoles: ["admin"] })],
    databaseHooks: {
      user: {
        create: {
          before: async (newUser) => {
            const flow = authFlowContext.getStore();
            if (flow?.internal) return;
            if (isDisposableEmail(newUser.email)) {
              throw new APIError("BAD_REQUEST", {
                message: DISPOSABLE_MESSAGE,
              });
            }
            const redemptionId = await redeemRegistrationCode(
              db,
              flow?.registrationCode,
              newUser.email,
              flow?.ip,
            );
            if (flow) flow.redemptionId = redemptionId;
          },
          after: async (createdUser) => {
            const flow = authFlowContext.getStore();
            if (flow?.redemptionId) {
              await db
                .update(schema.codeRedemptions)
                .set({ userId: createdUser.id })
                .where(eq(schema.codeRedemptions.id, flow.redemptionId));
              flow.linkedUserId = createdUser.id;
            }
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

// Re-exported for the admin code actions (prefix display on generated codes).
export { codePrefix };
