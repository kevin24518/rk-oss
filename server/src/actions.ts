// Actions for the 软考高级系统架构设计师备考空间.
//
// Data model: a seeded 24-week study plan the user checks off, user-entered
// study logs, past-exam session rows (reference links + user's own status
// and scores), curated course/material links, the user's essay materials,
// and a single announcements row refreshed daily from official sources.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
codePrefix,
generateRegistrationCode,
hashRegistrationCode,
normalizeRegistrationCode,
} from "./codes";
import { getMailUsage } from "./mail";

// ---------------------------------------------------------------------------
// Date helpers (calendar dates in Asia/Shanghai, handled as YYYY-MM-DD text)
// ---------------------------------------------------------------------------

function addDays(ymd: string, days: number): string {
const [y = 1970, m = 1, d = 1] = ymd.split("-").map(Number);
const dt = new Date(Date.UTC(y, m - 1, d + days));
const yy = dt.getUTCFullYear();
const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
const dd = String(dt.getUTCDate()).padStart(2, "0");
return `${yy}-${mm}-${dd}`;
}

const PLAN_START = "2026-12-07"; // Monday
const DEFAULT_EXAM_DATE = "2027-05-22"; // expected, pending official notice

const subjectEnum = z.enum(["综合知识", "案例分析", "论文", "模考复盘", "综合"]);
const paperFileCategoryEnum = z.enum([
  "真题试卷",
  "答案解析",
  "论文题目",
  "讲义笔记",
  "其他资料",
]);

// ---------------------------------------------------------------------------
// Blob storage budget (R2 free tier guard)
//
// The file ledger is the paper_files + course_files rows: the sum of their
// sizeBytes is what the app has put into blob storage. Every upload path
// refuses once the ledger would pass ctx.storageCapBytes (default 9 GB,
// safely under the R2 free tier's 10 GB). Large course files (lecture
// videos) upload in 8 MiB parts via the multipart actions below, so no
// single request or server memory buffer ever holds the whole file.
// ---------------------------------------------------------------------------

const COURSE_PART_BYTES = 8 * 1024 * 1024;

async function storageUsedBytes(ctx: Ctx): Promise<number> {
const db = ctx.db<typeof schema>();
const paper = await db
.select({ sizeBytes: schema.paperFiles.sizeBytes })
.from(schema.paperFiles);
const course = await db
.select({ sizeBytes: schema.courseFiles.sizeBytes })
.from(schema.courseFiles);
let total = 0;
for (const r of paper) total += r.sizeBytes;
for (const r of course) total += r.sizeBytes;
return total;
}

function assertStorageRoom(ctx: Ctx, usedBytes: number, addBytes: number) {
if (usedBytes + addBytes > ctx.storageCapBytes) {
const gb = (n: number) => (n / 1_000_000_000).toFixed(2);
throw new Error(
`存储空间不足：已用 ${gb(usedBytes)} GB，本次需要 ${gb(addBytes)} GB，上限 ${gb(ctx.storageCapBytes)} GB。请先删除不需要的文件再上传。`,
);
}
}

function safeUploadName(fileName: string): string {
return fileName.replace(/[^\w.\-\u4e00-\u9fff]+/g, "_").slice(0, 120) || "file";
}

function decodeBase64(dataBase64: string): Uint8Array {
try {
const buf = Buffer.from(dataBase64, "base64");
return new Uint8Array(buf);
} catch {
throw new Error("文件数据损坏，请重新选择文件");
}
}

async function assertLessonExists(ctx: Ctx, lessonId: number) {
const db = ctx.db<typeof schema>();
const rows = await db
.select({ id: schema.courseLessons.id })
.from(schema.courseLessons)
.where(eq(schema.courseLessons.id, lessonId))
.limit(1);
if (rows.length === 0) throw new Error("所选课程节次不存在，请刷新后重试");
}

// ---------------------------------------------------------------------------
// The 24-week plan (from the framework agreed with the user:
// ~10h/week — Mon/Wed/Fri evenings 1h, Sat & Sun ~3.5h each)
// ---------------------------------------------------------------------------

type TaskSeed = {
phase: number;
weekIndex: number;
dayOffset: number;
dayLabel: string;
subject: z.infer<typeof subjectEnum>;
title: string;
estMinutes: number;
};

const PHASE1_TOPICS = [
"计算机系统基础：组成、存储体系与性能评价",
"操作系统：进程管理、内存管理与文件系统",
"计算机网络：TCP/IP、网络规划与高可用",
"数据库系统：关系模型、规范化与并发控制",
"软件工程：开发模型、需求工程与软件测试",
"系统架构设计：架构风格、质量属性与 ABSD",
"信息安全：密码学、访问控制与安全架构",
"嵌入式系统与系统可靠性设计",
];

const PHASE2_TOPICS = [
"架构风格与系统建模案例",
"质量属性与架构评估（SAAM / ATAM）案例",
"数据库设计案例：ER 建模与规范化",
"Web 与分布式系统架构案例",
"微服务与云原生架构案例",
"信息安全架构案例",
"案例真题演练（一）：整套限时完成",
"案例真题演练（二）：整套限时完成",
];

const PHASE3_TOPICS = [
"整理项目素材：选定 1–2 个真实项目，写清背景、规模与本人职责",
"论文框架定型：摘要、正文结构与结尾套路，素材按主题拆段",
"高频主题：论软件架构风格的选择与应用",
"高频主题：论微服务架构设计",
"高频主题：论系统可靠性设计",
];

function buildPlanTasks(): TaskSeed[] {
const tasks: TaskSeed[] = [];
const push = (t: TaskSeed) => tasks.push(t);

// Phase 1 — 基础期， weeks 1–8 (2026-12 – 2027-01)
PHASE1_TOPICS.forEach((topic, i) => {
const week = i + 1;
for (const [off, label] of [
[0, "周一晚"],
[2, "周三晚"],
[4, "周五晚"],
] as const) {
push({
phase: 1, weekIndex: week, dayOffset: off, dayLabel: label,
subject: "综合知识",
title: `精讲 + 章节习题：${topic}`,
estMinutes: 60,
});
}
push({
phase: 1, weekIndex: week, dayOffset: 5, dayLabel: "周六",
subject: "综合知识",
title: `教程精读：${topic}，整理本章思维导图`,
estMinutes: 210,
});
push({
phase: 1, weekIndex: week, dayOffset: 6, dayLabel: "周日",
subject: "综合知识",
title: `按章节刷历年综合知识真题，错题逐题复盘：${topic}`,
estMinutes: 210,
});
});

// Phase 2 — 案例期， weeks 9–16 (2027-02 – 2027-03)
PHASE2_TOPICS.forEach((topic, i) => {
const week = i + 9;
for (const [off, label] of [
[0, "周一晚"],
[2, "周三晚"],
[4, "周五晚"],
] as const) {
push({
phase: 2, weekIndex: week, dayOffset: off, dayLabel: label,
subject: "综合知识",
title: "综合知识真题刷题（按年份整套）+ 错题回顾",
estMinutes: 60,
});
}
push({
phase: 2, weekIndex: week, dayOffset: 5, dayLabel: "周六",
subject: "案例分析",
title: `案例专题限时训练：${topic}`,
estMinutes: 210,
});
push({
phase: 2, weekIndex: week, dayOffset: 6, dayLabel: "周日",
subject: "案例分析",
title: "案例分析历年真题：整套限时做完，逐题对照解析复盘",
estMinutes: 210,
});
});

// Phase 3 — 论文期， weeks 17–21 (2027-03 底 – 2027-04)
PHASE3_TOPICS.forEach((topic, i) => {
const week = i + 17;
for (const [off, label] of [
[0, "周一晚"],
[2, "周三晚"],
[4, "周五晚"],
] as const) {
push({
phase: 3, weekIndex: week, dayOffset: off, dayLabel: label,
subject: "综合",
title: "综合知识 + 案例分析错题回顾，高频考点默写",
estMinutes: 60,
});
}
push({
phase: 3, weekIndex: week, dayOffset: 5, dayLabel: "周六",
subject: "论文",
title: topic,
estMinutes: 210,
});
push({
phase: 3, weekIndex: week, dayOffset: 6, dayLabel: "周日",
subject: "论文",
title: "论文限时写作 1 篇（120 分钟内成文），写完自评并记录复盘要点",
estMinutes: 210,
});
});

// Phase 4 — 冲刺期， weeks 22–24 (2027-05)
const phase4Sat = [
"全真模考（一）：三科同场连考，严格按考试时间",
"全真模考（二）：三科同场连考，严格按考试时间",
"考前收尾：错题清仓 + 高频考点默写 + 调整作息",
];
phase4Sat.forEach((satTitle, i) => {
const week = i + 22;
for (const [off, label] of [
[0, "周一晚"],
[2, "周三晚"],
[4, "周五晚"],
] as const) {
push({
phase: 4, weekIndex: week, dayOffset: off, dayLabel: label,
subject: "综合",
title: "高频考点默写与三科错题回顾",
estMinutes: 60,
});
}
push({
phase: 4, weekIndex: week, dayOffset: 5, dayLabel: "周六",
subject: "模考复盘",
title: satTitle,
estMinutes: 240,
});
push({
phase: 4, weekIndex: week, dayOffset: 6, dayLabel: "周日",
subject: "模考复盘",
title: "模考复盘：三科逐题订正，列出最后一周补漏清单",
estMinutes: 210,
});
});

return tasks;
}

// ---------------------------------------------------------------------------
// Past exam sessions & curated resources (verified sources, see DATA-PLAN.md)
// ---------------------------------------------------------------------------

const GITHUB_KM = "https://github.com/kM-Stone/system_architect";
const GITHUB_MYDOGGER = "https://github.com/mydogger/system_architect";

type PaperSeed = {
label: string;
year: number;
sourceUrl: string | null;
practiceUrl: string | null;
note: string;
};

