// Multi-user smoke test (Bun target). Run with: bun run scripts/smoke.mjs
//
// Boots the self-hosted server against a throwaway DATA_DIR with a known
// SETUP_TOKEN and no RESEND_API_KEY (outbox capture mode), then walks the
// full chain: setup -> admin sign-in -> seed -> registration-code sign-up
// -> outbox verification -> sign-in -> per-user progress isolation ->
// non-admin upload rejected -> admin upload + Range read -> multipart ->
// password reset via the outbox link -> ban enforcement. Registration
// codes are seeded straight into SQLite (the admin generation actions
// have their own checks in the admin section of this script).

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8899;
const BASE = `http://localhost:${PORT}`;
const SETUP_TOKEN = "smoke-setup-token";
const dataDir = mkdtempSync(join(tmpdir(), "rk-smoke-"));
const dbPath = join(dataDir, "app.db");

let failures = 0;
function check(name, cond, extra = "") {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} ${extra}`);
  }
}

const server = Bun.spawn(["bun", "run", "server/src/index.node.ts"], {
  cwd: join(import.meta.dir, ".."),
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: dataDir,
    SETUP_TOKEN,
    BETTER_AUTH_SECRET: "smoke-secret-smoke-secret-smoke-secret-0123456789",
    APP_BASE_URL: BASE,
  },
  stdout: "pipe",
  stderr: "pipe",
});

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await Bun.sleep(500);
  }
  throw new Error("server did not come up");
}

function cookieOf(res) {
  return res.headers
    .getSetCookie()
    .map((sc) => sc.split(";")[0])
    .join("; ");
}

async function call(path, { method = "POST", body, cookie } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      origin: BASE,
      ...(cookie ? { cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* redirect/empty */ }
  return { res, json, text, cookie: cookieOf(res) };
}

async function action(name, args, cookie, expectStatus = 200) {
  const { res, json } = await call("/api/actions", {
    body: { action: name, args },
    cookie,
  });
  if (res.status !== expectStatus) {
    throw new Error(`${name}: HTTP ${res.status} ${JSON.stringify(json)}`);
  }
  if (json.error) throw new Error(`${name}: ${json.error}`);
  return json.result;
}

// --- direct DB helpers (code seeding + outbox reading) ----------------------
const db = new Database(dbPath);
async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function insertCode(plain, maxUses = 1) {
  const norm = plain.toUpperCase().replace(/[\s-]+/g, "");
  const hash = await sha256hex(norm);
  db.query(
    "INSERT INTO registration_codes (code_hash, prefix, batch, max_uses, used_count, status, note, created_by, created_at) VALUES (?, ?, 'smoke', ?, 0, 'active', '', 'smoke', ?)",
  ).run(hash, norm.slice(2, 6), maxUses, Date.now());
}
async function waitOutboxUrl(kind, recipient) {
  for (let i = 0; i < 20; i++) {
    const row = db
      .query(
        "SELECT captured_url FROM mail_log WHERE kind = ? AND recipient = ? AND status = 'outbox' ORDER BY id DESC LIMIT 1",
      )
      .get(kind, recipient);
    if (row?.captured_url) return row.captured_url;
    await Bun.sleep(300);
  }
  throw new Error(`no outbox ${kind} mail for ${recipient}`);
}
function codeRow(plain) {
  const norm = plain.toUpperCase().replace(/[\s-]+/g, "");
  return db
    .query("SELECT * FROM registration_codes WHERE prefix = ?")
    .get(norm.slice(2, 6));
}

const ADMIN = { email: "admin@example.com", pw: "admin-pass-1234", name: "Admin" };
const U1 = { email: "user1@example.com", pw: "user1-pass-1234", name: "User One" };
const U2 = { email: "user2@example.com", pw: "user2-pass-1234", name: "User Two" };
const CODE1 = "RK-AAAAA-BBBBB-CCCCC";
const CODE2 = "RK-DDDDD-EEEEE-FFFFF";

try {
  await waitHealth();
  console.log("[smoke] server up");

  // --- setup flow ---
  let r = await call("/api/public/setup-state", { method: "GET" });
  check("setup-state needsSetup=true", r.json.needsSetup === true, JSON.stringify(r.json));
  r = await call("/api/setup", { body: { token: "wrong", email: ADMIN.email, password: "admin-pass-1234", name: ADMIN.name } });
  check("setup with wrong token -> 401", r.res.status === 401, `got ${r.res.status}`);
  r = await call("/api/setup", { body: { token: SETUP_TOKEN, email: ADMIN.email, password: "admin-pass-1234", name: ADMIN.name } });
  check("setup creates admin", r.res.status === 200 && r.json.ok === true, `got ${r.res.status} ${r.text.slice(0, 120)}`);
  r = await call("/api/public/setup-state", { method: "GET" });
  check("setup-state needsSetup=false", r.json.needsSetup === false);
  r = await call("/api/setup", { body: { token: SETUP_TOKEN, email: ADMIN.email, password: "admin-pass-1234", name: ADMIN.name } });
  check("setup closed after bootstrap -> 404", r.res.status === 404, `got ${r.res.status}`);

  // --- admin sign-in + seed ---
  r = await call("/api/auth/sign-in/email", { body: { email: ADMIN.email, password: "admin-pass-1234" } });
  check("admin sign-in 200", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 120)}`);
  const adminCookie = r.cookie;
  check("admin session cookie", adminCookie.includes("session_token"));
  await action("seedInitial", {}, adminCookie);
  const seeded = await action("seedSampleCourse", {}, adminCookie);
  check("course seeded", seeded.recordedCount === 12, JSON.stringify(seeded));

  // --- unauthenticated access is refused ---
  r = await call("/api/actions", { body: { action: "getState", args: {} } });
  check("actions without session -> 401", r.res.status === 401, `got ${r.res.status}`);

  // --- registration-code gate ---
  await insertCode(CODE1);
  await insertCode(CODE2);
  r = await call("/api/auth/sign-up/email", { body: { email: U1.email, password: "user1-pass-1234", name: U1.name } });
  check("sign-up without code -> 400", r.res.status === 400 && r.text.includes("注册码"), `got ${r.res.status} ${r.text.slice(0, 160)}`);
  r = await call("/api/auth/sign-up/email", { body: { email: U1.email, password: "user1-pass-1234", name: U1.name, registrationCode: "RK-XXXXX-YYYYY-ZZZZZ" } });
  check("sign-up with bad code -> 400", r.res.status === 400, `got ${r.res.status} ${r.text.slice(0, 160)}`);
  r = await call("/api/auth/sign-up/email", {
    body: { email: "temp@mailinator.com", password: "temp-pass-1234", name: "Temp", registrationCode: CODE1 },
  });
  check("sign-up with disposable email -> 400", r.res.status === 400 && r.text.includes("一次性"), `got ${r.res.status} ${r.text.slice(0, 160)}`);
  check("code not consumed by failed attempts", codeRow(CODE1)?.used_count === 0, JSON.stringify(codeRow(CODE1)));

  // --- user1: sign up, verify via outbox, sign in ---
  r = await call("/api/auth/sign-up/email", { body: { email: U1.email, password: "user1-pass-1234", name: U1.name, registrationCode: CODE1 } });
  check("user1 sign-up 200", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 160)}`);
  const verifyUrl1 = await waitOutboxUrl("verify", U1.email);
  check("verify mail captured in outbox", verifyUrl1.includes("/api/auth/verify-email"));
  r = await call("/api/auth/sign-in/email", { body: { email: U1.email, password: "user1-pass-1234" } });
  check("sign-in before verify -> 403", r.res.status === 403, `got ${r.res.status}`);
  const vres = await fetch(verifyUrl1, { redirect: "manual" });
  check("verify link works", [200, 302, 307, 308].includes(vres.status), `got ${vres.status}`);
  r = await call("/api/auth/sign-in/email", { body: { email: U1.email, password: "user1-pass-1234" } });
  check("user1 sign-in 200", r.res.status === 200, `got ${r.res.status}`);
  const cookie1 = r.cookie;
  const u1Id = r.json.user?.id;
  check("code redeemed once + exhausted", codeRow(CODE1)?.used_count === 1 && codeRow(CODE1)?.status === "exhausted", JSON.stringify(codeRow(CODE1)));
  const redemption = db.query("SELECT * FROM code_redemptions WHERE email = ?").get(U1.email);
  check("redemption linked to user1", redemption?.user_id === u1Id, JSON.stringify(redemption));

  // --- user1 progress ---
  let state = await action("getState", {}, cookie1);
  check("getState counts", state.tasks.length === 120 && state.courseLessons.length === 14, `tasks=${state.tasks.length} lessons=${state.courseLessons.length}`);
  check("default exam date", state.examDate === "2027-05-22", state.examDate);
  const taskId = state.tasks[0].id;
  const lessonId = state.courseLessons[0].id;
  const paperId = state.papers[0].id;
  await action("toggleTask", { id: taskId, done: true }, cookie1);
  await action("toggleCourseLesson", { id: lessonId, done: true }, cookie1);
  await action("setExamDate", { date: "2027-05-29" }, cookie1);
  await action("updatePaperSession", { id: paperId, status: "done", scoreZonghe: 50, scoreAnli: 48, scoreLunwen: null }, cookie1);
  const log = await action("addStudyLog", { date: "2026-12-05", minutes: 60, subject: "综合", note: "smoke" }, cookie1);
  const mat = await action("addMaterial", { kind: "project", title: "smoke project" }, cookie1);
  state = await action("getState", {}, cookie1);
  check("user1 sees own progress", state.tasks.find((t) => t.id === taskId)?.done === true
    && state.courseLessons.find((l) => l.id === lessonId)?.done === true
    && state.examDate === "2027-05-29"
    && state.papers.find((p) => p.id === paperId)?.status === "done"
    && state.logs.some((l) => l.id === log.id)
    && state.materials.some((m) => m.id === mat.id));

  // --- user2: isolation ---
  r = await call("/api/auth/sign-up/email", { body: { email: U2.email, password: "user2-pass-1234", name: U2.name, registrationCode: CODE2 } });
  check("user2 sign-up 200", r.res.status === 200, `got ${r.res.status}`);
  const verifyUrl2 = await waitOutboxUrl("verify", U2.email);
  await fetch(verifyUrl2, { redirect: "manual" });
  r = await call("/api/auth/sign-in/email", { body: { email: U2.email, password: "user2-pass-1234" } });
  const cookie2 = r.cookie;
  check("user2 sign-in 200", r.res.status === 200, `got ${r.res.status}`);
  state = await action("getState", {}, cookie2);
  check("user2 cannot see user1 progress", state.tasks.find((t) => t.id === taskId)?.done === false
    && state.courseLessons.find((l) => l.id === lessonId)?.done === false
    && state.examDate === "2027-05-22"
    && state.papers.find((p) => p.id === paperId)?.status === "not_started"
    && state.logs.length === 0 && state.materials.length === 0,
    JSON.stringify({ examDate: state.examDate, logs: state.logs.length }));
  await action("deleteStudyLog", { id: log.id }, cookie2);
  await action("deleteMaterial", { id: mat.id }, cookie2);
  state = await action("getState", {}, cookie1);
  check("user1 data survives user2 delete attempts", state.logs.some((l) => l.id === log.id) && state.materials.some((m) => m.id === mat.id));

  // --- permission matrix: uploads are admin-only ---
  const tinyB64 = Buffer.from("smoke file content").toString("base64");
  r = await call("/api/actions", {
    body: { action: "uploadCourseFile", args: { courseLessonId: lessonId, title: "smoke", fileName: "smoke.txt", mimeType: "text/plain", dataBase64: tinyB64 } },
    cookie: cookie2,
  });
  check("non-admin upload -> 403", r.res.status === 403, `got ${r.res.status} ${r.text.slice(0, 120)}`);
  const usageBefore = await action("getStorageUsage", {}, adminCookie);
  const up = await action("uploadCourseFile", { courseLessonId: lessonId, title: "smoke", fileName: "smoke.txt", mimeType: "text/plain", dataBase64: tinyB64 }, adminCookie);
  check("admin upload ok", typeof up.id === "number");
  const usageAfter = await action("getStorageUsage", {}, adminCookie);
  check("usage grew by file size", usageAfter.usedBytes === usageBefore.usedBytes + 18, `${usageBefore.usedBytes} -> ${usageAfter.usedBytes}`);
  const fileUrl = await action("getCourseFileUrl", { id: up.id }, cookie1);
  const rangeRes = await fetch(BASE + fileUrl.url, { headers: { cookie: cookie1, range: "bytes=0-4" } });
  check("file Range read 206", rangeRes.status === 206 && (await rangeRes.text()) === "smoke", `got ${rangeRes.status}`);
  const noAuthRes = await fetch(BASE + fileUrl.url);
  check("file without session -> 401", noAuthRes.status === 401, `got ${noAuthRes.status}`);
  await action("deleteCourseFile", { id: up.id }, adminCookie);
  const usageFinal = await action("getStorageUsage", {}, adminCookie);
  check("usage restored after delete", usageFinal.usedBytes === usageBefore.usedBytes);

  // --- multipart upload still works (admin) ---
  const begin = await action("beginCourseFileUpload", { courseLessonId: lessonId, fileName: "big.bin", mimeType: "application/octet-stream", sizeBytes: 9 * 1024 * 1024 }, adminCookie);
  const partData = Buffer.alloc(9 * 1024 * 1024, 7).toString("base64");
  const half = Math.floor(partData.length / 2);
  const p1 = await action("uploadCourseFilePart", { blobKey: begin.blobKey, uploadId: begin.uploadId, partNumber: 1, dataBase64: partData.slice(0, half) }, adminCookie);
  const p2 = await action("uploadCourseFilePart", { blobKey: begin.blobKey, uploadId: begin.uploadId, partNumber: 2, dataBase64: partData.slice(half) }, adminCookie);
  const fin = await action("finishCourseFileUpload", {
    courseLessonId: lessonId, blobKey: begin.blobKey, uploadId: begin.uploadId,
    parts: [p1, p2], title: "big", fileName: "big.bin",
    mimeType: "application/octet-stream", sizeBytes: 9 * 1024 * 1024, note: "",
  }, adminCookie);
  check("multipart upload ok", typeof fin.id === "number");
  await action("deleteCourseFile", { id: fin.id }, adminCookie);

  // --- password reset via outbox link ---
  r = await call("/api/auth/request-password-reset", { body: { email: U1.email, redirectTo: "/reset-password" } });
  check("request password reset 200", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 120)}`);
  const resetUrl = await waitOutboxUrl("reset", U1.email);
  const token = new URL(resetUrl).pathname.split("/").pop();
  check("reset token captured", typeof token === "string" && token.length > 10, resetUrl.slice(0, 80));
  r = await call("/api/auth/reset-password", { body: { newPassword: "user1-newpass-5678", token } });
  check("reset password 200", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 120)}`);
  r = await call("/api/auth/sign-in/email", { body: { email: U1.email, password: "user1-newpass-5678" } });
  check("sign-in with new password 200", r.res.status === 200, `got ${r.res.status}`);

  // --- mail quota endpoint ---
  r = await call("/api/public/mail-quota", { method: "GET" });
  check("mail quota reports outbox sends", r.json.dayUsed >= 3 && r.json.dayLimit === 100 && r.json.monthLimit === 3000, JSON.stringify(r.json));

  // --- quota guard: verification mail queues instead of sending ---
  const nowMs = Date.now();
  for (let i = 0; i < 100; i++) {
    db.query("INSERT INTO mail_log (kind, recipient, subject, status, created_at, sent_at) VALUES ('verify', ?, '', 'sent', ?, ?)").run(`filler${i}@example.com`, nowMs, nowMs);
  }
  await insertCode("RK-GGGGG-HHHHH-JJJJJ");
  r = await call("/api/auth/sign-up/email", { body: { email: "user5@example.com", password: "user5-pass-1234", name: "User Five", registrationCode: "RK-GGGGG-HHHHH-JJJJJ" } });
  check("sign-up still succeeds when mail quota exhausted", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 140)}`);
  let queuedRow = null;
  for (let i = 0; i < 20 && !queuedRow; i++) {
    queuedRow = db.query("SELECT * FROM mail_log WHERE recipient = 'user5@example.com' AND status = 'queued'").get();
    if (!queuedRow) await Bun.sleep(300);
  }
  check("verification mail queued at quota cap", !!queuedRow, "no queued row found");
  db.query("DELETE FROM mail_log WHERE recipient LIKE 'filler%@example.com'").run();

  // --- admin registration-code actions (P2) ---
  r = await call("/api/actions", {
    body: { action: "adminGenerateCodes", args: { batch: "smoke-batch", count: 2, maxUses: 1 } },
    cookie: cookie1,
  });
  check("non-admin generate codes -> 403", r.res.status === 403, `got ${r.res.status}`);
  const gen = await action("adminGenerateCodes", { batch: "smoke-batch", count: 2, maxUses: 1, note: "smoke" }, adminCookie);
  check("admin generates 2 codes", gen.codes.length === 2 && gen.codes.every((c) => c.code.startsWith("RK-")), JSON.stringify(gen).slice(0, 120));
  const codeList = await action("adminListCodes", { limit: 50 }, adminCookie);
  const genRow = codeList.codes.find((c) => c.id === gen.codes[0].id);
  check("generated code listed as active", genRow?.status === "active" && genRow?.batch === "smoke-batch" && genRow?.prefix === gen.codes[0].prefix, JSON.stringify(genRow));
  const usageAdmin = await action("adminMailUsage", {}, adminCookie);
  check("adminMailUsage shape", usageAdmin.dayLimit === 100 && usageAdmin.monthLimit === 3000 && Array.isArray(usageAdmin.recent) && usageAdmin.recent.length >= 3, JSON.stringify({ d: usageAdmin.dayUsed, m: usageAdmin.monthUsed }));

  // user3 registers with a generated code
  const U3 = { email: "user3@example.com", pw: "user3-pass-1234", name: "User Three" };
  r = await call("/api/auth/sign-up/email", { body: { email: U3.email, password: "user3-pass-1234", name: U3.name, registrationCode: gen.codes[0].code } });
  check("user3 sign-up with generated code 200", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 140)}`);
  const reds = await action("adminListRedemptions", { limit: 50 }, adminCookie);
  check("redemption recorded for generated code", reds.redemptions.some((x) => x.codeId === gen.codes[0].id && x.email === U3.email && x.prefix === gen.codes[0].prefix), JSON.stringify(reds.redemptions).slice(0, 200));
  const codeList2 = await action("adminListCodes", { limit: 50 }, adminCookie);
  check("generated code now exhausted", codeList2.codes.find((c) => c.id === gen.codes[0].id)?.status === "exhausted");

  // revoke the second code, then sign-up with it must fail
  await action("adminRevokeCode", { id: gen.codes[1].id }, adminCookie);
  const codeList3 = await action("adminListCodes", { limit: 50 }, adminCookie);
  check("second code revoked", codeList3.codes.find((c) => c.id === gen.codes[1].id)?.status === "revoked");
  r = await call("/api/auth/sign-up/email", { body: { email: "user4@example.com", password: "user4-pass-1234", name: "User Four", registrationCode: gen.codes[1].code } });
  check("sign-up with revoked code -> 400", r.res.status === 400, `got ${r.res.status} ${r.text.slice(0, 140)}`);

  // --- banned user cannot sign in (admin plugin) ---
  const users = await call("/api/auth/admin/list-users?limit=10", { method: "GET", cookie: adminCookie });
  const u2row = users.json.users?.find((u) => u.email === U2.email);
  check("admin list-users sees both users", users.res.status === 200 && !!u2row, `got ${users.res.status}`);
  if (u2row) {
    r = await call("/api/auth/admin/ban-user", { body: { userId: u2row.id, banReason: "smoke" }, cookie: adminCookie });
    check("admin ban-user 200", r.res.status === 200, `got ${r.res.status} ${r.text.slice(0, 120)}`);
    r = await call("/api/auth/sign-in/email", { body: { email: U2.email, password: "user2-pass-1234" } });
    check("banned user sign-in rejected", r.res.status !== 200, `got ${r.res.status}`);
    r = await call("/api/actions", { body: { action: "getState", args: {} }, cookie: cookie2 });
    check("banned user existing session rejected", r.res.status === 401, `got ${r.res.status}`);
  }
} finally {
  server.kill();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
