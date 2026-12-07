// In-process test for the daily queued-mail resend job (runMailResend).
// Run with: bun run scripts/test-mail-resend.mjs
//
// Builds the app deps against a throwaway SQLite DB (no HTTP server):
//   1. fill the mail quota with filler rows, then sign a user up through
//      Better Auth -> the verification mail lands in the queue;
//   2. clear the fillers (simulating the next UTC day's fresh quota);
//   3. runMailResend regenerates a fresh verification mail (outbox mode),
//      clears the queue rows, and the fresh link verifies the user.

import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../server/src/schema.ts";
import { runMailResend } from "../server/src/app.ts";
import { createAuth, runWithAuthFlow } from "../server/src/auth.ts";
import {
  attachSequentialBatch,
  runMigrations,
} from "../server/src/shims/ctx.ts";
import { DiskStorage } from "../server/src/shims/storage-disk.ts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = mkdtempSync(join(tmpdir(), "rk-resend-"));
let failures = 0;
function check(name, cond, extra = "") {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} ${extra}`);
  }
}

const sqlite = new Database(join(dataDir, "app.db"));
const migrationFiles = readdirSync(join(projectRoot, "drizzle"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((name) => ({
    name,
    sql: readFileSync(join(projectRoot, "drizzle", name), "utf8"),
  }));
await runMigrations(
  {
    exec: async (sql) => sqlite.exec(sql),
    all: async (sql) => sqlite.query(sql).all(),
  },
  migrationFiles,
);
const db = drizzle(sqlite, { schema });
attachSequentialBatch(db);
const storage = new DiskStorage(join(dataDir, "files"));

const deps = {
  host: {
    db,
    storage,
    env: {},
    privilegedEnabled: false,
    projectRoot: "",
    handoutDir: "",
  },
  storage,
  authSecret: "resend-test-secret-resend-test-secret-0123456789",
  setupToken: "unused",
  resendApiKey: "",
  mailFrom: "软考备考 <noreply@example.com>",
  appBaseUrl: "http://localhost:8899",
};

const auth = createAuth(db, {
  secret: deps.authSecret,
  baseURL: deps.appBaseUrl,
  resendApiKey: "",
  mailFrom: deps.mailFrom,
});

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

try {
  // seed a registration code
  const plain = "RK-RESND-TEST0-00001";
  const norm = plain.replace(/[\s-]+/g, "").toUpperCase();
  sqlite
    .query(
      "INSERT INTO registration_codes (code_hash, prefix, batch, max_uses, used_count, status, note, created_by, created_at) VALUES (?, ?, 'resend-test', 1, 0, 'active', '', 'test', ?)",
    )
    .run(await sha256hex(norm), norm.slice(2, 6), Date.now());

  // 1. exhaust today's quota, then sign up -> verification mail queues
  const nowMs = Date.now();
  for (let i = 0; i < 100; i++) {
    sqlite
      .query(
        "INSERT INTO mail_log (kind, recipient, subject, status, created_at, sent_at) VALUES ('verify', ?, '', 'sent', ?, ?)",
      )
      .run(`filler${i}@example.com`, nowMs, nowMs);
  }
  const su = await runWithAuthFlow({ registrationCode: plain, ip: null }, () =>
    auth.api.signUpEmail({
      body: {
        email: "queued@example.com",
        password: "queued-pass-1234",
        name: "Queued",
      },
    }),
  );
  check("sign-up created the user", !!su?.user?.id);
  const queued = sqlite
    .query(
      "SELECT * FROM mail_log WHERE recipient = 'queued@example.com' AND status = 'queued'",
    )
    .get();
  check("verification mail queued at cap", !!queued);

  // 2. next day: quota fresh again
  sqlite.query("DELETE FROM mail_log WHERE recipient LIKE 'filler%@example.com'").run();

  // 3. the resend job regenerates + clears the queue
  const result = await runMailResend(deps);
  check("resend reports 1 resent", result.resent === 1, JSON.stringify(result));
  check("queue empty after resend", result.remaining === 0, JSON.stringify(result));
  const fresh = sqlite
    .query(
      "SELECT * FROM mail_log WHERE recipient = 'queued@example.com' AND status = 'outbox' ORDER BY id DESC LIMIT 1",
    )
    .get();
  check("fresh verification link captured", !!fresh?.captured_url);

  // 4. the fresh link verifies the user; sign-in then works
  if (fresh?.captured_url) {
    const res = await auth.handler(
      new Request(fresh.captured_url, { redirect: "manual" }),
    );
    check("fresh verify link accepted", [200, 302, 307, 308].includes(res.status), `got ${res.status}`);
    const si = await auth.api.signInEmail({
      body: { email: "queued@example.com", password: "queued-pass-1234" },
    });
    check("sign-in after resend verification", !!si?.user?.id);
  }
} finally {
  sqlite.close();
  rmSync(dataDir, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nRESEND TEST OK" : `\nRESEND TEST FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