function buildPaperSeeds(): PaperSeed[] {
const seeds: PaperSeed[] = [];
// Newest first.
seeds.push({
label: "2026年下半年", year: 2026, sourceUrl: null, practiceUrl: null,
note: "机考回忆版真题，尚无稳定解析来源；先以 2025 年及以前真题为主",
});
seeds.push({
label: "2026年上半年", year: 2026, sourceUrl: null, practiceUrl: null,
note: "机考回忆版真题，尚无稳定解析来源；先以 2025 年及以前真题为主",
});
for (const half of ["下半年", "上半年"] as const) {
seeds.push({
label: `2025年${half}`, year: 2025, sourceUrl: GITHUB_KM, practiceUrl: null,
note: "真题及解析见开源资料库（考生回忆整理版）",
});
}
for (const half of ["下半年", "上半年"] as const) {
seeds.push({
label: `2024年${half}`, year: 2024, sourceUrl: GITHUB_KM, practiceUrl: null,
note: "真题及解析见开源资料库（考生回忆整理版）",
});
}
seeds.push({
label: "2023年下半年", year: 2023, sourceUrl: GITHUB_KM, practiceUrl: null,
note: "2023 年起改为计算机化考试，此后真题多为考生回忆版",
});
for (let y = 2022; y >= 2009; y--) {
seeds.push({
label: `${y}年下半年`, year: y, sourceUrl: GITHUB_KM,
practiceUrl:
y === 2021? "https://www.kaowang.cn/shijuan/16042.html": null,
note:
y === 2021
? "考网提供本场次在线做题（答案与解析为第三方整理）"
: "真题及答案详解见开源资料库",
});
}
return seeds;
}

type ResourceSeed = {
title: string;
category: "官方" | "教材" | "课程" | "真题库" | "题库" | "经验";
url: string;
note: string;
};

const RESOURCE_SEEDS: ResourceSeed[] = [
{
title: "中国计算机技术职业资格网",
category: "官方",
url: "https://www.ruankao.org.cn",
note: "考试安排、报名入口、成绩与证书查询的官方来源；2027 年安排以此站发布为准",
},
{
title: "全国软考报名平台",
category: "官方",
url: "https://bm.ruankao.org.cn/sign/welcome",
note: "报名填报与缴费在此完成，须本人登录操作；浙江报名窗口历来较早、较短",
},
{
title: "清华大学出版社 · 系统架构设计师真题分析与解答",
category: "教材",
url: "http://www.tup.tsinghua.edu.cn/bookscenter/book_07815201.html",
note: "出版社图书页。备考主线教材为《系统架构设计师教程（第 2 版）》，购买时以出版社/书店在售信息为准",
},
{
title: "GitHub · kM-Stone/system_architect 备考资料库",
category: "真题库",
url: GITHUB_KM,
note: "开源资料库：2009–2025 年真题及解析、最新教材、论文范文与讲义",
},
{
title: "GitHub · mydogger/system_architect 备考资料库",
category: "真题库",
url: GITHUB_MYDOGGER,
note: "开源资料库：历年真题、教材、讲义与论文资料",
},
{
title: "考网 · 系统架构设计师在线做题",
category: "题库",
url: "https://www.kaowang.cn/shijuan/16042.html",
note: "在线刷题示例页（2021 年下半年真题），答案与解析为第三方整理",
},
{
title: "2026 年系统架构设计师备考注意事项（经验贴）",
category: "经验",
url: "https://sunao.cc/posts/ruankao-architect-2026/",
note: "个人经验贴：考试特点、分阶段策略与常见误区，仅供参考",
},
];

// ---------------------------------------------------------------------------
// 示例在线课程种子：2 节直播 + 12 节录播（3 章），仅用于演示课程板块的
// 直播课表、录播计划与进度功能。部署者应替换为自己的课程目录。
// ---------------------------------------------------------------------------

const stageEnum = z.enum(["基础期", "架构核心", "案例期", "论文期", "冲刺期"]);
type Stage = z.infer<typeof stageEnum>;

type LiveSeed = { title: string; liveDate: string | null; note: string };

const LIVE_SEEDS: LiveSeed[] = [
  { title: "示例直播 · 架构风格与质量属性", liveDate: null, note: "示例数据：开播日期待定" },
  { title: "示例直播 · 案例分析答题方法", liveDate: null, note: "示例数据：开播日期待定" },
];

type ChapterSeed = {
  chapter: string;
  stage: Stage;
  elective?: boolean;
  note?: string; // scheduling hint, stored on every lesson of the group
  lessons: Array<readonly [string, string]>; // [title, "MM:SS"]
};

// Recorded lessons in study-plan order (stages aligned with the 24-week
// plan; within a stage, chapters follow the report's sequencing).
const CHAPTER_SEEDS: ChapterSeed[] = [
  {
    chapter: "第一章-计算机系统基础",
    stage: "基础期",
    lessons: [
      ["操作系统概述", "18:24"],
      ["进程与线程", "32:10"],
      ["存储管理与虚拟内存", "27:45"],
      ["计算机组成与性能指标", "24:30"],
    ],
  },
  {
    chapter: "第二章-数据库系统",
    stage: "基础期",
    lessons: [
      ["关系模型与关系代数", "29:18"],
      ["函数依赖与范式", "35:42"],
      ["事务与并发控制", "31:05"],
      ["数据库设计流程", "26:37"],
    ],
  },
  {
    chapter: "第三章-系统架构设计",
    stage: "架构核心",
    lessons: [
      ["架构风格概览", "33:21"],
      ["质量属性与场景", "28:54"],
      ["架构评估方法", "36:16"],
      ["微服务架构要点", "30:48"],
    ],
  },
];

function durationToSec(mmss: string): number {
  const [m = 0, s = 0] = mmss.split(":").map(Number);
  return m * 60 + s;
}

// ---------------------------------------------------------------------------
// Per-lesson external links + handout PDFs.
// （开源版）课程节次不预置任何外部平台链接：视频与讲义由管理员在节次下
// 自行上传，或在节次里填写任意公开视频页地址作为「课程原页」。

// ---------------------------------------------------------------------------
// Shared response shapes
// ---------------------------------------------------------------------------

const announcementShape = z.object({
examPlanStatus: z.string(),
examPlanDetail: z.string(),
zhejiangStatus: z.string(),
zhejiangDetail: z.string(),
summary: z.string(),
sourceUrls: z.array(z.string()),
checkedAt: z.string(),
});

const okResponse = z.object({ ok: z.literal(true)});

type AnnouncementRow = typeof schema.announcements.$inferSelect;

function toAnnouncement(row: AnnouncementRow): z.infer<typeof announcementShape> {
let urls: string[] = [];
try {
const parsed: unknown = JSON.parse(row.sourceUrls);
if (Array.isArray(parsed)) {
urls = parsed.filter((u): u is string => typeof u === "string");
}
} catch {
urls = [];
}
return {
examPlanStatus: row.examPlanStatus,
examPlanDetail: row.examPlanDetail,
zhejiangStatus: row.zhejiangStatus,
zhejiangDetail: row.zhejiangDetail,
summary: row.summary,
sourceUrls: urls,
checkedAt: row.checkedAt.toISOString(),
};
}

async function getSetting(
ctx: Ctx,
key: string,
fallback: string,
): Promise<string> {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.settings)
.where(eq(schema.settings.key, key))
.limit(1);
return rows[0]?.value?? fallback;
}

/**
 * The signed-in user's id for per-user data (progress, study logs,
 * materials, personal exam date). The HTTP layer guarantees a session for
 * /api/actions; in-process system calls (isSystem) have no user and must
 * not touch per-user actions.
 */
function currentUserId(ctx: Ctx): string {
if (!ctx.user) throw new Error("未登录");
return ctx.user.id;
}

/**
 * Defense in depth for the admin-only actions: the HTTP layer already
 * rejects non-admins (see ADMIN_ACTIONS in app.ts); this keeps the
 * guarantee if an action is ever invoked from another entry point.
 */
