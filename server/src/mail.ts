// Outbound mail: Resend-backed sending with the free-tier quota guard
// (design doc section 6 / 6.1).
//
// Every send goes through sendMail(), which:
//   1. counts today's / this month's delivered mail in mail_log and
//      refuses (status "queued") once the Resend free limits — 100/day
//      (UTC day), 3,000/month — are reached; queued verification/reset
//      mails are regenerated and sent by the daily 08:05 (Asia/Shanghai)
//      resend job, just after the UTC day quota resets at 08:00 CST;
//   2. when RESEND_API_KEY is not configured, runs in outbox-capture
//      mode: the mail is recorded in mail_log with status "outbox" and
//      the full link in captured_url, so local smoke tests and the
//      operator can complete the flow. The verification/reset logic
//      itself is never skipped — a user still has to use the link.

import { and, asc, count, eq, gte, inArray } from "drizzle-orm";
import * as schema from "./schema";

export const MAIL_DAY_LIMIT = 100;
export const MAIL_MONTH_LIMIT = 3000;

export interface MailConfig {
  resendApiKey: string;
  mailFrom: string;
}

export type MailKind = "verify" | "reset";
export type MailSendStatus = "sent" | "queued" | "outbox" | "failed";

export interface MailUsage {
  dayUsed: number;
  monthUsed: number;
  dayLimit: number;
  monthLimit: number;
  dayExhausted: boolean;
  monthExhausted: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

function startOfUtcDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

function startOfUtcMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

async function countDeliveredSince(db: Db, since: Date): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(schema.mailLog)
    .where(
      and(
        inArray(schema.mailLog.status, ["sent", "outbox"]),
        gte(schema.mailLog.createdAt, since),
      ),
    );
  return Number(rows[0]?.n ?? 0);
}

export async function getMailUsage(db: Db): Promise<MailUsage> {
  const now = new Date();
  const dayUsed = await countDeliveredSince(db, startOfUtcDay(now));
  const monthUsed = await countDeliveredSince(db, startOfUtcMonth(now));
  return {
    dayUsed,
    monthUsed,
    dayLimit: MAIL_DAY_LIMIT,
    monthLimit: MAIL_MONTH_LIMIT,
    dayExhausted: dayUsed >= MAIL_DAY_LIMIT,
    monthExhausted: monthUsed >= MAIL_MONTH_LIMIT,
  };
}

export interface SendMailInput {
  kind: MailKind;
  to: string;
  subject: string;
  html: string;
  /** The action link inside the mail (verification / password reset). */
  url: string;
}

export async function sendMail(
  db: Db,
  cfg: MailConfig,
  msg: SendMailInput,
): Promise<{ status: MailSendStatus }> {
  const usage = await getMailUsage(db);
  if (usage.dayExhausted || usage.monthExhausted) {
    await db.insert(schema.mailLog).values({
      kind: msg.kind,
      recipient: msg.to,
      subject: msg.subject,
      status: "queued",
      capturedUrl: msg.url,
      error: usage.dayExhausted
        ? "当日发信额度已用完（100 封/天），等待次日补发"
        : "当月发信额度已用完（3000 封/月），等待次日补发",
    });
    return { status: "queued" };
  }

  if (!cfg.resendApiKey) {
    await db.insert(schema.mailLog).values({
      kind: msg.kind,
      recipient: msg.to,
      subject: msg.subject,
      status: "outbox",
      capturedUrl: msg.url,
      sentAt: new Date(),
    });
    return { status: "outbox" };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.resendApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: cfg.mailFrom,
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      await db.insert(schema.mailLog).values({
        kind: msg.kind,
        recipient: msg.to,
        subject: msg.subject,
        status: "failed",
        capturedUrl: msg.url,
        error: `Resend HTTP ${res.status}: ${detail.slice(0, 300)}`,
      });
      return { status: "failed" };
    }
    await db.insert(schema.mailLog).values({
      kind: msg.kind,
      recipient: msg.to,
      subject: msg.subject,
      status: "sent",
      sentAt: new Date(),
    });
    return { status: "sent" };
  } catch (e) {
    await db.insert(schema.mailLog).values({
      kind: msg.kind,
      recipient: msg.to,
      subject: msg.subject,
      status: "failed",
      capturedUrl: msg.url,
      error: e instanceof Error ? e.message : String(e),
    });
    return { status: "failed" };
  }
}

export interface QueuedMail {
  kind: MailKind;
  recipient: string;
  rows: number;
}

/** Distinct (kind, recipient) pairs still waiting in the queue, oldest first. */
export async function listQueuedMail(db: Db): Promise<QueuedMail[]> {
  const rows = await db
    .select()
    .from(schema.mailLog)
    .where(eq(schema.mailLog.status, "queued"))
    .orderBy(asc(schema.mailLog.id));
  const seen = new Map<string, QueuedMail>();
  for (const r of rows) {
    const key = `${r.kind}|${r.recipient}`;
    const entry = seen.get(key) ?? {
      kind: r.kind as MailKind,
      recipient: r.recipient,
      rows: 0,
    };
    entry.rows++;
    seen.set(key, entry);
  }
  return [...seen.values()];
}

export async function clearQueuedMail(
  db: Db,
  kind: MailKind,
  recipient: string,
): Promise<void> {
  await db
    .delete(schema.mailLog)
    .where(
      and(
        eq(schema.mailLog.status, "queued"),
        eq(schema.mailLog.kind, kind),
        eq(schema.mailLog.recipient, recipient),
      ),
    );
}

/**
 * The daily resend job: for every queued (kind, recipient) pair, ask the
 * caller to regenerate a fresh mail through Better Auth (which lands back
 * in sendMail and writes its own mail_log row), then clear the queue rows.
 * Verification mails go first (they gate sign-in), resets after.
 * Stops as soon as the quota is exhausted again.
 */
export async function drainMailQueue(
  db: Db,
  regenerate: (
    kind: MailKind,
    recipient: string,
  ) => Promise<"sent" | "queued" | "skip">,
): Promise<{ resent: number; skipped: number; remaining: number }> {
  const queued = await listQueuedMail(db);
  const ordered = [
    ...queued.filter((q) => q.kind === "verify"),
    ...queued.filter((q) => q.kind === "reset"),
  ];
  let resent = 0;
  let skipped = 0;
  for (const item of ordered) {
    const usage = await getMailUsage(db);
    if (usage.dayExhausted || usage.monthExhausted) break;
    const outcome = await regenerate(item.kind, item.recipient);
    if (outcome === "queued") break; // quota ran out mid-drain
    await clearQueuedMail(db, item.kind, item.recipient);
    if (outcome === "sent") resent++;
    else skipped++;
  }
  const remaining = (await listQueuedMail(db)).length;
  return { resent, skipped, remaining };
}