function requireAdmin(ctx: Ctx): void {
if (ctx.isSystem) return;
if (!ctx.user || ctx.user.role !== "admin") {
throw new Error("需要管理员权限");
}
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export const Actions = {
seedInitial: defineAction({
description:
"Seeds the study plan, past-exam sessions, curated resources and the initial announcement status exactly once; never overwrites existing rows or user progress.",
request: z.object({}),
response: okResponse,
async handler(ctx): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const existing = await db.select().from(schema.planTasks).limit(1);
if (existing.length > 0) return { ok: true};

const statements: BatchItem<"sqlite">[] = [];
statements.push(
db
.insert(schema.settings)
.values({ key: "exam_date", value: DEFAULT_EXAM_DATE}),
);
statements.push(
db
.insert(schema.settings)
.values({ key: "plan_start", value: PLAN_START}),
);

buildPlanTasks().forEach((t, i) => {
statements.push(
db.insert(schema.planTasks).values({
phase: t.phase,
weekIndex: t.weekIndex,
weekStart: addDays(PLAN_START, (t.weekIndex - 1) * 7),
dayOffset: t.dayOffset,
dayLabel: t.dayLabel,
subject: t.subject,
title: t.title,
estMinutes: t.estMinutes,
sort: i,
}),
);
});

buildPaperSeeds().forEach((p, i) => {
statements.push(
db.insert(schema.paperSessions).values({
label: p.label,
year: p.year,
sourceUrl: p.sourceUrl,
practiceUrl: p.practiceUrl,
note: p.note,
sort: i,
}),
);
});

RESOURCE_SEEDS.forEach((r, i) => {
statements.push(
db.insert(schema.resources).values({
title: r.title,
category: r.category,
url: r.url,
note: r.note,
sort: i,
}),
);
});

statements.push(
db.insert(schema.announcements).values({
id: 1,
examPlanStatus: "未公布",
examPlanDetail:
"中国计算机技术职业资格网的考试安排栏目目前最新仍为 2026 年度文件，2027 年度考试工作安排尚未发布。",
zhejiangStatus: "未公布",
zhejiangDetail:
"浙江省 2027 年上半年软考报名通知尚未发布；按 2026 年节奏，浙江属报名早批（约 3 月上旬开放，窗口较紧）。",
summary:
"先按计划复习，不必等公告；年度安排多在 1–3 月发布，本页每天自动核查一次官方动态。",
sourceUrls: JSON.stringify(["https://www.ruankao.org.cn"]),
checkedAt: new Date(),
}),
);

const [first,...rest] = statements;
if (first) await db.batch([first,...rest]);
ctx.invalidateQueries();
return { ok: true};
},
}),

getState: defineAction({
description:
"Returns the full study-space state: settings, plan tasks, study logs, past-exam sessions, resources, essay materials and the latest announcement status.",
request: z.object({}),
response: z.object({
examDate: z.string(),
planStart: z.string(),
tasks: z.array(
z.object({
id: z.number(),
phase: z.number(),
weekIndex: z.number(),
weekStart: z.string(),
dueDate: z.string(),
dayLabel: z.string(),
subject: subjectEnum,
title: z.string(),
estMinutes: z.number(),
done: z.boolean(),
}),
),
logs: z.array(
z.object({
id: z.number(),
date: z.string(),
minutes: z.number(),
subject: subjectEnum,
note: z.string(),
}),
),
papers: z.array(
z.object({
id: z.number(),
label: z.string(),
year: z.number(),
sourceUrl: z.string().nullable(),
practiceUrl: z.string().nullable(),
note: z.string(),
status: z.enum(["not_started", "done", "reviewed"]),
scoreZonghe: z.number().nullable(),
scoreAnli: z.number().nullable(),
scoreLunwen: z.number().nullable(),
}),
),
paperFiles: z.array(
z.object({
id: z.number(),
paperSessionId: z.number().nullable(),
paperLabel: z.string().nullable(),
title: z.string(),
fileName: z.string(),
mimeType: z.string(),
sizeBytes: z.number(),
category: paperFileCategoryEnum,
note: z.string(),
createdAt: z.string(),
}),
),
resources: z.array(
z.object({
id: z.number(),
title: z.string(),
category: z.enum(["官方", "教材", "课程", "真题库", "题库", "经验"]),
url: z.string().nullable(),
note: z.string(),
}),
),
materials: z.array(
z.object({
id: z.number(),
kind: z.enum(["project", "essay"]),
title: z.string(),
background: z.string(),
techStack: z.string(),
points: z.string(),
score: z.number().nullable(),
updatedAt: z.string(),
}),
),
announcement: announcementShape.nullable(),
courseLessons: z.array(
z.object({
id: z.number(),
kind: z.enum(["live", "recorded"]),
chapter: z.string(),
title: z.string(),
durationSec: z.number(),
liveDate: z.string().nullable(),
liveTime: z.string().nullable(),
stage: stageEnum.nullable(),
elective: z.boolean(),
note: z.string(),
videoUrl: z.string().nullable(),
done: z.boolean(),
noHandout: z.boolean(),
}),
),
courseFiles: z.array(
z.object({
id: z.number(),
courseLessonId: z.number(),
lessonTitle: z.string(),
title: z.string(),
fileName: z.string(),
mimeType: z.string(),
sizeBytes: z.number(),
note: z.string(),
}),
),
}),
async handler(ctx) {
const db = ctx.db<typeof schema>();
const userId = currentUserId(ctx);
// The exam date is per-user once set (user_settings); the global
// settings row stays as the default for users who never changed it.
const userSettingRows = await db
.select()
.from(schema.userSettings)
.where(eq(schema.userSettings.userId, userId))
.limit(1);
const examDate =
userSettingRows[0]?.examDate ??
(await getSetting(ctx, "exam_date", DEFAULT_EXAM_DATE));
const planStart = await getSetting(ctx, "plan_start", PLAN_START);

const taskRows = await db
.select()
.from(schema.planTasks)
.orderBy(asc(schema.planTasks.sort));
const logRows = await db
.select()
.from(schema.studyLogs)
.where(eq(schema.studyLogs.userId, userId))
.orderBy(desc(schema.studyLogs.date), desc(schema.studyLogs.id))
.limit(200);
const paperRows = await db
.select()
.from(schema.paperSessions)
.orderBy(asc(schema.paperSessions.sort));
const resourceRows = await db
.select()
.from(schema.resources)
.orderBy(asc(schema.resources.sort), asc(schema.resources.id));
const materialRows = await db
.select()
.from(schema.materials)
.where(eq(schema.materials.userId, userId))
.orderBy(desc(schema.materials.updatedAt));
// Per-user progress overlays for the shared content rows.
const taskProgressRows = await db
.select()
.from(schema.userTaskProgress)
.where(eq(schema.userTaskProgress.userId, userId));
const taskDone = new Map(taskProgressRows.map((r) => [r.taskId, r.done]));
const lessonProgressRows = await db
.select()
.from(schema.userLessonProgress)
.where(eq(schema.userLessonProgress.userId, userId));
const lessonDone = new Map(
lessonProgressRows.map((r) => [r.lessonId, r.done]),
);
const paperProgressRows = await db
.select()
.from(schema.userPaperProgress)
.where(eq(schema.userPaperProgress.userId, userId));
const paperProgress = new Map(
paperProgressRows.map((r) => [r.sessionId, r]),
);
const paperFileRows = await db
.select()
.from(schema.paperFiles)
.orderBy(desc(schema.paperFiles.createdAt), desc(schema.paperFiles.id))
.limit(500);
const annRows = await db
.select()
.from(schema.announcements)
.where(eq(schema.announcements.id, 1))
.limit(1);
const courseLessonRows = await db
.select()
.from(schema.courseLessons)
.orderBy(asc(schema.courseLessons.sort), asc(schema.courseLessons.id));
const courseFileRows = await db
.select()
.from(schema.courseFiles)
.orderBy(asc(schema.courseFiles.id));

const paperLabelById = new Map(paperRows.map((p) => [p.id, p.label]));
// File URLs are deliberately NOT issued here: blob URLs are fetched fresh
// at click time via getPaperFileUrl / getCourseFileUrl, so a page left open
// for a long time never previews through a stale link, and this response
// stays small (no per-file URL signing for hundreds of files).
const paperFiles = paperFileRows.map((f) => ({
id: f.id,
paperSessionId: f.paperSessionId,
paperLabel: f.paperSessionId
? (paperLabelById.get(f.paperSessionId) ?? null)
: null,
title: f.title,
fileName: f.fileName,
mimeType: f.mimeType,
sizeBytes: f.sizeBytes,
category: f.category,
note: f.note,
createdAt: f.createdAt.toISOString(),
}));

// The stored course_files contain exact duplicate rows from the two import
// passes (same lesson + file name + size). Collapse them for display so
// counts and lists show each stored handout once; rows in the DB are kept.
const seenCourseFile = new Set<string>();
const uniqueCourseFileRows = courseFileRows.filter((f) => {
const key = `${f.courseLessonId}|${f.fileName}|${f.sizeBytes}`;
if (seenCourseFile.has(key)) return false;
seenCourseFile.add(key);
return true;
});

return {
examDate,
planStart,
tasks: taskRows.map((t) => ({
id: t.id,
phase: t.phase,
weekIndex: t.weekIndex,
weekStart: t.weekStart,
dueDate: addDays(t.weekStart, t.dayOffset),
dayLabel: t.dayLabel,
subject: t.subject,
title: t.title,
estMinutes: t.estMinutes,
done: taskDone.get(t.id) === 1,
})),
logs: logRows.map((l) => ({
id: l.id,
date: l.date,
minutes: l.minutes,
subject: l.subject,
note: l.note,
})),
papers: paperRows.map((p) => {
const prog = paperProgress.get(p.id);
return {
id: p.id,
label: p.label,
year: p.year,
sourceUrl: p.sourceUrl,
practiceUrl: p.practiceUrl,
note: p.note,
status: prog?.status ?? "not_started",
scoreZonghe: prog?.scoreZonghe ?? null,
scoreAnli: prog?.scoreAnli ?? null,
scoreLunwen: prog?.scoreLunwen ?? null,
};
}),
paperFiles,
resources: resourceRows.map((r) => ({
id: r.id,
title: r.title,
category: r.category,
url: r.url,
note: r.note,
})),
materials: materialRows.map((m) => ({
id: m.id,
kind: m.kind,
title: m.title,
background: m.background,
techStack: m.techStack,
points: m.points,
score: m.score,
updatedAt: m.updatedAt.toISOString(),
})),
announcement: annRows[0]? toAnnouncement(annRows[0]): null,
courseLessons: courseLessonRows.map((l) => ({
id: l.id,
kind: l.kind,
chapter: l.chapter,
title: l.title,
durationSec: l.durationSec,
liveDate: l.liveDate,
liveTime: l.liveTime,
stage: l.stage,
elective: l.elective === 1,
note: l.note,
videoUrl: l.videoUrl,
done: lessonDone.get(l.id) === 1,
noHandout: false,
})),
courseFiles: uniqueCourseFileRows.map((f) => {
const lesson = courseLessonRows.find((l) => l.id === f.courseLessonId);
return {
id: f.id,
courseLessonId: f.courseLessonId,
lessonTitle: lesson ? `${lesson.chapter} · ${lesson.title}` : "",
title: f.title,
fileName: f.fileName,
mimeType: f.mimeType,
sizeBytes: f.sizeBytes,
note: f.note,
};
}),
};
},
}),

seedSampleCourse: defineAction({
description:
"Seeds a small sample online-course catalog (2 live sessions + 12 recorded lessons in plan-stage order) exactly once; deployers replace it with their own course data. Never overwrites existing rows or check-offs.",
request: z.object({}),
response: z.object({
ok: z.literal(true),
liveCount: z.number(),
recordedCount: z.number(),
}),
async handler(ctx): Promise<{
ok: true;
liveCount: number;
recordedCount: number;
}> {
const db = ctx.db<typeof schema>();
const existing = await db
.select({ id: schema.courseLessons.id })
.from(schema.courseLessons)
.limit(1);
if (existing.length > 0) {
const all = await db.select().from(schema.courseLessons);
return {
ok: true,
liveCount: all.filter((l) => l.kind === "live").length,
recordedCount: all.filter((l) => l.kind === "recorded").length,
};
}

const statements: BatchItem<"sqlite">[] = [];
let sort = 0;
for (const live of LIVE_SEEDS) {
statements.push(
db.insert(schema.courseLessons).values({
kind: "live",
chapter: "",
title: live.title,
durationSec: 0,
liveDate: live.liveDate,
liveTime: "19:30",
stage: null,
elective: 0,
note: live.note,
sort: sort++,
}),
);
}
for (const group of CHAPTER_SEEDS) {
for (const [title, mmss] of group.lessons) {
statements.push(
db.insert(schema.courseLessons).values({
kind: "recorded",
chapter: group.chapter,
title,
durationSec: durationToSec(mmss),
liveDate: null,
liveTime: null,
stage: group.stage,
elective: group.elective ? 1 : 0,
note: group.note ?? "",
sort: sort++,
}),
);
}
}


const [first, ...rest] = statements;
if (first) await db.batch([first, ...rest]);
ctx.invalidateQueries();
return {
ok: true,
liveCount: LIVE_SEEDS.length,
recordedCount: CHAPTER_SEEDS.reduce((n, g) => n + g.lessons.length, 0),
};
},
}),

toggleCourseLesson: defineAction({
description:
"Marks one course lesson (live session or recording) watched/done or not done.",
request: z.object({ id: z.number().int().positive(), done: z.boolean() }),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const userId = currentUserId(ctx);
await db
.insert(schema.userLessonProgress)
.values({
userId,
lessonId: args.id,
done: args.done ? 1 : 0,
doneAt: args.done ? new Date() : null,
})
.onConflictDoUpdate({
target: [
schema.userLessonProgress.userId,
schema.userLessonProgress.lessonId,
],
set: { done: args.done ? 1 : 0, doneAt: args.done ? new Date() : null },
});
ctx.invalidateQueries();
return { ok: true };
},
}),

toggleTask: defineAction({
description: "Marks one plan task done or not done.",
request: z.object({ id: z.number().int().positive(), done: z.boolean()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const userId = currentUserId(ctx);
await db
.insert(schema.userTaskProgress)
.values({
userId,
taskId: args.id,
done: args.done ? 1 : 0,
doneAt: args.done ? new Date() : null,
})
.onConflictDoUpdate({
target: [schema.userTaskProgress.userId, schema.userTaskProgress.taskId],
set: { done: args.done ? 1 : 0, doneAt: args.done ? new Date() : null },
});
ctx.invalidateQueries();
return { ok: true};
},
}),

setExamDate: defineAction({
description:
"Updates the expected exam date used for the countdown (the official 2027 date is not yet published).",
request: z.object({
date: z
.string()
.regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD"),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const userId = currentUserId(ctx);
// Personal exam date: stored per user; the global settings row remains
// the default for everyone who has not set their own.
await db
.insert(schema.userSettings)
.values({ userId, examDate: args.date })
.onConflictDoUpdate({
target: schema.userSettings.userId,
set: { examDate: args.date },
});
ctx.invalidateQueries();
return { ok: true};
},
}),

addStudyLog: defineAction({
description: "Adds one study log entry (date, minutes, subject, note).",
request: z.object({
date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD"),
minutes: z.number().int().min(5).max(720),
subject: subjectEnum,
note: z.string().max(300).default(""),
}),
response: z.object({ id: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const result = await db
.insert(schema.studyLogs)
.values({
userId: currentUserId(ctx),
date: args.date,
minutes: args.minutes,
subject: args.subject,
note: args.note,
})
.returning({ id: schema.studyLogs.id});
const inserted = result[0];
if (!inserted) throw new Error("addStudyLog: insert returned no rows");
ctx.invalidateQueries();
return { id: inserted.id};
},
}),

deleteStudyLog: defineAction({
description: "Deletes one study log entry by id.",
request: z.object({ id: z.number().int().positive()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
await db
.delete(schema.studyLogs)
.where(
and(
eq(schema.studyLogs.id, args.id),
eq(schema.studyLogs.userId, currentUserId(ctx)),
),
);
ctx.invalidateQueries();
return { ok: true};
},
}),

updatePaperSession: defineAction({
description:
"Updates the user's progress on one past-exam session: status and per-subject scores (0–75, null clears).",
request: z.object({
id: z.number().int().positive(),
status: z.enum(["not_started", "done", "reviewed"]),
scoreZonghe: z.number().int().min(0).max(75).nullable(),
scoreAnli: z.number().int().min(0).max(75).nullable(),
scoreLunwen: z.number().int().min(0).max(75).nullable(),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const userId = currentUserId(ctx);
const values = {
status: args.status,
scoreZonghe: args.scoreZonghe,
scoreAnli: args.scoreAnli,
scoreLunwen: args.scoreLunwen,
};
await db
.insert(schema.userPaperProgress)
.values({ userId, sessionId: args.id, ...values })
.onConflictDoUpdate({
target: [
schema.userPaperProgress.userId,
schema.userPaperProgress.sessionId,
],
set: values,
});
ctx.invalidateQueries();
return { ok: true};
},
}),

uploadPaperFile: defineAction({
description:
"Uploads a real file (PDF, image, Word, text, zip, etc.) into the past-paper file library, stored as a blob and attached to a paper session.",
request: z.object({
paperSessionId: z.number().int().positive().nullable().default(null),
title: z.string().trim().min(1).max(160),
fileName: z.string().trim().min(1).max(255),
mimeType: z.string().trim().max(120).default("application/octet-stream"),
category: paperFileCategoryEnum.default("真题试卷"),
note: z.string().max(500).default(""),
dataBase64: z.string().min(1).max(28000000),
}),
response: z.object({ id: z.number() }),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
// Validate session exists when provided
if (args.paperSessionId != null) {
const rows = await db
.select({ id: schema.paperSessions.id })
.from(schema.paperSessions)
.where(eq(schema.paperSessions.id, args.paperSessionId))
.limit(1);
if (rows.length === 0) throw new Error("所选场次不存在，请重新选择");
}
let bytes: Uint8Array;
try {
const buf = Buffer.from(args.dataBase64, "base64");
bytes = new Uint8Array(buf);
} catch {
throw new Error("文件数据损坏，请重新选择文件");
}
if (bytes.byteLength === 0) throw new Error("文件为空，请重新选择");
if (bytes.byteLength > 20 * 1024 * 1024)
throw new Error("文件超过 20 MB 上限，请压缩后重试");
assertStorageRoom(ctx, await storageUsedBytes(ctx), bytes.byteLength);
const safeName = args.fileName.replace(/[^\w.\-\u4e00-\u9fff]+/g, "_").slice(0, 120);
const blobKey = `paper-files/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
await ctx.blobs.put(blobKey, bytes, {
contentType: args.mimeType || "application/octet-stream",
});
const result = await db
.insert(schema.paperFiles)
.values({
paperSessionId: args.paperSessionId,
title: args.title,
fileName: args.fileName,
blobKey,
mimeType: args.mimeType || "application/octet-stream",
sizeBytes: bytes.byteLength,
category: args.category,
note: args.note,
})
.returning({ id: schema.paperFiles.id });
const inserted = result[0];
if (!inserted) throw new Error("uploadPaperFile: insert returned no rows");
ctx.invalidateQueries();
return { id: inserted.id };
},
}),

deletePaperFile: defineAction({
description: "Deletes one file from the past-paper file library (blob + row).",
request: z.object({ id: z.number().int().positive() }),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.paperFiles)
.where(eq(schema.paperFiles.id, args.id))
.limit(1);
const row = rows[0];
if (row) {
try {
await ctx.blobs.delete(row.blobKey);
} catch {
// blob may already be gone; still remove the row
}
await db
.delete(schema.paperFiles)
.where(eq(schema.paperFiles.id, args.id));
}
ctx.invalidateQueries();
return { ok: true };
},
}),

getStorageUsage: defineAction({
description:
"Returns the total bytes the file libraries (past papers + course files) occupy in blob storage and the configured cap (default 9 GB, guarding the R2 free tier's 10 GB).",
request: z.object({}),
response: z.object({ usedBytes: z.number(), capBytes: z.number() }),
async handler(ctx) {
return { usedBytes: await storageUsedBytes(ctx), capBytes: ctx.storageCapBytes };
},
}),

uploadCourseFile: defineAction({
description:
"Uploads one file (document, image, or a small video up to 20 MB) into a course lesson's file list, stored as a blob. Large videos use the multipart actions instead.",
request: z.object({
courseLessonId: z.number().int().positive(),
title: z.string().trim().min(1).max(160),
fileName: z.string().trim().min(1).max(255),
mimeType: z.string().trim().max(120).default("application/octet-stream"),
note: z.string().max(500).default(""),
dataBase64: z.string().min(1).max(28000000),
}),
response: z.object({ id: z.number() }),
async handler(ctx, args) {
await assertLessonExists(ctx, args.courseLessonId);
const bytes = decodeBase64(args.dataBase64);
if (bytes.byteLength === 0) throw new Error("文件为空，请重新选择");
if (bytes.byteLength > 20 * 1024 * 1024)
throw new Error("文件超过 20 MB，请改用分片上传（选择视频文件时会自动分片）");
assertStorageRoom(ctx, await storageUsedBytes(ctx), bytes.byteLength);
const blobKey = `course-files/uploads/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeUploadName(args.fileName)}`;
await ctx.blobs.put(blobKey, bytes, {
contentType: args.mimeType || "application/octet-stream",
});
const db = ctx.db<typeof schema>();
const result = await db
.insert(schema.courseFiles)
.values({
courseLessonId: args.courseLessonId,
title: args.title,
fileName: args.fileName,
blobKey,
mimeType: args.mimeType || "application/octet-stream",
sizeBytes: bytes.byteLength,
note: args.note,
})
.returning({ id: schema.courseFiles.id });
const inserted = result[0];
if (!inserted) throw new Error("uploadCourseFile: insert returned no rows");
ctx.invalidateQueries();
return { id: inserted.id };
},
}),

beginCourseFileUpload: defineAction({
description:
"Starts a multipart upload for a large course file (e.g. a lecture video). Checks the storage cap against the declared size up front and returns the part size the client must slice by.",
request: z.object({
courseLessonId: z.number().int().positive(),
fileName: z.string().trim().min(1).max(255),
mimeType: z.string().trim().max(120).default("application/octet-stream"),
sizeBytes: z.number().int().positive().max(9000000000),
}),
response: z.object({
uploadId: z.string(),
blobKey: z.string(),
partBytes: z.number(),
}),
async handler(ctx, args) {
await assertLessonExists(ctx, args.courseLessonId);
assertStorageRoom(ctx, await storageUsedBytes(ctx), args.sizeBytes);
const blobKey = `course-files/uploads/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeUploadName(args.fileName)}`;
const { uploadId } = await ctx.blobs.createMultipart(
blobKey,
args.mimeType || "application/octet-stream",
);
return { uploadId, blobKey, partBytes: COURSE_PART_BYTES };
},
}),

uploadCourseFilePart: defineAction({
description: "Uploads one part (up to 8 MiB) of a multipart course file upload.",
request: z.object({
blobKey: z.string().min(1).max(400),
uploadId: z.string().min(1).max(512),
partNumber: z.number().int().min(1).max(10000),
dataBase64: z.string().min(1).max(11200000),
}),
response: z.object({ partNumber: z.number(), etag: z.string() }),
async handler(ctx, args) {
const bytes = decodeBase64(args.dataBase64);
if (bytes.byteLength === 0) throw new Error("分片为空，请重试");
if (bytes.byteLength > COURSE_PART_BYTES)
throw new Error("分片超过大小上限，请重试");
return ctx.blobs.uploadPart(args.blobKey, args.uploadId, args.partNumber, bytes);
},
}),

finishCourseFileUpload: defineAction({
description:
"Completes a multipart course file upload: assembles the parts in blob storage and registers the file on the lesson.",
request: z.object({
courseLessonId: z.number().int().positive(),
blobKey: z.string().min(1).max(400),
uploadId: z.string().min(1).max(512),
parts: z
.array(z.object({ partNumber: z.number().int().min(1), etag: z.string().min(1) }))
.min(1)
.max(10000),
title: z.string().trim().min(1).max(160),
fileName: z.string().trim().min(1).max(255),
mimeType: z.string().trim().max(120).default("application/octet-stream"),
sizeBytes: z.number().int().positive(),
note: z.string().max(500).default(""),
}),
response: z.object({ id: z.number() }),
async handler(ctx, args) {
await assertLessonExists(ctx, args.courseLessonId);
assertStorageRoom(ctx, await storageUsedBytes(ctx), args.sizeBytes);
await ctx.blobs.completeMultipart(args.blobKey, args.uploadId, args.parts);
const db = ctx.db<typeof schema>();
const result = await db
.insert(schema.courseFiles)
.values({
courseLessonId: args.courseLessonId,
title: args.title,
fileName: args.fileName,
blobKey: args.blobKey,
mimeType: args.mimeType || "application/octet-stream",
sizeBytes: args.sizeBytes,
note: args.note,
})
.returning({ id: schema.courseFiles.id });
const inserted = result[0];
if (!inserted) throw new Error("finishCourseFileUpload: insert returned no rows");
ctx.invalidateQueries();
return { id: inserted.id };
},
}),

abortCourseFileUpload: defineAction({
description: "Aborts a multipart course file upload and discards its parts.",
request: z.object({
blobKey: z.string().min(1).max(400),
uploadId: z.string().min(1).max(512),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
try {
await ctx.blobs.abortMultipart(args.blobKey, args.uploadId);
} catch {
// already gone; aborting is best-effort
}
return { ok: true };
},
}),

deleteCourseFile: defineAction({
description: "Deletes one course file (blob + row), freeing its storage.",
request: z.object({ id: z.number().int().positive() }),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.courseFiles)
.where(eq(schema.courseFiles.id, args.id))
.limit(1);
const row = rows[0];
if (row) {
try {
await ctx.blobs.delete(row.blobKey);
} catch {
// blob may already be gone; still remove the row
}
await db
.delete(schema.courseFiles)
.where(eq(schema.courseFiles.id, args.id));
}
ctx.invalidateQueries();
return { ok: true };
},
}),

importPaperFilesFromGithub: defineAction({
description:
"Downloads the 10 verified past-paper files (2015–2018 综合版 PDFs from mydogger/system_architect, 2022 & 2024 三科真题解析图 from kM-Stone/system_architect) directly from GitHub raw URLs on the server and stores them in the file library. Idempotent: a file already present for the same session with the same file name is skipped.",
request: z.object({}),
response: z.object({
imported: z.array(
z.object({ title: z.string(), sizeBytes: z.number() }),
),
skipped: z.array(z.string()),
failed: z.array(z.string()),
}),
async handler(ctx) {
const db = ctx.db<typeof schema>();
const NOTE =
"来源：GitHub 开源资料库（mydogger/system_architect 或 kM-Stone/system_architect），第三方整理，非官方标准答案";
type ImportSpec = {
sessionLabel: string;
title: string;
category: z.infer<typeof paperFileCategoryEnum>;
mimeType: string;
url: string;
};
const rawA =
"https://raw.githubusercontent.com/mydogger/system_architect/master/";
const rawB =
"https://raw.githubusercontent.com/kM-Stone/system_architect/master/";
const enc = (path: string) =>
path.split("/").map(encodeURIComponent).join("/");
const dirA = "真题（截至2018年）/历年真题及解析（截至2018年）";
const specs: ImportSpec[] = [];
for (const year of [2018, 2017, 2016, 2015] as const) {
const fileName = `${year}年系统架构师考试综合版.pdf`;
specs.push({
sessionLabel: `${year}年下半年`,
title: `${year}年下半年真题综合版（含三科）`,
category: "答案解析",
mimeType: "application/pdf",
url: rawA + enc(`${dirA}/${year}年/${fileName}`),
});
}
const imgSpecs: Array<{
year: number;
file: string;
title: string;
category: z.infer<typeof paperFileCategoryEnum>;
}> = [
{
year: 2022,
file: "2022年系统架构师考试科目一综合知识真题及解析.jpg",
title: "2022年下半年·综合知识真题及解析（图）",
category: "答案解析",
},
{
year: 2022,
file: "2022年系统架构师考试科目二案例分析真题及解析.jpg",
title: "2022年下半年·案例分析真题及解析（图）",
category: "答案解析",
},
{
year: 2022,
file: "2022年系统架构师考试科目三论文.jpg",
title: "2022年下半年·论文题目（图）",
category: "论文题目",
},
{
year: 2024,
file: "2024年系统架构师考试科目一综合知识真题及解析.jpg",
title: "2024年下半年·综合知识真题及解析（图）",
category: "答案解析",
},
{
year: 2024,
file: "2024年系统架构师考试科目二案例分析真题及解析.jpg",
title: "2024年下半年·案例分析真题及解析（图）",
category: "答案解析",
},
{
year: 2024,
file: "2024年系统架构师考试科目三论文.jpg",
title: "2024年下半年·论文题目（图）",
category: "论文题目",
},
];
for (const s of imgSpecs) {
specs.push({
sessionLabel: `${s.year}年下半年`,
title: s.title,
category: s.category,
mimeType: "image/jpeg",
url: rawB + enc(`项目图片/${s.file}`),
});
}

const sessionRows = await db.select().from(schema.paperSessions);
const sessionIdByLabel = new Map(sessionRows.map((p) => [p.label, p.id]));
const existingRows = await db.select().from(schema.paperFiles);
const existingKeys = new Set(
existingRows.map(
(f) => `${f.paperSessionId ?? 0}|${f.fileName}`,
),
);

const imported: Array<{ title: string; sizeBytes: number }> = [];
const skipped: string[] = [];
const failed: string[] = [];

for (const spec of specs) {
const sessionId = sessionIdByLabel.get(spec.sessionLabel);
if (sessionId == null) {
failed.push(`${spec.title}：找不到场次「${spec.sessionLabel}」`);
continue;
}
const fileName = decodeURIComponent(
spec.url.split("/").pop() ?? spec.title,
);
if (existingKeys.has(`${sessionId}|${fileName}`)) {
skipped.push(spec.title);
continue;
}
try {
const res = await fetch(spec.url, {
headers: { "User-Agent": "Mozilla/5.0 (Muse study space import)" },
});
if (!res.ok) {
failed.push(`${spec.title}：下载失败 HTTP ${res.status}`);
continue;
}
const buf = new Uint8Array(await res.arrayBuffer());
if (buf.byteLength === 0) {
failed.push(`${spec.title}：下载内容为空`);
continue;
}
if (buf.byteLength > 20 * 1024 * 1024) {
failed.push(`${spec.title}：文件超过 20 MB 上限`);
continue;
}
// Sanity-check magic bytes: PDF starts with %PDF, JPEG with FFD8.
const isPdf =
buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
if (spec.mimeType === "application/pdf" && !isPdf) {
failed.push(`${spec.title}：内容不是 PDF，已跳过`);
continue;
}
if (spec.mimeType === "image/jpeg" && !isJpeg) {
failed.push(`${spec.title}：内容不是 JPEG，已跳过`);
continue;
}
const safeName = fileName
.replace(/[^\w.\-\u4e00-\u9fff]+/g, "_")
.slice(0, 120);
const blobKey = `paper-files/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
await ctx.blobs.put(blobKey, buf, { contentType: spec.mimeType });
await db.insert(schema.paperFiles).values({
paperSessionId: sessionId,
title: spec.title,
fileName,
blobKey,
mimeType: spec.mimeType,
sizeBytes: buf.byteLength,
category: spec.category,
note: NOTE,
});
existingKeys.add(`${sessionId}|${fileName}`);
imported.push({ title: spec.title, sizeBytes: buf.byteLength });
} catch (e) {
failed.push(
`${spec.title}：${e instanceof Error ? e.message : "下载或入库失败"}`,
);
}
}
if (imported.length > 0) ctx.invalidateQueries();
return { imported, skipped, failed };
},
}),

importMissingPaperFiles: defineAction({
description:
"Backfills the past-paper file library for every session that still lacks files: downloads the verified PDFs (2009–2014 分科四件套, 2019, 2020, 2021, 2022, 2023) server-side from the huoxudong125/system_architect GitHub repo, and archives the web-only 机考回忆版 articles for 2024H1, 2025H1, 2025H2, 2026H1 and 2026H2 as Markdown files fetched server-side. Idempotent: a file already present for the same session with the same file name is skipped; existing rows, links, statuses and scores are untouched.",
request: z.object({}),
response: z.object({
imported: z.array(
z.object({
title: z.string(),
sessionLabel: z.string(),
sizeBytes: z.number(),
}),
),
skipped: z.array(z.string()),
failed: z.array(z.string()),
totalFiles: z.number(),
}),
async handler(ctx) {
const db = ctx.db<typeof schema>();
type Category = z.infer<typeof paperFileCategoryEnum>;
const NOTE_A =
"来源：GitHub 开源资料库 huoxudong125/system_architect，第三方整理，非官方标准答案";
const RAW =
"https://raw.githubusercontent.com/huoxudong125/system_architect/main/";
const DIR = "03、历年真题(2009年-2024年)+答案解析";
const enc = (path: string) =>
path.split("/").map(encodeURIComponent).join("/");

// ----- Part A: GitHub PDFs (paths verified against the repo tree) -----
type PdfSpec = {
sessionLabel: string;
title: string;
category: Category;
path: string;
};
const pdfSpecs: PdfSpec[] = [];
// 2009 年文件名空格以仓库实际为准：综合/案例为两个空格，论文在 .pdf 前有一空格。
const names2009: Array<[string, string, Category]> = [
["2009年下半年 系统架构设计师  综合知识.pdf", "综合知识", "真题试卷"],
["2009年下半年 系统架构设计师  案例分析.pdf", "案例分析", "真题试卷"],
["2009年下半年 系统架构设计师 论文 .pdf", "论文", "论文题目"],
["2009年下半年 系统架构设计师 答案详解.pdf", "答案详解", "答案解析"],
];
for (const [file, short, category] of names2009) {
pdfSpecs.push({
sessionLabel: "2009年下半年",
title: `2009年下半年·${short}`,
category,
path: `${DIR}/2009年下半年/${file}`,
});
}
for (const year of [2010, 2011, 2012, 2013, 2014] as const) {
const parts: Array<[string, Category]> = [
["综合知识", "真题试卷"],
["案例分析", "真题试卷"],
["论文", "论文题目"],
["答案详解", "答案解析"],
];
for (const [short, category] of parts) {
pdfSpecs.push({
sessionLabel: `${year}年下半年`,
title: `${year}年下半年·${short}`,
category,
path: `${DIR}/${year}年下半年/${year}年下半年 系统架构设计师 ${short}.pdf`,
});
}
}
pdfSpecs.push(
{
sessionLabel: "2019年下半年",
title: "2019年下半年真题及解析",
category: "答案解析",
path: `${DIR}/2019年下半年/2019年11月系统架构设计师真题及解析.pdf`,
},
{
sessionLabel: "2020年下半年",
title: "2020年下半年·综合知识及答案解析",
category: "答案解析",
path: `${DIR}/2020年/2020年系统架构师真题（综合知识及答案解析）.pdf`,
},
{
sessionLabel: "2020年下半年",
title: "2020年下半年·案例分析及答案解析",
category: "答案解析",
path: `${DIR}/2020年/2020年系统架构师真题（案例分析及答案解析）.pdf`,
},
{
sessionLabel: "2020年下半年",
title: "2020年下半年·论文+答案解析",
category: "论文题目",
path: `${DIR}/2020年/2020年系统架构师真题（论文+答案解析）.pdf`,
},
{
sessionLabel: "2021年下半年",
title: "2021年下半年·综合知识+答案解析",
category: "答案解析",
path: `${DIR}/2021年/2021年11月系统架构师真题（综合知识+答案解析）.pdf`,
},
{
sessionLabel: "2021年下半年",
title: "2021年下半年·案例分析",
category: "真题试卷",
path: `${DIR}/2021年/2021年11月系统架构师真题（案例分析）.pdf`,
},
{
sessionLabel: "2021年下半年",
title: "2021年下半年·论文",
category: "论文题目",
path: `${DIR}/2021年/2021年11月系统架构师真题（论文）.pdf`,
},
{
sessionLabel: "2022年下半年",
title: "2022年下半年·综合知识真题（PDF）",
category: "真题试卷",
path: `${DIR}/2022年/2022年系统架构设计师考试上午真题.pdf`,
},
{
sessionLabel: "2022年下半年",
title: "2022年下半年·案例分析真题（PDF）",
category: "真题试卷",
path: `${DIR}/2022年/2022年系统架构设计师考试下午真题.pdf.pdf`,
},
{
sessionLabel: "2022年下半年",
title: "2022年下半年·论文真题（PDF）",
category: "论文题目",
path: `${DIR}/2022年/2022年系统架构设计师考试论文真题.pdf`,
},
{
sessionLabel: "2023年下半年",
title: "2023年下半年真题回忆版（PDF）",
category: "答案解析",
path: `${DIR}/2023年/2023年11月系统架构设计师真题回忆版.pdf`,
},
);

// ----- Part B: web-only 回忆版 articles, archived as Markdown -----
type WebSpec = {
sessionLabel: string;
title: string;
category: Category;
fileName: string;
url: string | null;
extraNote?: string;
staticMarkdown?: string;
};
const webSpecs: WebSpec[] = [
{
sessionLabel: "2024年上半年",
title: "2024年上半年真题与答案解析（回忆版整理）",
category: "答案解析",
fileName: "2024年上半年真题与答案解析（回忆版整理）.md",
url: "https://www.onexcx.top/archives/ruankao-exam-2024h1",
},
{
sessionLabel: "2025年上半年",
title: "2025年上半年（5月）真题回忆版（三科）",
category: "答案解析",
fileName: "2025年上半年（5月）真题回忆版（三科）.md",
url: "https://www.cnblogs.com/BitX/p/19045006",
},
{
sessionLabel: "2025年下半年",
title: "2025年下半年题目回忆版（案例与论文）",
category: "真题试卷",
fileName: "2025年下半年题目回忆版（案例与论文）.md",
url: "https://www.cnblogs.com/supperlhg/p/19172701",
extraNote: "该来源仅含案例考点与论文题目、无综合知识全文",
},
{
sessionLabel: "2026年上半年",
title: "2026年上半年·综合知识回忆重构卷",
category: "答案解析",
fileName: "2026年上半年·综合知识回忆重构卷.md",
url: "https://www.yuejxt.cn/specials/2026-h1-ruankao-gaoji-recall/jiagoushi-zonghe.html",
},
{
sessionLabel: "2026年上半年",
title: "2026年上半年·案例分析回忆版",
category: "答案解析",
fileName: "2026年上半年·案例分析回忆版.md",
url: "https://www.yuejxt.cn/specials/2026-h1-ruankao-gaoji-recall/jiagoushi-anli.html",
},
{
sessionLabel: "2026年上半年",
title: "2026年上半年·论文题目（回忆）",
category: "论文题目",
fileName: "2026年上半年·论文题目（回忆）.md",
url: null,
extraNote:
"来源为考生博客考后回忆（blog.veyliss.top，2026-05-24），仅题目方向、未核实完整题干",
staticMarkdown: [
"# 2026年上半年·论文题目（回忆）",
"",
"> 来源：考生博客考后回忆（blog.veyliss.top，2026-05-24）",
"> 仅题目方向、未核实完整题干；考后回忆版，第三方整理，非官方。",
"",
"2026 年上半年系统架构设计师论文考试四道题目方向（考生考后回忆）：",
"",
"1. 六边形架构设计",
"2. 向量数据库",
"3. 论高并发系统设计",
"4. 论多模态大模型在移动智能测试框架中的应用",
"",
].join("\n"),
},
{
sessionLabel: "2026年下半年",
title: "2026年下半年·综合知识真题回忆与解析",
category: "答案解析",
fileName: "2026年下半年·综合知识真题回忆与解析.md",
url: "https://www.cnblogs.com/coodream2009/articles/23476470",
},
{
sessionLabel: "2026年下半年",
title: "2026年下半年·案例分析真题回忆与解析",
category: "答案解析",
fileName: "2026年下半年·案例分析真题回忆与解析.md",
url: "https://juejin.cn/post/7701628555788992539",
},
{
sessionLabel: "2026年下半年",
title: "2026年下半年·论文真题分析（仅题目方向）",
category: "论文题目",
fileName: "2026年下半年·论文真题分析（仅题目方向）.md",
url: "https://www.sjds.net/a/527750.html",
extraNote: "该页只有四道论文题方向与写作分析、无完整题干",
},
];

// ----- shared storage / fetch helpers -----
const sessionRows = await db.select().from(schema.paperSessions);
const sessionIdByLabel = new Map(sessionRows.map((p) => [p.label, p.id]));
const existingRows = await db.select().from(schema.paperFiles);
const existingKeys = new Set(
existingRows.map((f) => `${f.paperSessionId ?? 0}|${f.fileName}`),
);
const imported: Array<{
title: string;
sessionLabel: string;
sizeBytes: number;
}> = [];
const skipped: string[] = [];
const failed: string[] = [];

const store = async (args: {
sessionLabel: string;
title: string;
category: Category;
fileName: string;
mimeType: string;
note: string;
bytes: Uint8Array;
}): Promise<void> => {
const sessionId = sessionIdByLabel.get(args.sessionLabel);
if (sessionId == null) {
failed.push(`${args.title}：找不到场次「${args.sessionLabel}」`);
return;
}
if (existingKeys.has(`${sessionId}|${args.fileName}`)) {
skipped.push(args.title);
return;
}
const safeName = args.fileName
.replace(/[^\w.\-\u4e00-\u9fff]+/g, "_")
.slice(0, 120);
const blobKey = `paper-files/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeName}`;
await ctx.blobs.put(blobKey, args.bytes, { contentType: args.mimeType });
await db.insert(schema.paperFiles).values({
paperSessionId: sessionId,
title: args.title,
fileName: args.fileName,
blobKey,
mimeType: args.mimeType,
sizeBytes: args.bytes.byteLength,
category: args.category,
note: args.note,
});
existingKeys.add(`${sessionId}|${args.fileName}`);
imported.push({
title: args.title,
sessionLabel: args.sessionLabel,
sizeBytes: args.bytes.byteLength,
});
};

const download = async (
url: string,
ms: number,
): Promise<{ bytes?: Uint8Array; text?: string; error?: string }> => {
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), ms);
try {
const res = await fetch(url, {
headers: { "User-Agent": "Mozilla/5.0 (Muse study space import)" },
signal: ctrl.signal,
});
if (!res.ok) return { error: `HTTP ${res.status}` };
const buf = new Uint8Array(await res.arrayBuffer());
return { bytes: buf, text: new TextDecoder().decode(buf) };
} catch (e) {
return { error: e instanceof Error ? e.message : "网络错误" };
} finally {
clearTimeout(timer);
}
};

// Locate the article body: cnblogs post div, sjds ky-prose div, or <article>.
const extractArticleHtml = (html: string): string => {
const balance = (start: number, tag: string): string => {
const re = new RegExp(`<(/?)${tag}(?=[\\s>])[^>]*>`, "g");
re.lastIndex = start;
let depth = 0;
let m: RegExpExecArray | null;
while ((m = re.exec(html)) !== null) {
if (m[1] === "/") {
depth -= 1;
if (depth === 0) return html.slice(start, re.lastIndex);
} else {
depth += 1;
}
}
return html.slice(start);
};
const cnIdx = html.indexOf('id="cnblogs_post_body"');
if (cnIdx >= 0) {
const st = html.lastIndexOf("<div", cnIdx);
if (st >= 0) return balance(st, "div");
}
const kyIdx = html.indexOf("ky-prose");
if (kyIdx >= 0) {
const st = html.lastIndexOf("<div", kyIdx);
if (st >= 0) return balance(st, "div");
}
const artIdx = html.indexOf("<article");
if (artIdx >= 0) return balance(artIdx, "article");
return html;
};

const htmlToText = (frag: string): string => {
let s = frag
.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
.replace(/<h([1-6])[^>]*>/gi, "\n\n## ")
.replace(/<li[^>]*>/gi, "\n- ")
.replace(/<br\s*\/?>/gi, "\n")
.replace(/<\/(td|th)>/gi, " | ")
.replace(/<\/(p|div|tr|blockquote|pre|section)>/gi, "\n\n")
.replace(/<[^>]+>/g, "");
s = s
.replace(/&nbsp;/g, " ")
.replace(/&amp;/g, "&")
.replace(/&lt;/g, "<")
.replace(/&gt;/g, ">")
.replace(/&quot;/g, '"')
.replace(/&#39;/g, "'")
.replace(/&#(\d+);/g, (_m, n: string) =>
String.fromCharCode(Number(n)),
)
.replace(/&#x([0-9a-fA-F]+);/g, (_m, n: string) =>
String.fromCharCode(parseInt(n, 16)),
);
return s
.split("\n")
.map((l) => l.replace(/[ \t]+/g, " ").trim())
.join("\n")
.replace(/\n{3,}/g, "\n\n")
.trim();
};

// ----- run Part A -----
for (const spec of pdfSpecs) {
const fileName = spec.path.split("/").pop() ?? spec.title;
const sessionId = sessionIdByLabel.get(spec.sessionLabel);
if (sessionId != null && existingKeys.has(`${sessionId}|${fileName}`)) {
skipped.push(spec.title);
continue;
}
const got = await download(RAW + enc(spec.path), 180000);
if (!got.bytes) {
failed.push(`${spec.title}：下载失败 ${got.error ?? ""}`.trim());
continue;
}
const buf = got.bytes;
if (buf.byteLength === 0) {
failed.push(`${spec.title}：下载内容为空`);
continue;
}
if (buf.byteLength > 20 * 1024 * 1024) {
failed.push(`${spec.title}：文件超过 20 MB 上限`);
continue;
}
const isPdf =
buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
if (!isPdf) {
failed.push(`${spec.title}：内容不是 PDF，已跳过`);
continue;
}
await store({
sessionLabel: spec.sessionLabel,
title: spec.title,
category: spec.category,
fileName,
mimeType: "application/pdf",
note: NOTE_A,
bytes: buf,
});
}

// ----- run Part B -----
const today = new Date().toLocaleDateString("en-CA", {
timeZone: "Asia/Shanghai",
});
for (const spec of webSpecs) {
const noteBase = spec.url
? `来源：${spec.url}（考后回忆版，第三方整理，非官方；题干与答案可能有出入）`
: (spec.extraNote ?? "");
const note = spec.url && spec.extraNote
? `${noteBase}；${spec.extraNote}`
: noteBase;
if (spec.staticMarkdown) {
await store({
sessionLabel: spec.sessionLabel,
title: spec.title,
category: spec.category,
fileName: spec.fileName,
mimeType: "text/markdown",
note,
bytes: new TextEncoder().encode(spec.staticMarkdown),
});
continue;
}
if (!spec.url) continue;
const sessionId = sessionIdByLabel.get(spec.sessionLabel);
if (
sessionId != null &&
existingKeys.has(`${sessionId}|${spec.fileName}`)
) {
skipped.push(spec.title);
continue;
}
const got = await download(spec.url, 60000);
if (got.text == null) {
failed.push(`${spec.title}：页面抓取失败 ${got.error ?? ""}`.trim());
continue;
}
const body = htmlToText(extractArticleHtml(got.text));
if (body.length < 300) {
failed.push(`${spec.title}：页面正文提取过短（${body.length} 字），已跳过`);
continue;
}
const md = [
`# ${spec.title}`,
"",
`> 来源：${spec.url}`,
"> 考后回忆版，第三方整理，非官方；题干与答案可能有出入。",
`> 抓取日期：${today}`,
"",
body,
"",
].join("\n");
await store({
sessionLabel: spec.sessionLabel,
title: spec.title,
category: spec.category,
fileName: spec.fileName,
mimeType: "text/markdown",
note,
bytes: new TextEncoder().encode(md),
});
}

if (imported.length > 0) ctx.invalidateQueries();
const allRows = await db.select({ id: schema.paperFiles.id }).from(schema.paperFiles);
return { imported, skipped, failed, totalFiles: allRows.length };
},
}),

getPaperFileUrl: defineAction({
description: "Returns a fresh fetchable URL for one library file (for preview/download).",
request: z.object({ id: z.number().int().positive() }),
response: z.object({ url: z.string().nullable(), mimeType: z.string(), fileName: z.string() }),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.paperFiles)
.where(eq(schema.paperFiles.id, args.id))
.limit(1);
const row = rows[0];
if (!row) return { url: null, mimeType: "", fileName: "" };
let url: string | null = null;
try {
url = await ctx.blobs.getUrl(row.blobKey);
} catch {
url = null;
}
return { url, mimeType: row.mimeType, fileName: row.fileName };
},
}),

getCourseFileUrl: defineAction({
description: "Returns a fresh fetchable URL for one course handout file (for preview/download).",
request: z.object({ id: z.number().int().positive() }),
response: z.object({ url: z.string().nullable(), mimeType: z.string(), fileName: z.string() }),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.courseFiles)
.where(eq(schema.courseFiles.id, args.id))
.limit(1);
const row = rows[0];
if (!row) return { url: null, mimeType: "", fileName: "" };
let url: string | null = null;
try {
url = await ctx.blobs.getUrl(row.blobKey);
} catch {
url = null;
}
return { url, mimeType: row.mimeType, fileName: row.fileName };
},
}),

addResource: defineAction({
description: "Adds a user resource (course, material or link) to the list.",
request: z.object({
title: z.string().trim().min(1).max(120),
category: z.enum(["官方", "教材", "课程", "真题库", "题库", "经验"]),
url: z
.string()
.trim()
.max(1000)
.refine((v) => v === "" || /^https?:\/\//.test(v), {
message: "链接需以 http:// 或 https:// 开头",
})
.default(""),
note: z.string().max(300).default(""),
}),
response: z.object({ id: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const result = await db
.insert(schema.resources)
.values({
title: args.title,
category: args.category,
url: args.url === ""? null: args.url,
note: args.note,
sort: 1000,
})
.returning({ id: schema.resources.id});
const inserted = result[0];
if (!inserted) throw new Error("addResource: insert returned no rows");
ctx.invalidateQueries();
return { id: inserted.id};
},
}),

deleteResource: defineAction({
description: "Deletes one resource by id.",
request: z.object({ id: z.number().int().positive()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
await db
.delete(schema.resources)
.where(eq(schema.resources.id, args.id));
ctx.invalidateQueries();
return { ok: true};
},
}),

addMaterial: defineAction({
description:
"Adds an essay-prep material: a real project brief (for essay topics) or an essay practice record.",
request: z.object({
kind: z.enum(["project", "essay"]),
title: z.string().trim().min(1).max(120),
background: z.string().max(2000).default(""),
techStack: z.string().max(500).default(""),
points: z.string().max(2000).default(""),
score: z.number().int().min(0).max(75).nullable().default(null),
}),
response: z.object({ id: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const result = await db
.insert(schema.materials)
.values({
userId: currentUserId(ctx),
kind: args.kind,
title: args.title,
background: args.background,
techStack: args.techStack,
points: args.points,
score: args.score,
})
.returning({ id: schema.materials.id});
const inserted = result[0];
if (!inserted) throw new Error("addMaterial: insert returned no rows");
ctx.invalidateQueries();
return { id: inserted.id};
},
}),

updateMaterial: defineAction({
description: "Updates one essay-prep material by id.",
request: z.object({
id: z.number().int().positive(),
title: z.string().trim().min(1).max(120),
background: z.string().max(2000),
techStack: z.string().max(500),
points: z.string().max(2000),
score: z.number().int().min(0).max(75).nullable(),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
await db
.update(schema.materials)
.set({
title: args.title,
background: args.background,
techStack: args.techStack,
points: args.points,
score: args.score,
updatedAt: new Date(),
})
.where(
and(
eq(schema.materials.id, args.id),
eq(schema.materials.userId, currentUserId(ctx)),
),
);
ctx.invalidateQueries();
return { ok: true};
},
}),

deleteMaterial: defineAction({
description: "Deletes one essay-prep material by id.",
request: z.object({ id: z.number().int().positive()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = ctx.db<typeof schema>();
await db
.delete(schema.materials)
.where(
and(
eq(schema.materials.id, args.id),
eq(schema.materials.userId, currentUserId(ctx)),
),
);
ctx.invalidateQueries();
return { ok: true};
},
}),

refreshAnnouncements: defineAction({
description:
"Checks official Ruankao sources for the 2027 first-half exam plan and the Zhejiang registration notice, and stores the distilled status.",
request: z.object({}),
response: announcementShape,
async handler(ctx): Promise<z.infer<typeof announcementShape>> {
type SearchItem = {
title?: string | null;
url?: string | null;
snippet?: string | null;
source?: string | null;
};
const runSearch = async (query: string): Promise<SearchItem[]> => {
const raw: unknown = await ctx.tool.web_search(query);
const content = (raw as { content?: unknown})?.content?? raw;
const results = (content as { results?: unknown})?.results;
return Array.isArray(results)? (results as SearchItem[]): [];
};

const [planResults, zjResults] = await Promise.all([
runSearch(
"2027年 计算机技术与软件专业技术资格 考试工作安排 中国计算机技术职业资格网",
),
runSearch("2027年 浙江省 软考 上半年 报名通知 系统架构设计师"),
]);

const fmt = (items: SearchItem[]) =>
items
.slice(0, 6)
.map(
(r, i) =>
`${i + 1}. ${r.title?? ""}（${r.source?? ""}）${r.url? ` ${r.url}`: ""}\n${(r.snippet?? "").slice(0, 400)}`,
)
.join("\n\n");

const distilledSchema = z.object({
examPlanPublished: z.boolean(),
examPlanDetail: z.string(),
zhejiangPublished: z.boolean(),
zhejiangDetail: z.string(),
summary: z.string(),
});

const distilled = await ctx.inference.complete(
[
"你在核查中国软考（计算机技术与软件专业技术资格考试）2027 年上半年官方安排的发布状态，目标考试为高级资格「系统架构设计师」，报考地为浙江。",
"只依据下面的搜索结果判断，不要臆测未出现的信息：",
"- examPlanPublished：中国计算机技术职业资格网（ruankao.org.cn）是否已经发布「2027 年度考试工作安排」或明确给出 2027 年上半年考试日期。只有官方文件或明确转述官方文件才算已公布；培训机构按往年规律外推的「预计日期」不算公布。",
"- examPlanDetail：一两句话说明依据（若已公布，写明考试日期与来源；若未公布，说明目前最新仍是 2026 年度安排）。",
"- zhejiangPublished：浙江省 2027 年上半年软考报名通知是否已发布、报名是否已开放。同样只认官方通知。",
"- zhejiangDetail：一两句话说明依据（若已公布，写明报名起止时间）。",
"- summary：一句话给考生的行动建议（继续复习 / 立即报名等）。",
"",
"",
fmt(planResults) || "（无结果）",
"",
"",
fmt(zjResults) || "（无结果）",
].join("\n"),
{ schema: distilledSchema},
);

const urlSet = new Set<string>(["https://www.ruankao.org.cn"]);
for (const r of [...planResults,...zjResults]) {
if (r.url && /^https?:\/\//.test(r.url)) urlSet.add(r.url);
if (urlSet.size >= 5) break;
}

const db = ctx.db<typeof schema>();
const values = {
id: 1,
examPlanStatus: distilled.examPlanPublished? "已公布": "未公布",
examPlanDetail: distilled.examPlanDetail,
zhejiangStatus: distilled.zhejiangPublished? "已公布": "未公布",
zhejiangDetail: distilled.zhejiangDetail,
summary: distilled.summary,
sourceUrls: JSON.stringify([...urlSet]),
checkedAt: new Date(),
};
await db
.insert(schema.announcements)
.values(values)
.onConflictDoUpdate({
target: schema.announcements.id,
set: {
examPlanStatus: values.examPlanStatus,
examPlanDetail: values.examPlanDetail,
zhejiangStatus: values.zhejiangStatus,
zhejiangDetail: values.zhejiangDetail,
summary: values.summary,
sourceUrls: values.sourceUrls,
checkedAt: values.checkedAt,
},
});
ctx.invalidateQueries();
const rows = await db
.select()
.from(schema.announcements)
.where(eq(schema.announcements.id, 1))
.limit(1);
const row = rows[0];
if (!row) throw new Error("refreshAnnouncements: row missing after upsert");
return toAnnouncement(row);
},
}),

exportSourceBackup: defineAction({
description:
"Packs this space's current source tree (client/src, server/src, drizzle migrations, space.json, package.json, tsconfigs and other source/config files; build output, node_modules and all blob file data excluded) into a zip with a generated manifest, stores it as a blob, and returns a fresh download URL plus the zip's full base64 content (zipBase64) so callers outside the page can retrieve the archive.",
request: z.object({}),
response: z.object({
url: z.string().nullable(),
zipBase64: z.string().nullable(),
fileName: z.string(),
fileCount: z.number(),
sizeBytes: z.number(),
packedAt: z.string(),
error: z.string().nullable(),
}),
privileged: [privileged.exportSourceArchive],
async handler(ctx): Promise<{
url: string | null;
zipBase64: string | null;
fileName: string;
fileCount: number;
sizeBytes: number;
packedAt: string;
error: string | null;
}> {
const result = await ctx.executePrivileged(
privileged.exportSourceArchive,
{},
);
if (!result.ok || !result.dataBase64) {
return {
url: null,
zipBase64: null,
fileName: "",
fileCount: 0,
sizeBytes: 0,
packedAt: result.packedAt,
error: result.error ?? "打包失败，请稍后再试",
};
}
const bytes = new Uint8Array(Buffer.from(result.dataBase64, "base64"));
const isZip =
bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
if (!isZip || bytes.byteLength !== result.zipBytes) {
return {
url: null,
zipBase64: null,
fileName: "",
fileCount: 0,
sizeBytes: 0,
packedAt: result.packedAt,
error: "打包数据校验失败，请稍后再试",
};
}
const stamp = result.packedAt.replace(/[:.]/g, "-").replace("Z", "");
const fileName = `ruankao-space-source-${stamp}.zip`;
const blobKey = `source-backups/${fileName}`;
await ctx.blobs.put(blobKey, bytes, { contentType: "application/zip" });
let url: string | null = null;
try {
url = await ctx.blobs.getUrl(blobKey);
} catch {
url = null;
}
if (!url) {
return {
url: null,
zipBase64: result.dataBase64,
fileName,
fileCount: result.fileCount,
sizeBytes: bytes.byteLength,
packedAt: result.packedAt,
error: "备份已生成，但下载链接获取失败，请稍后再试",
};
}
return {
url,
zipBase64: result.dataBase64,
fileName,
fileCount: result.fileCount,
sizeBytes: bytes.byteLength,
packedAt: result.packedAt,
error: null,
};
},
}),

adminGenerateCodes: defineAction({
description:
"Admin: generates a batch of registration codes. Only SHA-256 hashes are stored; the plaintext codes are returned exactly once, in this response.",
request: z.object({
batch: z.string().trim().max(60).default(""),
count: z.number().int().min(1).max(500),
maxUses: z.number().int().min(1).max(1000).default(1),
expiresAt: z.string().nullable().default(null), // ISO datetime; null = no redemption deadline
note: z.string().max(200).default(""),
priceCents: z.number().int().min(0).nullable().default(null),
channel: z.string().trim().max(60).nullable().default(null),
}),
response: z.object({
codes: z.array(
z.object({ id: z.number(), code: z.string(), prefix: z.string() }),
),
}),
async handler(ctx, args) {
requireAdmin(ctx);
const db = ctx.db<typeof schema>();
const expiresAt = args.expiresAt ? new Date(args.expiresAt) : null;
if (expiresAt && Number.isNaN(expiresAt.getTime())) {
throw new Error("expiresAt 不是合法时间");
}
const out: Array<{ id: number; code: string; prefix: string }> = [];
for (let i = 0; i < args.count; i++) {
const plain = generateRegistrationCode();
const normalized = normalizeRegistrationCode(plain);
const inserted = await db
.insert(schema.registrationCodes)
.values({
codeHash: await hashRegistrationCode(normalized),
prefix: codePrefix(normalized),
batch: args.batch,
maxUses: args.maxUses,
expiresAt,
note: args.note,
createdBy: ctx.user?.id ?? "",
priceCents: args.priceCents,
channel: args.channel,
})
.returning({ id: schema.registrationCodes.id });
const row = inserted[0];
if (!row) throw new Error("adminGenerateCodes: insert returned no rows");
out.push({ id: row.id, code: plain, prefix: codePrefix(normalized) });
}
return { codes: out };
},
}),

adminListCodes: defineAction({
description:
"Admin: lists registration codes (hashes never leave the server; the plaintext prefix is shown for identification).",
request: z.object({ limit: z.number().int().min(1).max(1000).default(200) }),
response: z.object({
codes: z.array(
z.object({
id: z.number(),
prefix: z.string(),
batch: z.string(),
maxUses: z.number(),
usedCount: z.number(),
status: z.enum(["active", "exhausted", "revoked", "expired"]),
expiresAt: z.string().nullable(),
note: z.string(),
createdBy: z.string(),
createdAt: z.string(),
priceCents: z.number().nullable(),
channel: z.string().nullable(),
orderRef: z.string().nullable(),
soldAt: z.string().nullable(),
}),
),
}),
async handler(ctx, args) {
requireAdmin(ctx);
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.registrationCodes)
.orderBy(desc(schema.registrationCodes.id))
.limit(args.limit);
return {
codes: rows.map((r) => ({
id: r.id,
prefix: r.prefix,
batch: r.batch,
maxUses: r.maxUses,
usedCount: r.usedCount,
status: r.status,
expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
note: r.note,
createdBy: r.createdBy,
createdAt: r.createdAt.toISOString(),
priceCents: r.priceCents,
channel: r.channel,
orderRef: r.orderRef,
soldAt: r.soldAt ? r.soldAt.toISOString() : null,
})),
};
},
}),

adminRevokeCode: defineAction({
description: "Admin: revokes one still-active registration code.",
request: z.object({ id: z.number().int().positive() }),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
requireAdmin(ctx);
const db = ctx.db<typeof schema>();
await db
.update(schema.registrationCodes)
.set({ status: "revoked" })
.where(
and(
eq(schema.registrationCodes.id, args.id),
eq(schema.registrationCodes.status, "active"),
),
);
ctx.invalidateQueries();
return { ok: true };
},
}),

adminListRedemptions: defineAction({
description:
"Admin: lists registration-code redemptions (who used which code, when, from which IP).",
request: z.object({ limit: z.number().int().min(1).max(1000).default(200) }),
response: z.object({
redemptions: z.array(
z.object({
id: z.number(),
codeId: z.number(),
prefix: z.string(),
userId: z.string().nullable(),
email: z.string(),
ip: z.string().nullable(),
redeemedAt: z.string(),
}),
),
}),
async handler(ctx, args) {
requireAdmin(ctx);
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.codeRedemptions)
.orderBy(desc(schema.codeRedemptions.id))
.limit(args.limit);
const codeRows = await db.select().from(schema.registrationCodes);
const prefixById = new Map(codeRows.map((c) => [c.id, c.prefix]));
return {
redemptions: rows.map((r) => ({
id: r.id,
codeId: r.codeId,
prefix: prefixById.get(r.codeId) ?? "",
userId: r.userId,
email: r.email,
ip: r.ip,
redeemedAt: r.redeemedAt.toISOString(),
})),
};
},
}),

adminMailUsage: defineAction({
description:
"Admin: Resend free-tier mail usage (today / this month against 100/day and 3000/month) plus the recent mail_log rows. capturedUrl is included so outbox-mode links stay reachable from the admin console.",
request: z.object({}),
response: z.object({
dayUsed: z.number(),
dayLimit: z.number(),
monthUsed: z.number(),
monthLimit: z.number(),
dayExhausted: z.boolean(),
monthExhausted: z.boolean(),
recent: z.array(
z.object({
id: z.number(),
kind: z.enum(["verify", "reset"]),
recipient: z.string(),
subject: z.string(),
status: z.enum(["sent", "queued", "failed", "outbox"]),
error: z.string().nullable(),
capturedUrl: z.string().nullable(),
createdAt: z.string(),
sentAt: z.string().nullable(),
}),
),
}),
async handler(ctx) {
requireAdmin(ctx);
const db = ctx.db<typeof schema>();
const usage = await getMailUsage(db);
const rows = await db
.select()
.from(schema.mailLog)
.orderBy(desc(schema.mailLog.id))
.limit(50);
return {
...usage,
recent: rows.map((r) => ({
id: r.id,
kind: r.kind,
recipient: r.recipient,
subject: r.subject,
status: r.status,
error: r.error,
capturedUrl: r.capturedUrl,
createdAt: r.createdAt.toISOString(),
sentAt: r.sentAt ? r.sentAt.toISOString() : null,
})),
};
},
}),
} satisfies ActionsModule;
