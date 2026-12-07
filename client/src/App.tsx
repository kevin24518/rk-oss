// 软考高级 · 系统架构设计师备考空间
// One page: countdown + today's tasks, announcement status, the 24-week
// plan, study logs, past-exam tracker, courses/materials, essay materials.

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 } from "@hatch/space-sdk/client";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import { actionFields } from "@hatch/space-sdk/fields";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { useSession } from "./authClient";

const FIELDS = actionFields<typeof Actions>();

// Role gate for admin-only controls (content uploads and deletes, the
// missing-file import, the announcement refresh, the source backup). The
// server enforces the same rules on the actions themselves; this only
// keeps the controls out of non-admin users' sight, mirroring the check
// in AdminPage.
function useIsAdmin(): boolean {
  const { data } = useSession();
  return data?.user?.role === "admin";
}

type State = ApiResponse<typeof api, "getState">;
type Task = State["tasks"][number];
type CourseLesson = State["courseLessons"][number];
type CourseFile = State["courseFiles"][number];
type Paper = State["papers"][number];
type PaperFile = State["paperFiles"][number];
type Material = State["materials"][number];

const PAPER_FILE_CATEGORIES = [
  "真题试卷",
  "答案解析",
  "论文题目",
  "讲义笔记",
  "其他资料",
] as const;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fileKindLabel(f: Pick<PaperFile, "mimeType" | "fileName">): string {
  const name = f.fileName.toLowerCase();
  if (f.mimeType === "application/pdf" || name.endsWith(".pdf")) return "PDF";
  if (f.mimeType.startsWith("image/")) return "图片";
  if (name.endsWith(".doc") || name.endsWith(".docx")) return "Word";
  if (name.endsWith(".zip") || name.endsWith(".rar") || name.endsWith(".7z"))
    return "压缩包";
  if (f.mimeType.startsWith("text/") || name.endsWith(".md") || name.endsWith(".txt"))
    return "文本";
  return "文件";
}

function isPdfFile(f: Pick<PaperFile, "mimeType" | "fileName">): boolean {
  return f.mimeType === "application/pdf" || f.fileName.toLowerCase().endsWith(".pdf");
}
function isImageFile(f: Pick<PaperFile, "mimeType">): boolean {
  return f.mimeType.startsWith("image/");
}
function isTextFile(f: Pick<PaperFile, "mimeType" | "fileName">): boolean {
  const n = f.fileName.toLowerCase();
  return f.mimeType.startsWith("text/") || n.endsWith(".md") || n.endsWith(".txt");
}

// ---------------------------------------------------------------------------
// Fresh file URLs + PDF preview
//
// getState no longer carries per-file blob URLs: a URL issued when the page
// first opened can go stale while the page sits open, and signing hundreds
// of URLs slowed every load. Preview/download now fetch a fresh URL at
// click time via getPaperFileUrl / getCourseFileUrl, with a timeout and a
// retry path instead of an endless spinner.

type FileUrlState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "error"; message: string };

function useFreshFileUrl(kind: "paper" | "course", id: number) {
  const [state, setState] = useState<FileUrlState>({ status: "loading" });
  const [token, setToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    const timer = window.setTimeout(() => {
      if (!cancelled)
        setState({ status: "error", message: "获取文件链接超时，请重试" });
    }, 20000);
    const req =
      kind === "paper"
        ? api.getPaperFileUrl({ id })
        : api.getCourseFileUrl({ id });
    req
      .then((r) => {
        if (cancelled) return;
        window.clearTimeout(timer);
        if (r.url) setState({ status: "ready", url: r.url });
        else
          setState({
            status: "error",
            message: "文件链接暂时不可用，请稍后重试",
          });
      })
      .catch(() => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setState({ status: "error", message: "获取文件链接失败，请重试" });
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [kind, id, token]);
  return { state, token, reload: () => setToken((t) => t + 1) };
}

// ---------------------------------------------------------------------------
// Course file upload (documents and lecture videos)
//
// Files up to 20 MB go in one request; larger files are sliced into the
// part size the server hands back (8 MiB) and uploaded part by part, so a
// ~150 MB lecture video never travels as a single request. The server
// refuses uploads that would push total stored files past the storage cap
// (9 GB, guarding the R2 free tier) — that error surfaces on the row.

const SINGLE_SHOT_MAX = 20 * 1024 * 1024;

function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("读取文件失败，请重试"));
    reader.readAsDataURL(blob);
  });
}

async function uploadCourseFileForLesson(
  lessonId: number,
  file: File,
  onProgress: (pct: number) => void,
): Promise<void> {
  const title = file.name.replace(/\.[^.]+$/, "") || file.name;
  const mimeType = file.type || "application/octet-stream";
  if (file.size <= SINGLE_SHOT_MAX) {
    const dataBase64 = await readAsBase64(file);
    await api.uploadCourseFile({
      courseLessonId: lessonId,
      title,
      fileName: file.name,
      mimeType,
      note: "",
      dataBase64,
    });
    onProgress(100);
    return;
  }
  const begin = await api.beginCourseFileUpload({
    courseLessonId: lessonId,
    fileName: file.name,
    mimeType,
    sizeBytes: file.size,
  });
  const parts: { partNumber: number; etag: string }[] = [];
  try {
    const count = Math.ceil(file.size / begin.partBytes);
    for (let i = 0; i < count; i++) {
      const slice = file.slice(
        i * begin.partBytes,
        Math.min(file.size, (i + 1) * begin.partBytes),
      );
      const dataBase64 = await readAsBase64(slice);
      const part = await api.uploadCourseFilePart({
        blobKey: begin.blobKey,
        uploadId: begin.uploadId,
        partNumber: i + 1,
        dataBase64,
      });
      parts.push({ partNumber: part.partNumber, etag: part.etag });
      onProgress(Math.round(((i + 1) / count) * 100));
    }
    await api.finishCourseFileUpload({
      courseLessonId: lessonId,
      blobKey: begin.blobKey,
      uploadId: begin.uploadId,
      parts,
      title,
      fileName: file.name,
      mimeType,
      sizeBytes: file.size,
      note: "",
    });
  } catch (e) {
    await api
      .abortCourseFileUpload({ blobKey: begin.blobKey, uploadId: begin.uploadId })
      .catch(() => {});
    throw e;
  }
}

function triggerDownload(url: string, fileName: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const PDF_LOAD_TIMEOUT_MS = 30000;
const PDF_LARGE_BYTES = 5 * 1024 * 1024;

// PdfViewer downloads the whole file and parses it before the first page
// appears, and it has no timeout of its own — on a slow link or a big file
// that reads as "stuck on 正在加载". This wrapper adds: a size gate for
// large PDFs (ask first, with new-window/download offered up front), a
// watchdog that notices whether the first page actually rendered, and a
// timeout/failure panel with reload (fresh URL + remount), new-window and
// download exits.
function PdfPreview({
  url,
  title,
  fileName,
  sizeBytes,
  reloadToken,
  onReload,
}: {
  url: string;
  title: string;
  fileName: string;
  sizeBytes: number;
  reloadToken: number;
  onReload: () => void;
}) {
  const [confirmedLarge, setConfirmedLarge] = useState(false);
  const [phase, setPhase] = useState<"loading" | "ready" | "timeout" | "failed">(
    "loading",
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const isLarge = sizeBytes > PDF_LARGE_BYTES;
  const showViewer = !isLarge || confirmedLarge;

  useEffect(() => {
    if (!showViewer) return;
    setPhase("loading");
    let alive = true;
    const started = Date.now();
    const timer = window.setInterval(() => {
      const root = containerRef.current;
      if (!root) return;
      if (root.querySelector('[role="alert"]')) {
        if (alive) setPhase("failed");
        window.clearInterval(timer);
        return;
      }
      const canvas = root.querySelector("canvas");
      if (canvas && !canvas.hasAttribute("hidden")) {
        if (alive) setPhase("ready");
        window.clearInterval(timer);
        return;
      }
      if (Date.now() - started > PDF_LOAD_TIMEOUT_MS) {
        if (alive) setPhase("timeout");
        window.clearInterval(timer);
      }
    }, 400);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [showViewer, url, reloadToken]);

  if (isLarge && !confirmedLarge) {
    return (
      <div className="py-10 text-center">
        <p className="mx-auto max-w-md text-sm leading-relaxed text-[var(--dim)]">
          这份 PDF 较大（{formatBytes(sizeBytes)}）。页内预览需要把整份文件下载并解析完才会显示第一页，可能要等一会儿；新窗口打开或下载到本地通常更快。
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => setConfirmedLarge(true)}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white"
          >
            仍在页内预览
          </button>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
          >
            新窗口打开
          </a>
          <a
            href={url}
            download={fileName}
            className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
          >
            下载文件
          </a>
        </div>
      </div>
    );
  }

  return (
    <div>
      {phase === "loading" && (
        <p className="pb-2 text-center text-xs text-[var(--dim)]">
          正在下载并解析 PDF（{formatBytes(sizeBytes)}），整份下载完才会显示第一页，请稍候…
        </p>
      )}
      {(phase === "timeout" || phase === "failed") && (
        <div className="mb-3 rounded-lg border border-[var(--amber)] bg-[var(--surface)] px-3 py-2.5 text-center">
          <p className="text-sm text-[var(--amber)]">
            {phase === "timeout"
              ? `加载超过 ${PDF_LOAD_TIMEOUT_MS / 1000} 秒仍未显示，可能是文件较大或网络较慢。`
              : "PDF 加载失败。"}
          </p>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={onReload}
              className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm text-white"
            >
              重新加载预览
            </button>
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
            >
              新窗口打开
            </a>
            <a
              href={url}
              download={fileName}
              className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
            >
              下载文件
            </a>
          </div>
        </div>
      )}
      <div ref={containerRef}>
        <PdfViewer
          key={`${reloadToken}|${url}`}
          src={url}
          ariaLabel={title}
          labels={{
            loading: "正在加载 PDF…",
            loadError: "PDF 加载失败，可下载后查看",
            pageError: "这一页渲染失败",
            navigationAriaLabel: "PDF 翻页",
            pageAriaLabel: (n) => `第 ${n} 页`,
            pageIndicator: (n, total) => `第 ${n} / ${total} 页`,
          }}
        />
      </div>
    </div>
  );
}

// Modal body + footer states for a file whose URL is fetched fresh on open.
function FileUrlGate({
  state,
  onReload,
}: {
  state: FileUrlState;
  onReload: () => void;
}) {
  if (state.status === "loading") {
    return (
      <p className="py-10 text-center text-sm text-[var(--dim)]">
        正在获取文件链接…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <div className="py-10 text-center">
        <p className="text-sm text-[var(--seal)]">{state.message}</p>
        <button
          type="button"
          onClick={onReload}
          className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white"
        >
          重试
        </button>
      </div>
    );
  }
  return null;
}

// List-row download: fetch a fresh blob URL at click time, then trigger
// the download. Failure is reported on the button itself.
function PaperDownloadButton({ file }: { file: PaperFile }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      aria-label={`下载 ${file.title}`}
      onClick={async () => {
        setBusy(true);
        setFailed(false);
        try {
          const r = await api.getPaperFileUrl({ id: file.id });
          if (!r.url) throw new Error("no url");
          triggerDownload(r.url, file.fileName);
        } catch {
          setFailed(true);
        }
        setBusy(false);
      }}
      className="shrink-0 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs text-white disabled:opacity-50"
    >
      {busy ? "获取中…" : failed ? "重试下载" : "下载"}
    </button>
  );
}

// Footer source backup: generates a fresh zip of the space's source tree
// on the server at click time, then downloads it. The result line reports
// what was packed (file count + size) or the failure, on the button itself.
function SourceBackupButton() {
  const isAdmin = useIsAdmin();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  if (!isAdmin) return null;
  return (
    <>
      <button
        type="button"
        disabled={busy}
        aria-label="生成并下载源码备份 zip"
        onClick={async () => {
          setBusy(true);
          setFailed(false);
          setNote("");
          try {
            const r = await api.exportSourceBackup({});
            if (!r.url) throw new Error(r.error ?? "生成失败");
            triggerDownload(r.url, r.fileName);
            setNote(
              `已生成：${r.fileCount} 个文件，${(r.sizeBytes / 1024).toFixed(1)} KB，下载已开始`,
            );
          } catch (e) {
            setFailed(true);
            setNote(e instanceof Error ? e.message : "生成失败，请稍后再试");
          }
          setBusy(false);
        }}
        className="rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--dim)] disabled:opacity-50"
      >
        {busy ? "正在打包…" : failed ? "重试生成" : "生成源码备份 zip"}
      </button>
      {note && (
        <span
          className={`text-xs ${failed ? "text-[var(--seal)]" : "text-[var(--dim)]"}`}
        >
          {note}
        </span>
      )}
    </>
  );
}

function FileUrlFooter({
  state,
  fileName,
  onReload,
}: {
  state: FileUrlState;
  fileName: string;
  onReload: () => void;
}) {
  if (state.status === "ready") {
    return (
      <>
        <a
          href={state.url}
          download={fileName}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white"
        >
          下载文件
        </a>
        <a
          href={state.url}
          target="_blank"
          rel="noreferrer"
          className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
        >
          新窗口打开
        </a>
      </>
    );
  }
  if (state.status === "loading") {
    return <span className="py-2 text-sm text-[var(--dim)]">正在获取文件链接…</span>;
  }
  return (
    <button
      type="button"
      onClick={onReload}
      className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white"
    >
      重新获取链接
    </button>
  );
}

const SUBJECTS = ["综合知识", "案例分析", "论文", "模考复盘", "综合"] as const;
const RESOURCE_CATEGORIES = ["官方", "教材", "课程", "真题库", "题库", "经验"] as const;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const PHASES = [
  { n: 1, name: "基础期", range: "12 月 – 1 月", desc: "过教程主线，综合知识按章节刷真题" },
  { n: 2, name: "案例期", range: "2 月 – 3 月", desc: "案例分析专题 + 历年真题，限时做、逐题复盘" },
  { n: 3, name: "论文期", range: "3 月底 – 4 月", desc: "先备真实项目素材，再套框架限时写高频题" },
  { n: 4, name: "冲刺期", range: "5 月", desc: "三科同场全真模考至少 2 次，错题清仓" },
] as const;


// 录播课在学习计划中的阶段划分（与 24 周计划的阶段衔接）。
const COURSE_STAGES = [
  { name: "基础期", range: "12 月 – 1 月", desc: "对齐计划第 1–8 周的综合知识精讲任务" },
  { name: "架构核心", range: "1 月下旬 – 2 月", desc: "系统架构设计与架构评估" },
  { name: "案例期", range: "2 月 – 3 月", desc: "案例分析专题训练" },
  { name: "论文期", range: "3 月 – 4 月", desc: "论文写作专题训练" },
  { name: "冲刺期", range: "4 月 – 5 月", desc: "真题精讲与考前冲刺" },
] as const;

function fmtClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function todayStr(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function utcMs(ymd: string): number {
  const [y = 1970, m = 1, d = 1] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function daysBetween(a: string, b: string): number {
  return Math.round((utcMs(b) - utcMs(a)) / 86400000);
}

function fmtDay(ymd: string): string {
  const [, m = "1", d = "1"] = ymd.split("-");
  const wd = WEEKDAYS[new Date(utcMs(ymd)).getUTCDay()] ?? "";
  return `${Number(m)}月${Number(d)}日 ${wd}`;
}

function fmtDateTime(iso: string): string {
  const dt = new Date(iso);
  return dt.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function minutesLabel(min: number): string {
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const r = min % 60;
  return r === 0 ? `${h} 小时` : `${h} 小时 ${r} 分`;
}

// ---------------------------------------------------------------------------

type QuickLink = {
  label: string;
  href?: string;
  onClick?: () => void;
};

function TaskRow({
  task,
  onToggle,
  quickLink,
}: {
  task: Task;
  onToggle: (task: Task) => void;
  quickLink?: QuickLink;
}) {
  return (
    <li className="flex items-start gap-3 py-2.5">
      <button
        type="button"
        role="checkbox"
        aria-checked={task.done}
        aria-label={`${task.done ? "取消完成" : "标记完成"}：${task.title}`}
        onClick={() => onToggle(task)}
        className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border text-sm transition-colors ${
          task.done
            ? "border-[var(--accent)] bg-[var(--accent)] text-white"
            : "border-[var(--border)] bg-[var(--surface)] text-transparent"
        }`}
      >
        ✓
      </button>
      <div className="min-w-0 flex-1">
        <p
          className={`text-sm leading-snug ${
            task.done ? "text-[var(--dim)] line-through" : "text-[var(--text)]"
          }`}
        >
          {task.title}
        </p>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {task.dayLabel} · {task.subject} · 约 {minutesLabel(task.estMinutes)}
        </p>
        {quickLink &&
          (quickLink.href ? (
            <a
              href={quickLink.href}
              {...(quickLink.href.startsWith("#")
                ? {}
                : { target: "_blank", rel: "noreferrer" })}
              aria-label={`打开资料：${quickLink.label}（任务：${task.title}）`}
              className="mt-1 inline-block text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
            >
              资料：{quickLink.label} →
            </a>
          ) : (
            <button
              type="button"
              onClick={quickLink.onClick}
              aria-label={`打开资料：${quickLink.label}（任务：${task.title}）`}
              className="mt-1 text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
            >
              资料：{quickLink.label} →
            </button>
          ))}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------

function PaperRow({
  paper,
  files,
  onSave,
  saving,
  onPreviewFile,
  onQuickUpload,
}: {
  paper: Paper;
  files: PaperFile[];
  onSave: (p: Paper, patch: {
    status: Paper["status"];
    scoreZonghe: number | null;
    scoreAnli: number | null;
    scoreLunwen: number | null;
  }) => void;
  saving: boolean;
  onPreviewFile: (f: PaperFile) => void;
  onQuickUpload?: (paper: Paper) => void;
}) {
  const [status, setStatus] = useState(paper.status);
  const [zg, setZg] = useState(paper.scoreZonghe?.toString() ?? "");
  const [al, setAl] = useState(paper.scoreAnli?.toString() ?? "");
  const [lw, setLw] = useState(paper.scoreLunwen?.toString() ?? "");

  useEffect(() => {
    setStatus(paper.status);
    setZg(paper.scoreZonghe?.toString() ?? "");
    setAl(paper.scoreAnli?.toString() ?? "");
    setLw(paper.scoreLunwen?.toString() ?? "");
  }, [paper.status, paper.scoreZonghe, paper.scoreAnli, paper.scoreLunwen]);

  const parse = (v: string): number | null => {
    if (v.trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(75, Math.round(n))) : null;
  };
  const dirty =
    status !== paper.status ||
    parse(zg) !== paper.scoreZonghe ||
    parse(al) !== paper.scoreAnli ||
    parse(lw) !== paper.scoreLunwen;

  const scoreInput = (
    label: string,
    value: string,
    set: (v: string) => void,
    fieldProps: Record<string, unknown>,
  ) => (
    <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
      {label}
      <input
        {...fieldProps}
        type="number"
        inputMode="numeric"
        aria-label={`${paper.label}${label}分数`}
        value={value}
        onChange={(e) => set(e.target.value)}
        className="w-14 rounded-md border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-center text-sm text-[var(--text)]"
      />
    </label>
  );

  return (
    <li className="border-b border-[var(--border)] py-3 last:border-b-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="serif-display text-base font-semibold">{paper.label}</span>
        {paper.sourceUrl && (
          <a
            href={paper.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-[var(--accent)] underline underline-offset-2"
          >
            真题及解析
          </a>
        )}
        {paper.practiceUrl && (
          <a
            href={paper.practiceUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-[var(--accent)] underline underline-offset-2"
          >
            在线做题
          </a>
        )}
      </div>
      {paper.note && (
        <p className="mt-0.5 text-xs text-[var(--dim)]">{paper.note}</p>
      )}
      {/* 本场次已归档的真实文件 */}
      <div className="mt-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-[var(--dim)]">
            本场文件 {files.length} 份
          </span>
          {onQuickUpload && (
            <button
              type="button"
              onClick={() => onQuickUpload(paper)}
              className="rounded-full border border-[var(--accent)] px-2.5 py-1 text-xs text-[var(--accent)]"
            >
              + 上传到本场
            </button>
          )}
        </div>
        {files.length > 0 && (
          <ul className="mt-1.5 space-y-1">
            {files.map((f) => (
              <li key={f.id}>
                <button
                  type="button"
                  onClick={() => onPreviewFile(f)}
                  className="flex w-full items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-left"
                >
                  <span className="shrink-0 rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    {fileKindLabel(f)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">
                    {f.title}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--dim)]">
                    {f.category} · {formatBytes(f.sizeBytes)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
          状态
          <select
            aria-label={`${paper.label}完成状态`}
            value={status}
            onChange={(e) => setStatus(e.target.value as Paper["status"])}
            className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-sm text-[var(--text)]"
          >
            <option value="not_started">未开始</option>
            <option value="done">已做完</option>
            <option value="reviewed">已复盘</option>
          </select>
        </label>
        {scoreInput("综合", zg, setZg, FIELDS.updatePaperSession.scoreZonghe)}
        {scoreInput("案例", al, setAl, FIELDS.updatePaperSession.scoreAnli)}
        {scoreInput("论文", lw, setLw, FIELDS.updatePaperSession.scoreLunwen)}
        {dirty && (
          <button
            type="button"
            disabled={saving}
            onClick={() =>
              onSave(paper, {
                status,
                scoreZonghe: parse(zg),
                scoreAnli: parse(al),
                scoreLunwen: parse(lw),
              })
            }
            className="rounded-md bg-[var(--accent)] px-3 py-1 text-sm text-white disabled:opacity-50"
          >
            保存
          </button>
        )}
      </div>
      <p className="mt-1 text-[11px] text-[var(--dim)]">各科满分 75，45 分合格；分数填你做这套真题时的自测成绩</p>
    </li>
  );
}

// ---------------------------------------------------------------------------

export function App() {
  const queryClient = useQueryClient();
  const seededRef = useRef(false);
  const isAdmin = useIsAdmin();

  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
  });

  useEffect(() => {
    if (seededRef.current) return;
    if (state.data && state.data.tasks.length === 0) {
      seededRef.current = true;
      api
        .seedInitial({})
        .then(() => queryClient.invalidateQueries({ queryKey: ["state"] }))
        .catch(() => {
          seededRef.current = false;
        });
    }
  }, [state.data, queryClient]);

  const courseSeededRef = useRef(false);
  useEffect(() => {
    if (courseSeededRef.current) return;
    if (
      state.data &&
      state.data.tasks.length > 0 &&
      state.data.courseLessons.length === 0
    ) {
      courseSeededRef.current = true;
      api
        .seedSampleCourse({})
        .then(() => queryClient.invalidateQueries({ queryKey: ["state"] }))
        .catch(() => {
          courseSeededRef.current = false;
        });
    }
  }, [state.data, queryClient]);

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["state"] });

  const [taskError, setTaskError] = useState("");
  const toggleTask = useMutation({
    mutationFn: async (task: Task) =>
      await api.toggleTask({ id: task.id, done: !task.done }),
    onSuccess: invalidate,
    onError: (e) => setTaskError(e instanceof Error ? e.message : "保存失败，请重试"),
  });

  const [courseError, setCourseError] = useState("");
  const toggleCourseLesson = useMutation({
    mutationFn: async (lesson: CourseLesson) =>
      await api.toggleCourseLesson({ id: lesson.id, done: !lesson.done }),
    onSuccess: invalidate,
    onError: (e) =>
      setCourseError(e instanceof Error ? e.message : "保存失败，请重试"),
  });

  const data = state.data;
  const today = todayStr();

  // 本周资料：24 周与课程节次 / 讲义 / 真题文件 / 资源链接的绑定（现查现有
  // 数据生成），以及从计划区点开文件时的预览状态。
  const [planPreviewPaper, setPlanPreviewPaper] = useState<PaperFile | null>(null);
  const [planPreviewCourse, setPlanPreviewCourse] = useState<CourseFile | null>(null);
  const materialsByWeek = useMemo(
    () =>
      data
        ? buildAllWeekMaterials(
            data.courseLessons,
            data.courseFiles,
            data.paperFiles,
            data.resources,
          )
        : new Map<number, WeekMaterials>(),
    [data],
  );

  const derived = useMemo(() => {
    if (!data) return null;
    const tasks = data.tasks;
    const doneCount = tasks.filter((t) => t.done).length;
    const totalMinutes = data.logs.reduce((s, l) => s + l.minutes, 0);

    // Current week: the week containing today (clamped to plan range).
    let currentWeek = 1;
    for (const t of tasks) {
      if (today >= t.weekStart && daysBetween(t.weekStart, today) <= 6) {
        currentWeek = t.weekIndex;
        break;
      }
    }
    if (today < data.planStart) currentWeek = 0;
    const lastWeekStart = tasks[tasks.length - 1]?.weekStart ?? data.planStart;
    if (today > lastWeekStart && daysBetween(lastWeekStart, today) > 6) {
      currentWeek = 25;
    }

    const currentPhase =
      currentWeek <= 0
        ? null
        : (PHASES.find((p) => {
            if (p.n === 1) return currentWeek <= 8;
            if (p.n === 2) return currentWeek >= 9 && currentWeek <= 16;
            if (p.n === 3) return currentWeek >= 17 && currentWeek <= 21;
            return currentWeek >= 22 && currentWeek <= 24;
          }) ?? null);

    const todayTasks = tasks.filter((t) => t.dueDate === today);
    const planNotStarted = today < data.planStart;
    const todayDow = new Date(utcMs(today)).getUTCDay();
    const isRestDay = todayDow === 2 || todayDow === 4; // Tue / Thu
    const overdue = tasks.filter((t) => !t.done && t.dueDate < today);
    const nextTaskDate = tasks.find((t) => !t.done && t.dueDate > today)?.dueDate;

    // This week's logged minutes (current calendar week, Mon–Sun).
    const dow = new Date(utcMs(today)).getUTCDay(); // 0=Sun
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    const weekMonday = new Date(utcMs(today) + mondayOffset * 86400000);
    const weekMondayStr = weekMonday.toISOString().slice(0, 10);
    const weekSundayStr = new Date(utcMs(weekMondayStr) + 6 * 86400000)
      .toISOString()
      .slice(0, 10);
    const weekMinutes = data.logs
      .filter((l) => l.date >= weekMondayStr && l.date <= weekSundayStr)
      .reduce((s, l) => s + l.minutes, 0);

    const daysLeft = daysBetween(today, data.examDate);
    const totalPlanDays = Math.max(1, daysBetween(data.planStart, data.examDate));
    const elapsed = Math.min(
      totalPlanDays,
      Math.max(0, daysBetween(data.planStart, today)),
    );

    return {
      doneCount,
      totalMinutes,
      currentWeek,
      currentPhase,
      todayTasks,
      planNotStarted,
      isRestDay,
      overdue,
      nextTaskDate,
      weekMinutes,
      daysLeft,
      ringFraction: elapsed / totalPlanDays,
    };
  }, [data, today]);

  if (state.isPending || !data || !derived) {
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto max-w-3xl px-4 py-16 text-center">
          <p className="text-sm text-[var(--dim)]">正在打开备考空间…</p>
        </main>
      </div>
    );
  }

  if (state.error) {
    return (
      <div className="min-h-screen bg-[var(--bg)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <main className="mx-auto max-w-3xl px-4 py-16 text-center">
          <p className="text-sm text-[var(--seal)]">加载失败，请稍后重试。</p>
          <button
            type="button"
            onClick={() => state.refetch()}
            className="mt-4 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white"
          >
            重新加载
          </button>
        </main>
      </div>
    );
  }

  const ringR = 44;
  const ringC = 2 * Math.PI * ringR;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto max-w-3xl px-4 pb-16">
        {/* ---------- Hero: countdown ---------- */}
        <section className="pt-6">
          <p className="text-xs tracking-widest text-[var(--dim)]">
            2027 上半年 · 高级 · 系统架构设计师
          </p>
          <div className="mt-3 flex items-center gap-5">
            <div className="relative size-28 shrink-0" aria-hidden="true">
              <svg viewBox="0 0 100 100" className="size-28 -rotate-90">
                <circle
                  cx="50" cy="50" r={ringR} fill="none"
                  stroke="var(--border)" strokeWidth="5"
                />
                <circle
                  cx="50" cy="50" r={ringR} fill="none"
                  stroke="var(--accent)" strokeWidth="5" strokeLinecap="round"
                  strokeDasharray={ringC}
                  strokeDashoffset={ringC * (1 - derived.ringFraction)}
                />
              </svg>
              <div className="absolute inset-0 grid place-items-center">
                <div className="text-center">
                  <span className="serif-display text-4xl font-bold leading-none">
                    {derived.daysLeft >= 0 ? derived.daysLeft : "—"}
                  </span>
                  <span className="block text-[11px] text-[var(--dim)]">天后开考</span>
                </div>
              </div>
            </div>
            <div className="min-w-0">
              <h1 className="serif-display text-2xl font-bold leading-tight">
                冲刺 2027 年 5 月这一场
              </h1>
              <p className="mt-1 text-sm text-[var(--dim)]">
                预计考试日 {fmtDay(data.examDate)}（官方日期未公布，可在下方修改）
              </p>
              <p className="mt-1 text-sm text-[var(--dim)]">
                {derived.currentPhase
                  ? `当前阶段：${derived.currentPhase.name} · 第 ${derived.currentWeek} 周`
                  : derived.currentWeek === 0
                    ? `计划 ${fmtDay(data.planStart)} 正式开始`
                    : "计划周期已结束"}
              </p>
              <ExamDateEditor current={data.examDate} onSaved={invalidate} />
            </div>
          </div>

          <div className="mt-5 grid grid-cols-2 gap-3">
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <p className="text-xs text-[var(--dim)]">计划任务进度</p>
              <p className="serif-display mt-1 text-xl font-semibold">
                {derived.doneCount}
                <span className="text-sm text-[var(--dim)]"> / {data.tasks.length} 项</span>
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--border)]">
                <div
                  className="h-full rounded-full bg-[var(--accent)]"
                  style={{
                    width: `${data.tasks.length ? (derived.doneCount / data.tasks.length) * 100 : 0}%`,
                  }}
                />
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <p className="text-xs text-[var(--dim)]">已记录学习时长</p>
              <p className="serif-display mt-1 text-xl font-semibold">
                {(derived.totalMinutes / 60).toFixed(1)}
                <span className="text-sm text-[var(--dim)]"> / 约 220 小时</span>
              </p>
              <p className="mt-2 text-xs text-[var(--dim)]">
                本周已学 {minutesLabel(derived.weekMinutes)}（目标约 10 小时）
              </p>
            </div>
          </div>
          <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
            考试规则：综合知识、案例分析、论文三科同场全过才算通过，各科满分 75、45 分合格，单科成绩不保留；全程机考。
          </p>
        </section>

        {/* ---------- Today ---------- */}
        <section className="mt-8">
          <h2 className="serif-display text-lg font-bold">今日任务 · {fmtDay(today)}</h2>
          <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5">
            {derived.todayTasks.length > 0 ? (
              <ul className="divide-y divide-[var(--border)]">
                {derived.todayTasks.map((t) => (
                  <TaskRow
                    key={t.id}
                    task={t}
                    onToggle={(task) => toggleTask.mutate(task)}
                    quickLink={taskQuickLink(t, materialsByWeek.get(t.weekIndex), setPlanPreviewPaper, setPlanPreviewCourse)}
                  />
                ))}
              </ul>
            ) : (
              <p className="py-3 text-sm text-[var(--dim)]">
                {derived.planNotStarted
                  ? `计划还没开始：${fmtDay(data.planStart)} 正式进入第 1 周。今晚可以先翻一翻教程第一章，或把教材和课程备齐。`
                  : derived.isRestDay
                    ? "今天是休息日（周二、周四不安排任务），保持节奏就好。"
                    : "今天没有安排任务。"}
                {derived.nextTaskDate &&
                  `下一个学习日：${fmtDay(derived.nextTaskDate)}。`}
              </p>
            )}
          </div>
          {taskError && <p className="mt-1.5 text-xs text-[var(--seal)]">{taskError}</p>}
          {derived.overdue.length > 0 && (
            <div className="mt-3 rounded-xl border border-[var(--amber)] bg-[var(--surface)] px-4 py-1.5">
              <p className="pt-2 text-sm font-medium text-[var(--amber)]">
                待补任务 {derived.overdue.length} 项
              </p>
              <ul className="divide-y divide-[var(--border)]">
                {derived.overdue.slice(0, 5).map((t) => (
                  <TaskRow
                    key={t.id}
                    task={t}
                    onToggle={(task) => toggleTask.mutate(task)}
                    quickLink={taskQuickLink(t, materialsByWeek.get(t.weekIndex), setPlanPreviewPaper, setPlanPreviewCourse)}
                  />
                ))}
              </ul>
              {derived.overdue.length > 5 && (
                <p className="pb-2 text-xs text-[var(--dim)]">
                  其余 {derived.overdue.length - 5} 项在下方复习计划里补勾。
                </p>
              )}
            </div>
          )}
        </section>

        <AnnouncementSection announcement={data.announcement} />
        <PlanSection
          tasks={data.tasks}
          currentWeek={derived.currentWeek}
          onToggle={(t) => toggleTask.mutate(t)}
          materialsByWeek={materialsByWeek}
          onPreviewPaperFile={setPlanPreviewPaper}
          onPreviewCourseFile={setPlanPreviewCourse}
        />
        <ZhixuetangSection
          lessons={data.courseLessons}
          files={data.courseFiles}
          today={today}
          onToggle={(l) => toggleCourseLesson.mutate(l)}
          error={courseError}
        />
        <StudyLogSection logs={data.logs} today={today} />
        <PapersSection papers={data.papers} paperFiles={data.paperFiles} />
        <ResourcesSection resources={data.resources} />
        <MaterialsSection materials={data.materials} />
        {isAdmin && (
          <footer className="mt-10 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border)] pt-4 pb-2">
            <span className="text-xs text-[var(--dim)]">源码备份</span>
            <SourceBackupButton />
          </footer>
        )}
      </main>

      {planPreviewPaper && (
        <FilePreviewModal
          file={planPreviewPaper}
          onClose={() => setPlanPreviewPaper(null)}
        />
      )}
      {planPreviewCourse && (
        <CourseFileModal
          file={planPreviewCourse}
          onClose={() => setPlanPreviewCourse(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ExamDateEditor({
  current,
  onSaved,
}: {
  current: string;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(current);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () => await api.setExamDate({ date: value }),
    onSuccess: () => {
      setEditing(false);
      onSaved();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "保存失败"),
  });

  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => {
          setValue(current);
          setEditing(true);
        }}
        className="mt-1 text-xs text-[var(--accent)] underline underline-offset-2"
      >
        修改预计考试日
      </button>
    );
  }
  return (
    <span className="mt-1 flex flex-wrap items-center gap-2">
      <input
        {...FIELDS.setExamDate.date}
        type="date"
        aria-label="预计考试日期"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm"
      />
      <button
        type="button"
        disabled={save.isPending}
        onClick={() => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            setError("请选择日期");
            return;
          }
          setError("");
          save.mutate();
        }}
        className="rounded-md bg-[var(--accent)] px-3 py-1 text-sm text-white disabled:opacity-50"
      >
        保存
      </button>
      <button
        type="button"
        onClick={() => setEditing(false)}
        className="text-sm text-[var(--dim)]"
      >
        取消
      </button>
      {error && <span className="text-xs text-[var(--seal)]">{error}</span>}
    </span>
  );
}

// ---------------------------------------------------------------------------

function AnnouncementSection({
  announcement,
}: {
  announcement: State["announcement"];
}) {
  const queryClient = useQueryClient();
  const isAdmin = useIsAdmin();
  const [error, setError] = useState("");
  const refresh = useMutation({
    mutationFn: async () => await api.refreshAnnouncements({}),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["state"] }),
    onError: (e) =>
      setError(e instanceof Error ? e.message : "核查失败，请稍后再试"),
  });

  const pill = (status: string) =>
    status === "已公布" ? (
      <span className="rounded-full bg-[var(--seal)] px-2 py-0.5 text-xs font-medium text-white">
        已公布
      </span>
    ) : (
      <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
        未公布
      </span>
    );

  return (
    <section className="mt-8">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="serif-display text-lg font-bold">官方公告动态</h2>
        {isAdmin && (
          <button
            type="button"
            disabled={refresh.isPending}
            onClick={() => {
              setError("");
              refresh.mutate();
            }}
            className="shrink-0 rounded-lg border border-[var(--accent)] px-3 py-1.5 text-sm text-[var(--accent)] disabled:opacity-50"
          >
            {refresh.isPending ? "核查中…" : "立即核查"}
          </button>
        )}
      </div>
      <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        {announcement ? (
          <>
            <div className="space-y-3">
              <div>
                <p className="flex items-center gap-2 text-sm font-medium">
                  2027 年度考试工作安排 {pill(announcement.examPlanStatus)}
                </p>
                <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">
                  {announcement.examPlanDetail}
                </p>
              </div>
              <div>
                <p className="flex items-center gap-2 text-sm font-medium">
                  浙江报名通知 {pill(announcement.zhejiangStatus)}
                </p>
                <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">
                  {announcement.zhejiangDetail}
                </p>
              </div>
            </div>
            {announcement.summary && (
              <p className="mt-3 border-t border-[var(--border)] pt-3 text-sm leading-relaxed">
                {announcement.summary}
              </p>
            )}
            <p className="mt-2 text-xs text-[var(--dim)]">
              最近核查：{fmtDateTime(announcement.checkedAt)}（每天自动核查一次）
            </p>
            {announcement.sourceUrls.length > 0 && (
              <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                {announcement.sourceUrls.map((u) => (
                  <a
                    key={u}
                    href={u}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[var(--accent)] underline underline-offset-2"
                  >
                    {u.replace(/^https?:\/\//, "").slice(0, 42)}
                  </a>
                ))}
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-[var(--dim)]">
            {isAdmin
              ? "尚未核查，点「立即核查」获取最新状态。"
              : "尚未核查，系统每天自动核查一次，请稍后再来查看。"}
          </p>
        )}
        {error && <p className="mt-2 text-xs text-[var(--seal)]">{error}</p>}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 本周资料：把空间已有数据（课程节次与讲义、真题文件库、资源列表）
// 按周绑定到 24 周计划。绑定规则只声明「周 → 章节 / 场次 / 专题」，具体
// 节次与文件都从 getState 的现有数据里现查，不新增、不编造任何链接；
// 任务行的小号资料入口由周绑定自动派生，不逐条写死。
// ---------------------------------------------------------------------------

type ResourceRow = State["resources"][number];

type WeekMaterials = {
  lessons: CourseLesson[];
  liveLessons: CourseLesson[];
  handoutsByLesson: Map<number, CourseFile[]>;
  videosByLesson: Map<number, CourseFile>;
  handoutCount: number;
  paperFiles: PaperFile[];
  paperLabel: string;
  links: { label: string; url: string; sub?: string }[];
  tutorialHint: string | null;
  materialsAnchor: boolean;
  total: number;
};

// 基础期周次 → 示例课程章节（章节名与课程板块完全一致）。
const WEEK_CHAPTERS: Record<number, string[]> = {
  1: ["第一章-计算机系统基础"],
  2: ["第一章-计算机系统基础"],
  4: ["第二章-数据库系统"],
  6: ["第三章-系统架构设计"],
};

// 与直播同主题的周（直播标题关键词 → 对应周）。
const WEEK_LIVE_KEYWORD: Record<number, string> = {
  6: "架构风格",
};

// 按专题点名的录播节次（示例版暂不预置）。
type LessonPick = { chapter: string; stage?: string; titles: string[] };
const WEEK_LESSON_PICKS: Record<number, LessonPick[]> = {};

// 案例期第 9–16 周逐周分配不同年份的下半年整套（以库内实际文件为准）。
const WEEK_CASE_YEAR: Record<number, number> = {
  9: 2023, 10: 2022, 11: 2021, 12: 2020, 13: 2019, 14: 2018, 15: 2017, 16: 2016,
};

// 论文期第 17–21 周逐周分配的论文题目文件场次。
const WEEK_ESSAY_LABELS: Record<number, string[]> = {
  17: ["2025年下半年", "2026年上半年"],
  18: ["2022年下半年"],
  19: ["2021年下半年", "2020年下半年"],
  20: ["2024年下半年", "2026年下半年"],
  21: ["2012年下半年", "2010年下半年"],
};

// 冲刺期第 22–24 周逐周一套近年整套真题做模考。
const WEEK_MOCK_LABEL: Record<number, string> = {
  22: "2024年上半年",
  23: "2025年上半年",
  24: "2023年下半年",
};

function mentionsSubject(title: string, kw: string): boolean {
  return title.includes(kw);
}

// 三科合订本（标题不点名任何单科）：综合版 / 真题及解析 / 回忆版整卷。
function isCombinedVolume(f: PaperFile): boolean {
  return (
    !mentionsSubject(f.title, "综合知识") &&
    !mentionsSubject(f.title, "案例") &&
    !mentionsSubject(f.title, "论文")
  );
}

function buildWeekMaterials(
  week: number,
  lessons: CourseLesson[],
  courseFiles: CourseFile[],
  paperFiles: PaperFile[],
  resources: ResourceRow[],
): WeekMaterials {
  const recorded = lessons.filter((l) => l.kind === "recorded");
  let bound: CourseLesson[] = [];
  let liveBound: CourseLesson[] = [];
  let files: PaperFile[] = [];
  let paperLabel = "";
  const links: { label: string; url: string; sub?: string }[] = [];
  let tutorialHint: string | null = null;
  let materialsAnchor = false;

  const chapters = WEEK_CHAPTERS[week];
  if (chapters) {
    bound = recorded.filter((l) => chapters.includes(l.chapter));
    const kw = WEEK_LIVE_KEYWORD[week];
    if (kw) {
      liveBound = lessons.filter(
        (l) => l.kind === "live" && l.title.includes(kw),
      );
    }
    tutorialHint = `教程（第 2 版）对应章节：${chapters.join("、")}——周六精读任务对照教程同名章节看。`;
    const km = resources.find((r) => r.url?.includes("kM-Stone"));
    const md = resources.find((r) => r.url?.includes("mydogger"));
    if (km?.url) {
      links.push({
        label: "章节真题 · kM-Stone 备考资料库",
        url: km.url,
        sub: "周日按章节刷真题时，在库内找本章对应题目与解析",
      });
    }
    if (md?.url) {
      links.push({
        label: "章节真题 · mydogger 备考资料库",
        url: md.url,
        sub: "历年真题、教材与讲义的开源资料库",
      });
    }
  }

  const picks = WEEK_LESSON_PICKS[week];
  if (picks) {
    const picked: CourseLesson[] = [];
    for (const pick of picks) {
      for (const title of pick.titles) {
        const found = recorded.find(
          (l) =>
            l.chapter === pick.chapter &&
            l.title === title &&
            (!pick.stage || l.stage === pick.stage),
        );
        if (found && !picked.some((x) => x.id === found.id)) picked.push(found);
      }
    }
    bound = picked;
  }

  const caseYear = WEEK_CASE_YEAR[week];
  if (caseYear) {
    const label = `${caseYear}年下半年`;
    files = paperFiles.filter(
      (f) =>
        f.paperLabel === label &&
        (mentionsSubject(f.title, "案例") || isCombinedVolume(f)),
    );
    paperLabel = `${label} · 案例真题`;
  }

  const essayLabels = WEEK_ESSAY_LABELS[week];
  if (essayLabels) {
    files = paperFiles
      .filter(
        (f) =>
          f.paperLabel != null &&
          essayLabels.includes(f.paperLabel) &&
          (f.category === "论文题目" || mentionsSubject(f.title, "论文")),
      )
      .slice(0, 4);
    paperLabel = "论文题目真题";
    if (week === 17) materialsAnchor = true;
  }

  const mockLabel = WEEK_MOCK_LABEL[week];
  if (mockLabel) {
    files = paperFiles.filter((f) => f.paperLabel === mockLabel);
    paperLabel = `${mockLabel} · 模考整套`;
    const km = resources.find((r) => r.url?.includes("kM-Stone"));
    if (km?.url) {
      links.push({
        label: "kM-Stone 资料库（内含 9.2 · 机考系统操作指南）",
        url: km.url,
        sub: "链接是仓库首页，进仓库后定位 9.2 节；模考前先熟悉机考系统的作答、计算器与草稿操作",
      });
    }
  }

  // 讲义：挂在已绑定节次上的 PDF，按（节次，文件名，大小）去重。
  const boundIds = new Set([...bound, ...liveBound].map((l) => l.id));
  const handoutsByLesson = new Map<number, CourseFile[]>();
  const videosByLesson = new Map<number, CourseFile>();
  const seenHandout = new Set<string>();
  let handoutCount = 0;
  for (const f of courseFiles) {
    if (!boundIds.has(f.courseLessonId)) continue;
    if (f.mimeType.startsWith("video/")) {
      if (!videosByLesson.has(f.courseLessonId))
        videosByLesson.set(f.courseLessonId, f);
      continue;
    }
    const key = `${f.courseLessonId}|${f.fileName}|${f.sizeBytes}`;
    if (seenHandout.has(key)) continue;
    seenHandout.add(key);
    const arr = handoutsByLesson.get(f.courseLessonId) ?? [];
    arr.push(f);
    handoutsByLesson.set(f.courseLessonId, arr);
    handoutCount += 1;
  }

  const total =
    bound.length +
    liveBound.length +
    files.length +
    links.length +
    (materialsAnchor ? 1 : 0);

  return {
    lessons: bound,
    liveLessons: liveBound,
    handoutsByLesson,
    videosByLesson,
    handoutCount,
    paperFiles: files,
    paperLabel,
    links,
    tutorialHint,
    materialsAnchor,
    total,
  };
}

function buildAllWeekMaterials(
  lessons: CourseLesson[],
  courseFiles: CourseFile[],
  paperFiles: PaperFile[],
  resources: ResourceRow[],
): Map<number, WeekMaterials> {
  const map = new Map<number, WeekMaterials>();
  for (let w = 1; w <= 24; w++) {
    map.set(w, buildWeekMaterials(w, lessons, courseFiles, paperFiles, resources));
  }
  return map;
}

// 任务行的小号资料入口：由任务科目 + 所在周的绑定自动派生。
function taskQuickLink(
  task: Task,
  m: WeekMaterials | undefined,
  onPreviewPaperFile: (f: PaperFile) => void,
  onPreviewCourseFile?: (f: CourseFile) => void,
): QuickLink | undefined {
  if (!m) return undefined;
  // 第 17 周「整理项目素材」任务优先直达论文素材区（先于通用论文文件派生）。
  if (task.weekIndex === 17 && task.title.includes("项目素材")) {
    return { label: "论文素材区", href: "#materials-section" };
  }
  const firstFile = m.paperFiles[0];
  if (task.subject === "案例分析" || task.subject === "论文" || task.subject === "模考复盘") {
    if (firstFile) {
      return {
        label: firstFile.title,
        onClick: () => onPreviewPaperFile(firstFile),
      };
    }
  }
  if (task.subject === "综合知识") {
    if (task.title.includes("真题")) {
      const gh = m.links.find((l) => l.url.includes("github.com"));
      if (gh) return { label: gh.label, href: gh.url };
    }
    const internalLesson = m.lessons.find((l) => m.videosByLesson.has(l.id));
    if (internalLesson && onPreviewCourseFile) {
      const video = m.videosByLesson.get(internalLesson.id)!;
      return {
        label: `课程：${internalLesson.title}`,
        onClick: () => onPreviewCourseFile(video),
      };
    }
    const firstLesson = m.lessons.find((l) => l.videoUrl);
    if (firstLesson?.videoUrl) {
      return { label: `课程：${firstLesson.title}`, href: firstLesson.videoUrl };
    }
    const internalLive = m.liveLessons.find((l) => m.videosByLesson.has(l.id));
    if (internalLive && onPreviewCourseFile) {
      const video = m.videosByLesson.get(internalLive.id)!;
      return {
        label: `直播：${internalLive.title}`,
        onClick: () => onPreviewCourseFile(video),
      };
    }
    const firstLive = m.liveLessons.find((l) => l.videoUrl);
    if (firstLive?.videoUrl) {
      return { label: `直播：${firstLive.title}`, href: firstLive.videoUrl };
    }
  }
  return undefined;
}

function WeekMaterialsBlock({
  materials,
  onPreviewPaperFile,
  onPreviewCourseFile,
}: {
  materials: WeekMaterials;
  onPreviewPaperFile: (f: PaperFile) => void;
  onPreviewCourseFile: (f: CourseFile) => void;
}) {
  const m = materials;
  const lessonRow = (l: CourseLesson) => {
    const files = m.handoutsByLesson.get(l.id) ?? [];
    const video = m.videosByLesson.get(l.id);
    return (
      <li key={l.id} className="py-1.5">
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm leading-snug">
          <span className="min-w-0">{l.title}</span>
          <span className="text-xs text-[var(--dim)]">
            {l.chapter} · {fmtClock(l.durationSec)}
            {l.done ? " · 已看" : ""}
          </span>
          {video ? (
            <>
              <button
                type="button"
                onClick={() => onPreviewCourseFile(video)}
                aria-label={`站内播放视频：${l.title}`}
                className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
              >
                ▶ 看视频
              </button>
              {l.videoUrl && (
                <a
                  href={l.videoUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`在新窗口打开原视频：${l.title}`}
                  className="text-xs text-[var(--dim)] underline-offset-2 hover:underline"
                >
                  课程原页
                </a>
              )}
            </>
          ) : (
            l.videoUrl && (
              <a
                href={l.videoUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`打开视频：${l.title}`}
                className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
              >
                ▶ 看视频
              </a>
            )
          )}
        </p>
        {files.length > 0 && (
          <p className="mt-1 flex flex-wrap gap-1.5">
            {files.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => onPreviewCourseFile(f)}
                aria-label={`打开讲义：${f.title}（PDF，${formatBytes(f.sizeBytes)}）`}
                className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--accent-ink)]"
              >
                讲义：{f.title} · {formatBytes(f.sizeBytes)}
              </button>
            ))}
          </p>
        )}
        {l.noHandout && files.length === 0 && (
          <p className="mt-0.5 text-xs text-[var(--dim)]">无讲义（已核对）</p>
        )}
      </li>
    );
  };

  const shownLessons = m.lessons.slice(0, 5);
  const restLessons = m.lessons.slice(5);

  return (
    <div className="border-t border-[var(--border)] py-3">
      <p className="text-xs font-semibold tracking-wide text-[var(--accent-ink)]">
        本周资料
        {m.total > 0 && (
          <span className="ml-2 font-normal text-[var(--dim)]">共 {m.total} 项</span>
        )}
      </p>
      {m.total === 0 ? (
        <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
          本周以教程精读为主，暂无绑定文件。
        </p>
      ) : (
        <div className="mt-1 space-y-3">
          {m.liveLessons.length > 0 && (
            <div>
              <p className="text-xs text-[var(--dim)]">同主题直播精讲</p>
              <ul className="mt-0.5 divide-y divide-[var(--border)]">
                {m.liveLessons.map((l) => (
                  <li key={l.id} className="py-1.5">
                    <p className="flex flex-wrap items-baseline gap-x-2 text-sm leading-snug">
                      <span>{l.title}</span>
                      <span className="text-xs text-[var(--dim)]">
                        {l.liveDate ? `${fmtDay(l.liveDate)} ${l.liveTime ?? ""}` : "已播 · 看回放"}
                      </span>
                      {(() => {
                        const replay = m.videosByLesson.get(l.id);
                        if (replay) {
                          return (
                            <>
                              <button
                                type="button"
                                onClick={() => onPreviewCourseFile(replay)}
                                aria-label={`站内播放回放：${l.title}`}
                                className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                              >
                                ▶ 看回放
                              </button>
                              {l.videoUrl && (
                                <a
                                  href={l.videoUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  aria-label={`在新窗口打开直播原页：${l.title}`}
                                  className="text-xs text-[var(--dim)] underline-offset-2 hover:underline"
                                >
                                  课程原页
                                </a>
                              )}
                            </>
                          );
                        }
                        return (
                          l.videoUrl && (
                            <a
                              href={l.videoUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`打开直播：${l.title}`}
                              className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                            >
                              ▶ 直播间 / 回放
                            </a>
                          )
                        );
                      })()}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {m.lessons.length > 0 && (
            <div>
              <p className="text-xs text-[var(--dim)]">
                录播课程{m.handoutCount > 0 ? `（含讲义 ${m.handoutCount} 份，挂在节次下）` : ""}
              </p>
              <ul className="mt-0.5 divide-y divide-[var(--border)]">
                {shownLessons.map(lessonRow)}
              </ul>
              {restLessons.length > 0 && (
                <details>
                  <summary className="cursor-pointer py-1.5 text-xs font-medium text-[var(--accent-ink)]">
                    展开全部 {m.lessons.length} 节（余 {restLessons.length} 节）
                  </summary>
                  <ul className="divide-y divide-[var(--border)]">
                    {restLessons.map(lessonRow)}
                  </ul>
                </details>
              )}
            </div>
          )}

          {m.paperFiles.length > 0 && (
            <div>
              <p className="text-xs text-[var(--dim)]">{m.paperLabel}（站内文件，点开预览）</p>
              <p className="mt-1.5 flex flex-wrap gap-1.5">
                {m.paperFiles.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => onPreviewPaperFile(f)}
                    aria-label={`打开真题文件：${f.title}（${fileKindLabel(f)}，${formatBytes(f.sizeBytes)}）`}
                    className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--accent-ink)]"
                  >
                    {f.title} · {formatBytes(f.sizeBytes)}
                  </button>
                ))}
              </p>
            </div>
          )}

          {m.links.length > 0 && (
            <ul className="space-y-1.5">
              {m.links.map((l) => (
                <li key={l.url + l.label} className="text-sm leading-snug">
                  <a
                    href={l.url}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                  >
                    {l.label} →
                  </a>
                  {l.sub && (
                    <span className="ml-2 text-xs text-[var(--dim)]">{l.sub}</span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {m.materialsAnchor && (
            <p className="text-sm leading-snug">
              <a
                href="#materials-section"
                className="font-medium text-[var(--accent)] underline-offset-2 hover:underline"
              >
                论文素材区 →
              </a>
              <span className="ml-2 text-xs text-[var(--dim)]">
                本周六的项目素材任务在本页下方「论文素材」板块落卡
              </span>
            </p>
          )}

          {m.tutorialHint && (
            <p className="text-xs leading-relaxed text-[var(--dim)]">{m.tutorialHint}</p>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function PlanSection({
  tasks,
  currentWeek,
  onToggle,
  materialsByWeek,
  onPreviewPaperFile,
  onPreviewCourseFile,
}: {
  tasks: Task[];
  currentWeek: number;
  onToggle: (t: Task) => void;
  materialsByWeek: Map<number, WeekMaterials>;
  onPreviewPaperFile: (f: PaperFile) => void;
  onPreviewCourseFile: (f: CourseFile) => void;
}) {
  const weeks = useMemo(() => {
    const map = new Map<number, Task[]>();
    for (const t of tasks) {
      const arr = map.get(t.weekIndex) ?? [];
      arr.push(t);
      map.set(t.weekIndex, arr);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [tasks]);

  // Collapsed weeks render only their summary; the task list and the week's
  // materials mount when the week is expanded. Keeps the initial DOM small
  // (24 weeks × tasks + materials were the bulk of the page weight).
  const [openWeeks, setOpenWeeks] = useState<ReadonlySet<number>>(
    () => new Set(currentWeek >= 1 && currentWeek <= 24 ? [currentWeek] : []),
  );
  const handleWeekToggle = (weekIndex: number, open: boolean) =>
    setOpenWeeks((prev) => {
      if (prev.has(weekIndex) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(weekIndex);
      else next.delete(weekIndex);
      return next;
    });

  return (
    <section className="mt-8">
      <h2 className="serif-display text-lg font-bold">复习计划 · 24 周</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        每周约 10 小时：周一、三、五晚各 1 小时，周六、周日各约 3.5 小时；周二、周四休息。展开任意一周，任务下方有「本周资料」：对应课程节次、讲义 PDF 与真题文件都可直达，任务行内也有小号资料入口。
      </p>
      {PHASES.map((phase) => (
        <div key={phase.n} className="mt-5">
          <h3 className="flex flex-wrap items-baseline gap-x-2">
            <span className="serif-display text-base font-bold text-[var(--accent-ink)]">
              {phase.name}
            </span>
            <span className="text-xs text-[var(--dim)]">{phase.range}</span>
            <span className="text-xs text-[var(--dim)]">{phase.desc}</span>
          </h3>
          <div className="mt-2 space-y-2">
            {weeks
              .filter(([w]) => {
                if (phase.n === 1) return w <= 8;
                if (phase.n === 2) return w >= 9 && w <= 16;
                if (phase.n === 3) return w >= 17 && w <= 21;
                return w >= 22;
              })
              .map(([weekIndex, weekTasks]) => {
                const doneN = weekTasks.filter((t) => t.done).length;
                const first = weekTasks[0];
                const materials = materialsByWeek.get(weekIndex);
                return (
                  <details
                    key={weekIndex}
                    open={openWeeks.has(weekIndex)}
                    onToggle={(e) =>
                      handleWeekToggle(weekIndex, e.currentTarget.open)
                    }
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4"
                  >
                    <summary className="cursor-pointer py-3 text-sm font-medium">
                      第 {weekIndex} 周
                      {first && (
                        <span className="ml-2 font-normal text-[var(--dim)]">
                          {fmtDay(first.weekStart)} 起
                        </span>
                      )}
                      <span className="ml-2 font-normal text-[var(--dim)]">
                        {doneN}/{weekTasks.length} 已完成
                      </span>
                      {materials && materials.total > 0 && (
                        <span className="ml-2 font-normal text-[var(--dim)]">
                          资料 {materials.total} 项
                        </span>
                      )}
                      {weekIndex === currentWeek && (
                        <span className="ml-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-white">
                          本周
                        </span>
                      )}
                    </summary>
                    {openWeeks.has(weekIndex) && (
                      <>
                        <ul className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
                          {weekTasks.map((t) => (
                            <TaskRow
                              key={t.id}
                              task={t}
                              onToggle={onToggle}
                              quickLink={taskQuickLink(t, materials, onPreviewPaperFile, onPreviewCourseFile)}
                            />
                          ))}
                        </ul>
                        {materials && (
                          <WeekMaterialsBlock
                            materials={materials}
                            onPreviewPaperFile={onPreviewPaperFile}
                            onPreviewCourseFile={onPreviewCourseFile}
                          />
                        )}
                      </>
                    )}
                  </details>
                );
              })}
          </div>
        </div>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------------------

function courseFileKindLabel(f: CourseFile): string {
  if (f.mimeType.startsWith("video/")) return "视频";
  if (f.mimeType === "application/pdf") return "讲义 PDF";
  if (f.mimeType.startsWith("image/")) return "图片";
  return "资料";
}

function CourseCheckRow({
  lesson,
  right,
  checkLabel,
  onToggle,
  files,
  onPreviewFile,
  onUploadFile,
  onDeleteFile,
  uploadPct,
  uploadError,
}: {
  lesson: CourseLesson;
  right: string;
  checkLabel: string;
  onToggle: (l: CourseLesson) => void;
  files?: CourseFile[];
  onPreviewFile?: (f: CourseFile) => void;
  onUploadFile?: (l: CourseLesson, file: File) => void;
  onDeleteFile?: (f: CourseFile) => void;
  uploadPct?: number;
  uploadError?: string;
}) {
  const uploadedVideo = files?.find((f) => f.mimeType.startsWith("video/"));
  return (
    <li className="flex items-start gap-3 py-2.5">
      <button
        type="button"
        role="checkbox"
        aria-checked={lesson.done}
        aria-label={`${lesson.done ? "取消" : "标记"}${checkLabel}：${lesson.title}`}
        onClick={() => onToggle(lesson)}
        className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border text-sm transition-colors ${
          lesson.done
            ? "border-[var(--accent)] bg-[var(--accent)] text-white"
            : "border-[var(--border)] bg-[var(--surface)] text-transparent"
        }`}
      >
        ✓
      </button>
      <div className="min-w-0 flex-1">
        <p
          className={`text-sm leading-snug ${
            lesson.done ? "text-[var(--dim)] line-through" : "text-[var(--text)]"
          }`}
        >
          {lesson.title}
        </p>
        {(lesson.videoUrl || lesson.noHandout || (files && files.length > 0)) && (
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            {uploadedVideo ? (
              <>
                <button
                  type="button"
                  onClick={() => onPreviewFile?.(uploadedVideo)}
                  aria-label={`站内播放已上传视频：${lesson.title}`}
                  className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                >
                  ▶ 看视频
                </button>
                {lesson.videoUrl && (
                  <a
                    href={lesson.videoUrl}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`在新窗口打开原视频：${lesson.title}`}
                    className="text-xs text-[var(--dim)] underline-offset-2 hover:underline"
                  >
                    课程原页
                  </a>
                )}
              </>
            ) : (
              lesson.videoUrl && (
                <a
                  href={lesson.videoUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`打开视频：${lesson.title}`}
                  className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                >
                  ▶ 看视频
                </a>
              )
            )}
            {files?.map((f) => (
              <span key={f.id} className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onPreviewFile?.(f)}
                  aria-label={`打开${courseFileKindLabel(f)}：${f.title}（${formatBytes(f.sizeBytes)}）`}
                  className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--accent-ink)]"
                >
                  {courseFileKindLabel(f)} · {formatBytes(f.sizeBytes)}
                </button>
                {onDeleteFile && (
                  <button
                    type="button"
                    onClick={() => onDeleteFile(f)}
                    aria-label={`删除文件：${f.title}`}
                    className="rounded-full px-1 text-xs text-[var(--dim)] hover:text-[var(--seal)]"
                  >
                    ✕
                  </button>
                )}
              </span>
            ))}
            {lesson.noHandout && (!files || files.length === 0) && (
              <span className="text-xs text-[var(--dim)]">无讲义（已核对）</span>
            )}
          </p>
        )}
        {onUploadFile && (
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <label
              className={`text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline ${uploadPct !== undefined ? "pointer-events-none opacity-50" : "cursor-pointer"}`}
            >
              {uploadPct !== undefined
                ? `上传中 ${uploadPct}%`
                : "＋ 上传视频/资料"}
              <input
                type="file"
                className="hidden"
                disabled={uploadPct !== undefined}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) onUploadFile(lesson, file);
                }}
              />
            </label>
            {uploadError && (
              <span className="text-xs text-[var(--seal)]">{uploadError}</span>
            )}
          </p>
        )}
      </div>
      <span className="shrink-0 pt-0.5 text-xs text-[var(--dim)]">{right}</span>
    </li>
  );
}

function ZhixuetangSection({
  lessons,
  files,
  today,
  onToggle,
  error,
}: {
  lessons: CourseLesson[];
  files: CourseFile[];
  today: string;
  onToggle: (l: CourseLesson) => void;
  error: string;
}) {
  const isAdmin = useIsAdmin();
  const [previewCourseFile, setPreviewCourseFile] = useState<CourseFile | null>(null);
  const filesByLesson = useMemo(() => {
    const map = new Map<number, CourseFile[]>();
    for (const f of files) {
      const arr = map.get(f.courseLessonId) ?? [];
      arr.push(f);
      map.set(f.courseLessonId, arr);
    }
    return map;
  }, [files]);

  const live = lessons.filter((l) => l.kind === "live");
  const recorded = lessons.filter((l) => l.kind === "recorded");
  const recordedSec = recorded.reduce((s, l) => s + l.durationSec, 0);
  const recordedDone = recorded.filter((l) => l.done).length;
  const nextLive = live.find((l) => l.liveDate && l.liveDate >= today);

  type Group = {
    key: string;
    chapter: string;
    elective: boolean;
    note: string;
    items: CourseLesson[];
  };
  const groupsByStage = useMemo(() => {
    const map = new Map<string, Group[]>();
    for (const stage of COURSE_STAGES) map.set(stage.name, []);
    for (const l of recorded) {
      if (!l.stage) continue;
      const arr = map.get(l.stage) ?? [];
      const key = `${l.chapter}|${l.elective ? 1 : 0}`;
      let g = arr.find((x) => x.key === key);
      if (!g) {
        g = {
          key,
          chapter: l.chapter,
          elective: l.elective,
          note: l.note,
          items: [],
        };
        arr.push(g);
      }
      g.items.push(l);
      map.set(l.stage, arr);
    }
    return map;
  }, [recorded]);

  // Chapter groups render their lesson rows only while expanded (the first
  // group starts open, as before) — 132 recorded rows were a large share of
  // the initial DOM.
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => {
    for (const stage of COURSE_STAGES) {
      const first = (groupsByStage.get(stage.name) ?? [])[0];
      if (first) return new Set([`${stage.name}|${first.key}`]);
    }
    return new Set<string>();
  });
  const handleGroupToggle = (key: string, open: boolean) =>
    setOpenGroups((prev) => {
      if (prev.has(key) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  const [handoutListOpen, setHandoutListOpen] = useState(false);

  // ---- 课程文件上传 / 删除 / 存储用量 ----
  const queryClient = useQueryClient();
  const usageQuery = useQuery({
    queryKey: ["storageUsage"],
    queryFn: () => api.getStorageUsage({}),
    enabled: isAdmin,
  });
  const [uploadPct, setUploadPct] = useState<Record<number, number>>({});
  const [uploadErr, setUploadErr] = useState<Record<number, string>>({});
  const refreshFiles = () => {
    queryClient.invalidateQueries({ queryKey: ["state"] });
    queryClient.invalidateQueries({ queryKey: ["storageUsage"] });
  };
  const handleUploadFile = async (lesson: CourseLesson, file: File) => {
    setUploadErr((prev) => {
      const next = { ...prev };
      delete next[lesson.id];
      return next;
    });
    setUploadPct((prev) => ({ ...prev, [lesson.id]: 0 }));
    try {
      await uploadCourseFileForLesson(lesson.id, file, (pct) =>
        setUploadPct((prev) => ({ ...prev, [lesson.id]: pct })),
      );
      refreshFiles();
    } catch (e) {
      setUploadErr((prev) => ({
        ...prev,
        [lesson.id]: e instanceof Error ? e.message : "上传失败，请重试",
      }));
    } finally {
      setUploadPct((prev) => {
        const next = { ...prev };
        delete next[lesson.id];
        return next;
      });
    }
  };
  const handleDeleteFile = async (f: CourseFile) => {
    if (!window.confirm(`删除文件「${f.title}」？删除后不可恢复。`)) return;
    await api.deleteCourseFile({ id: f.id });
    refreshFiles();
  };

  const liveChip = (l: CourseLesson): string => {
    if (!l.liveDate) return "看回放";
    if (l.liveDate < today) return "已结束 · 可看回放";
    if (l.liveDate === today) return "今晚开播";
    return `还有 ${daysBetween(today, l.liveDate)} 天`;
  };

  return (
    <section className="mt-8">
      <h2 className="serif-display text-lg font-bold">在线课程</h2>

      {/* ---------- 课程概览 ---------- */}
      <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <p className="text-sm">
          <span className="font-medium">系统架构设计师示例课程</span>
          <span className="text-[var(--dim)]"> · 种子数据为示例，可替换为你自己的课程目录</span>
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <div>
            <p className="text-xs text-[var(--dim)]">课程构成</p>
            <p className="mt-0.5 text-sm">
              共 {live.length + recorded.length} 节：直播 {live.length} 节 · 录播 {recorded.length} 节
              <br />
              录播总时长约 {minutesLabel(Math.floor(recordedSec / 60))}
            </p>
          </div>
          <div>
            <p className="text-xs text-[var(--dim)]">学习进度</p>
            <p className="mt-0.5 text-sm">
              本空间勾选：录播已看 {recordedDone} / {recorded.length} 节
            </p>
          </div>
        </div>
        {recorded.length > 0 && (
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--border)]">
            <div
              className="h-full rounded-full bg-[var(--accent)]"
              style={{ width: `${(recordedDone / recorded.length) * 100}%` }}
            />
          </div>
        )}
        {isAdmin && usageQuery.data && (
          <div className="mt-3">
            <p className="text-xs text-[var(--dim)]">
              文件存储（真题文件 + 课程资料/视频）已用{" "}
              {formatBytes(usageQuery.data.usedBytes)} /{" "}
              {formatBytes(usageQuery.data.capBytes)}
              {isAdmin ? (
                <>
                  ，达到上限将无法继续上传（上限设在 R2 免费额度 10 GB
                  之内，留有余量）。每节课下方可上传视频和资料，大文件自动分片上传；上传视频后，该节「看视频」直接播放站内副本（课程原页保留为备用链接）。
                </>
              ) : (
                <>。「看视频」直接播放站内副本（课程原页保留为备用链接）。</>
              )}
            </p>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--border)]">
              <div
                className="h-full rounded-full bg-[var(--accent)]"
                style={{
                  width: `${Math.min(100, (usageQuery.data.usedBytes / usageQuery.data.capBytes) * 100)}%`,
                }}
              />
            </div>
          </div>
        )}
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
          课程有效期页面未显示；客服电话 400-075-9866（课程页底部）。
        </p>
        {lessons.length === 0 && (
          <p className="mt-2 text-sm text-[var(--dim)]">课程目录正在载入…</p>
        )}
      </div>

      {/* ---------- 直播课表 ---------- */}
      <h3 className="mt-5 text-sm font-semibold text-[var(--accent-ink)]">
        直播课表（共 {live.length} 节）
      </h3>
      <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5">
        <ul className="divide-y divide-[var(--border)]">
          {live.map((l) => (
            <li key={l.id} className="py-2.5">
              <div className="flex items-start gap-3">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={l.done}
                  aria-label={`${l.done ? "取消" : "标记"}已参加或已看回放：${l.title}`}
                  onClick={() => onToggle(l)}
                  className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border text-sm transition-colors ${
                    l.done
                      ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                      : "border-[var(--border)] bg-[var(--surface)] text-transparent"
                  }`}
                >
                  ✓
                </button>
                <div className="min-w-0 flex-1">
                  <p
                    className={`text-sm leading-snug ${
                      l.done ? "text-[var(--dim)] line-through" : "text-[var(--text)]"
                    }`}
                  >
                    {l.title}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--dim)]">
                    {l.liveDate
                      ? `${fmtDay(l.liveDate)} ${l.liveTime ?? ""} 开播`
                      : "日期未显示 · 已有回放"}
                    {nextLive && l.id === nextLive.id && " · 下一节直播"}
                    {l.noHandout && " · 无讲义（已核对）"}
                  </p>
                  {l.note && (
                    <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
                      {l.note}
                    </p>
                  )}
                  {l.videoUrl && (
                    <p className="mt-1">
                      <a
                        href={l.videoUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`${l.liveDate && l.liveDate >= today ? "进入直播间" : "看回放"}：${l.title}`}
                        className="text-xs font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                      >
                        {l.liveDate && l.liveDate >= today ? "▶ 进入直播间" : "▶ 看回放"}
                      </a>
                    </p>
                  )}
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${
                    l.liveDate && l.liveDate >= today
                      ? "bg-[var(--accent)] font-medium text-white"
                      : "border border-[var(--border)] text-[var(--dim)]"
                  }`}
                >
                  {liveChip(l)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      </div>




      {/* ---------- 录播学习计划 ---------- */}
      <h3 className="mt-5 text-sm font-semibold text-[var(--accent-ink)]">
        录播学习计划 · 按阶段嵌入现有 24 周计划
      </h3>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        录播共 {recorded.length} 节，总时长约{" "}
        {minutesLabel(Math.floor(recordedSec / 60))}
        ，按阶段嵌入 24 周计划，直接占用每周的精讲时段。下面的勾选是你的学习进度记录，从未完成部分接着推进即可。
      </p>
      {COURSE_STAGES.map((stage) => {
        const groups = groupsByStage.get(stage.name) ?? [];
        if (groups.length === 0) return null;
        const stageLessons = groups.flatMap((g) => g.items);
        const stageSec = stageLessons.reduce((s, l) => s + l.durationSec, 0);
        const stageDone = stageLessons.filter((l) => l.done).length;
        return (
          <div key={stage.name} className="mt-4">
            <h4 className="flex flex-wrap items-baseline gap-x-2">
              <span className="serif-display text-base font-bold text-[var(--accent-ink)]">
                {stage.name}
              </span>
              <span className="text-xs text-[var(--dim)]">{stage.range}</span>
              <span className="text-xs text-[var(--dim)]">
                {stageLessons.length} 节 · 约 {minutesLabel(Math.floor(stageSec / 60))} ·
                已看 {stageDone} 节
              </span>
            </h4>
            <p className="mt-0.5 text-xs text-[var(--dim)]">{stage.desc}</p>
            <div className="mt-2 space-y-2">
              {groups.map((g) => {
                const gSec = g.items.reduce((s, l) => s + l.durationSec, 0);
                const gDone = g.items.filter((l) => l.done).length;
                const groupKey = `${stage.name}|${g.key}`;
                const groupOpen = openGroups.has(groupKey);
                return (
                  <details
                    key={g.key}
                    open={groupOpen}
                    onToggle={(e) =>
                      handleGroupToggle(groupKey, e.currentTarget.open)
                    }
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4"
                  >
                    <summary className="cursor-pointer py-3 text-sm font-medium">
                      {g.chapter}
                      {g.elective && (
                        <span className="ml-2 rounded-full border border-[var(--amber)] px-2 py-0.5 text-xs font-normal text-[var(--amber)]">
                          选修
                        </span>
                      )}
                      <span className="ml-2 font-normal text-[var(--dim)]">
                        {g.items.length} 节 · {minutesLabel(Math.floor(gSec / 60))}
                        {gDone > 0 && ` · 已看 ${gDone}`}
                      </span>
                    </summary>
                    {groupOpen && (
                      <>
                        {g.note && (
                          <p className="pb-1 text-xs leading-relaxed text-[var(--dim)]">
                            {g.note}
                          </p>
                        )}
                        <ul className="divide-y divide-[var(--border)] pb-1.5">
                          {g.items.map((l) => (
                            <CourseCheckRow
                              key={l.id}
                              lesson={l}
                              right={fmtClock(l.durationSec)}
                              checkLabel="已看"
                              onToggle={onToggle}
                              files={filesByLesson.get(l.id)}
                              onPreviewFile={setPreviewCourseFile}
                              onUploadFile={isAdmin ? handleUploadFile : undefined}
                              onDeleteFile={isAdmin ? handleDeleteFile : undefined}
                              uploadPct={uploadPct[l.id]}
                              uploadError={uploadErr[l.id]}
                            />
                          ))}
                        </ul>
                      </>
                    )}
                  </details>
                );
              })}
            </div>
          </div>
        );
      })}
      {error && <p className="mt-2 text-xs text-[var(--seal)]">{error}</p>}

      {/* ---------- 资料索引 ---------- */}
      <h3 className="mt-5 text-sm font-semibold text-[var(--accent-ink)]">资料索引</h3>
      <div className="mt-2 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <div>
          <p className="text-sm font-medium">逐节讲义（PDF）</p>
          <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">
            讲义与资料挂在对应节次下可直接打开；管理员可在每节课下方上传视频与 PDF 资料，大文件自动分片上传。
          </p>
          {files.length > 0 && (
            <details
              className="mt-2"
              onToggle={(e) => setHandoutListOpen(e.currentTarget.open)}
            >
              <summary className="cursor-pointer py-1 text-sm font-medium text-[var(--accent-ink)]">
                全部讲义清单（共 {files.length} 份）
              </summary>
              {handoutListOpen && (
              <ul className="mt-1 space-y-1.5">
                {files.map((f) => (
                  <li key={f.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    <span className="min-w-0">
                      {f.title}
                      <span className="ml-2 text-xs text-[var(--dim)]">
                        {f.lessonTitle} · {formatBytes(f.sizeBytes)}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setPreviewCourseFile(f)}
                      aria-label={`打开讲义：${f.title}`}
                      className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--accent-ink)]"
                    >
                      打开
                    </button>
                  </li>
                ))}
              </ul>
              )}
            </details>
          )}
        </div>
        <div className="border-t border-[var(--border)] pt-3">
          <p className="text-sm font-medium">全套资料（商家口径）</p>
          <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">
            {isAdmin ? (
              <>
                课程介绍称含课程讲义、线上题库、全套讲义、真题、论文模板、思维导图；播放页「购买须知」写明购买成功后添加助教领取全套资料。本空间只做索引，不搬运付费讲义文件本身。
              </>
            ) : (
              <>课程介绍称含课程讲义、线上题库、全套讲义、真题、论文模板、思维导图。</>
            )}
          </p>
        </div>
      </div>

      {previewCourseFile && (
        <CourseFileModal
          file={previewCourseFile}
          onClose={() => setPreviewCourseFile(null)}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------

function CourseFileModal({
  file,
  onClose,
}: {
  file: CourseFile;
  onClose: () => void;
}) {
  const isAdmin = useIsAdmin();
  const urlState = useFreshFileUrl("course", file.id);
  const url = urlState.state.status === "ready" ? urlState.state.url : null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`${file.mimeType.startsWith("video/") ? "播放视频" : "预览讲义"}：${file.title}`}
    >
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-[var(--surface)] sm:rounded-2xl">
        <div className="flex items-start gap-3 border-b border-[var(--border)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{file.title}</p>
            <p className="mt-0.5 truncate text-xs text-[var(--dim)]">
              {file.fileName} · {file.lessonTitle} · {formatBytes(file.sizeBytes)}
            </p>
            {isAdmin && file.note && (
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{file.note}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭预览"
            className="shrink-0 rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
          >
            关闭
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg)] p-3">
          <FileUrlGate state={urlState.state} onReload={urlState.reload} />
          {url &&
            (file.mimeType === "application/pdf" ? (
              <PdfPreview
                url={url}
                title={file.title}
                fileName={file.fileName}
                sizeBytes={file.sizeBytes}
                reloadToken={urlState.token}
                onReload={urlState.reload}
              />
            ) : file.mimeType.startsWith("video/") ? (
              <video
                src={url}
                controls
                playsInline
                className="w-full rounded-lg bg-black"
                aria-label={`播放视频：${file.title}`}
              />
            ) : (
              <p className="py-10 text-center text-sm text-[var(--dim)]">
                此类型暂不支持在线预览，请下载后打开。
              </p>
            ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-3">
          <FileUrlFooter
            state={urlState.state}
            fileName={file.fileName}
            onReload={urlState.reload}
          />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function StudyLogSection({
  logs,
  today,
}: {
  logs: State["logs"];
  today: string;
}) {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["state"] });
  const [date, setDate] = useState(today);
  const [minutes, setMinutes] = useState("60");
  const [subject, setSubject] = useState<(typeof SUBJECTS)[number]>("综合知识");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  const add = useMutation({
    mutationFn: async () =>
      await api.addStudyLog({
        date,
        minutes: Number(minutes),
        subject,
        note: note.trim(),
      }),
    onSuccess: () => {
      setNote("");
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "保存失败"),
  });
  const del = useMutation({
    mutationFn: async (id: number) => await api.deleteStudyLog({ id }),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "删除失败"),
  });

  return (
    <section className="mt-8">
      <h2 className="serif-display text-lg font-bold">学习记录</h2>
      <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
            日期
            <input
              type="date"
              aria-label="学习日期"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
            分钟
            <input
              {...FIELDS.addStudyLog.minutes}
              type="number"
              inputMode="numeric"
              aria-label="学习分钟数"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
              className="w-20 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
            科目
            <select
              aria-label="学习科目"
              value={subject}
              onChange={(e) => setSubject(e.target.value as (typeof SUBJECTS)[number])}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            >
              {SUBJECTS.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </label>
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
            备注
            <input
              {...FIELDS.addStudyLog.note}
              type="text"
              aria-label="学习备注"
              placeholder="学了什么、卡在哪里"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          <button
            type="button"
            disabled={add.isPending}
            onClick={() => {
              const m = Number(minutes);
              if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                setError("请选择日期");
                return;
              }
              if (!Number.isFinite(m) || m < 5 || m > 720) {
                setError("分钟数请填 5–720 之间的整数");
                return;
              }
              setError("");
              add.mutate();
            }}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white disabled:opacity-50"
          >
            记一笔
          </button>
        </div>
        {error && <p className="mt-2 text-xs text-[var(--seal)]">{error}</p>}
        {logs.length === 0 ? (
          <p className="mt-3 border-t border-[var(--border)] pt-3 text-sm text-[var(--dim)]">
            还没有记录。学完一段就记一笔，总时长会汇总到上方进度里。
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--border)] border-t border-[var(--border)]">
            {logs.slice(0, 12).map((l) => (
              <li key={l.id} className="flex items-center gap-3 py-2 text-sm">
                <span className="shrink-0 text-[var(--dim)]">{fmtDay(l.date)}</span>
                <span className="shrink-0 font-medium">{minutesLabel(l.minutes)}</span>
                <span className="shrink-0 rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
                  {l.subject}
                </span>
                <span className="min-w-0 flex-1 truncate text-[var(--dim)]">{l.note}</span>
                <button
                  type="button"
                  aria-label={`删除 ${fmtDay(l.date)} 的学习记录`}
                  onClick={() => del.mutate(l.id)}
                  className="shrink-0 px-1 text-[var(--dim)]"
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------

function FilePreviewModal({
  file,
  onClose,
  onDelete,
  deleting = false,
}: {
  file: PaperFile;
  onClose: () => void;
  onDelete?: (f: PaperFile) => void;
  deleting?: boolean;
}) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const urlState = useFreshFileUrl("paper", file.id);
  const url = urlState.state.status === "ready" ? urlState.state.url : null;

  useEffect(() => {
    setConfirmDelete(false);
    setTextContent(null);
    setTextError("");
    if (!isTextFile(file) || !url) return;
    let cancelled = false;
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error("读取失败");
        return r.text();
      })
      .then((t) => {
        if (!cancelled) setTextContent(t.slice(0, 200000));
      })
      .catch(() => {
        if (!cancelled) setTextError("文本预览失败，可直接下载查看");
      });
    return () => {
      cancelled = true;
    };
  }, [file, url]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`预览文件：${file.title}`}
    >
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-[var(--surface)] sm:rounded-2xl">
        <div className="flex items-start gap-3 border-b border-[var(--border)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{file.title}</p>
            <p className="mt-0.5 truncate text-xs text-[var(--dim)]">
              {file.fileName} · {file.paperLabel ?? "未归档场次"} · {file.category} ·{" "}
              {formatBytes(file.sizeBytes)}
            </p>
            {file.note && (
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{file.note}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭预览"
            className="shrink-0 rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm"
          >
            关闭
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg)] p-3">
          <FileUrlGate state={urlState.state} onReload={urlState.reload} />
          {url &&
            (isPdfFile(file) ? (
              <PdfPreview
                url={url}
                title={file.title}
                fileName={file.fileName}
                sizeBytes={file.sizeBytes}
                reloadToken={urlState.token}
                onReload={urlState.reload}
              />
            ) : isImageFile(file) ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={url}
                alt={file.title}
                className="mx-auto max-h-[70vh] w-auto max-w-full rounded-lg object-contain"
              />
            ) : isTextFile(file) ? (
            textError ? (
              <p className="py-8 text-center text-sm text-[var(--dim)]">{textError}</p>
            ) : textContent == null ? (
              <p className="py-8 text-center text-sm text-[var(--dim)]">正在加载文本…</p>
            ) : (
              <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed">
                {textContent}
              </pre>
            )
            ) : (
              <div className="py-10 text-center">
                <p className="text-sm text-[var(--dim)]">
                  此类型（{fileKindLabel(file)}）暂不支持在线预览，请下载后打开。
                </p>
              </div>
            ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-4 py-3">
          <FileUrlFooter
            state={urlState.state}
            fileName={file.fileName}
            onReload={urlState.reload}
          />
          <span className="flex-1" />
          {onDelete &&
            (!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="px-2 py-2 text-sm text-[var(--seal)]"
              >
                删除文件
              </button>
            ) : (
              <>
                <span className="text-xs text-[var(--seal)]">确认删除这份文件？</span>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => onDelete(file)}
                  className="rounded-lg bg-[var(--seal)] px-3 py-2 text-sm text-white disabled:opacity-50"
                >
                  {deleting ? "删除中…" : "确认删除"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-2 py-2 text-sm text-[var(--dim)]"
                >
                  取消
                </button>
              </>
            ))}
        </div>
      </div>
    </div>
  );
}

function PapersSection({
  papers,
  paperFiles,
}: {
  papers: State["papers"];
  paperFiles: State["paperFiles"];
}) {
  const queryClient = useQueryClient();
  const isAdmin = useIsAdmin();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["state"] });
  const [error, setError] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("全部");
  const [sessionFilter, setSessionFilter] = useState<string>("全部场次");
  const [previewFile, setPreviewFile] = useState<PaperFile | null>(null);

  // Upload form state
  const [uploadSessionId, setUploadSessionId] = useState<string>("");
  const [uploadCategory, setUploadCategory] =
    useState<(typeof PAPER_FILE_CATEGORIES)[number]>("真题试卷");
  const [uploadTitle, setUploadTitle] = useState("");
  const [uploadNote, setUploadNote] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadAnchorRef = useRef<HTMLDivElement>(null);

  const save = useMutation({
    mutationFn: async (args: {
      id: number;
      status: Paper["status"];
      scoreZonghe: number | null;
      scoreAnli: number | null;
      scoreLunwen: number | null;
    }) => await api.updatePaperSession(args),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "保存失败"),
  });

  const upload = useMutation({
    mutationFn: async () => {
      if (!selectedFile) throw new Error("请先选择文件");
      const { dataBase64, mimeType } = await fileToBase64(selectedFile);
      const title =
        uploadTitle.trim() ||
        selectedFile.name.replace(/\.[^.]+$/, "") ||
        selectedFile.name;
      return await api.uploadPaperFile({
        paperSessionId: uploadSessionId ? Number(uploadSessionId) : null,
        title,
        fileName: selectedFile.name,
        mimeType: mimeType || selectedFile.type || "application/octet-stream",
        category: uploadCategory,
        note: uploadNote.trim(),
        dataBase64,
      });
    },
    onSuccess: () => {
      setSelectedFile(null);
      setUploadTitle("");
      setUploadNote("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      invalidate();
    },
    onError: (e) =>
      setUploadError(e instanceof Error ? e.message : "上传失败，请重试"),
  });

  const delFile = useMutation({
    mutationFn: async (id: number) => await api.deletePaperFile({ id }),
    onSuccess: () => {
      setPreviewFile(null);
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "删除失败"),
  });

  const [importResult, setImportResult] = useState("");
  const importMissing = useMutation({
    mutationFn: async () => await api.importMissingPaperFiles({}),
    onSuccess: (r) => {
      const parts = [`新增 ${r.imported.length} 份，库内共 ${r.totalFiles} 份`];
      if (r.skipped.length > 0)
        parts.push(`已存在跳过 ${r.skipped.length} 份`);
      if (r.failed.length > 0)
        parts.push(`失败 ${r.failed.length} 份：${r.failed.join("；")}`);
      setImportResult(parts.join("；"));
      invalidate();
    },
    onError: (e) =>
      setImportResult(e instanceof Error ? e.message : "导入失败，请重试"),
  });

  const reviewed = papers.filter((p) => p.status === "reviewed").length;
  const done = papers.filter((p) => p.status !== "not_started").length;
  const totalBytes = paperFiles.reduce((s, f) => s + f.sizeBytes, 0);

  const filesBySession = useMemo(() => {
    const map = new Map<number, PaperFile[]>();
    for (const f of paperFiles) {
      if (f.paperSessionId == null) continue;
      const arr = map.get(f.paperSessionId) ?? [];
      arr.push(f);
      map.set(f.paperSessionId, arr);
    }
    return map;
  }, [paperFiles]);

  const filteredFiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return paperFiles.filter((f) => {
      if (categoryFilter !== "全部" && f.category !== categoryFilter) return false;
      if (sessionFilter !== "全部场次") {
        if (sessionFilter === "unfiled") {
          if (f.paperSessionId != null) return false;
        } else if (f.paperSessionId !== Number(sessionFilter)) return false;
      }
      if (!q) return true;
      return (
        f.title.toLowerCase().includes(q) ||
        f.fileName.toLowerCase().includes(q) ||
        (f.paperLabel ?? "").toLowerCase().includes(q) ||
        f.note.toLowerCase().includes(q)
      );
    });
  }, [paperFiles, search, categoryFilter, sessionFilter]);

  const handleQuickUpload = (paper: Paper) => {
    setUploadSessionId(String(paper.id));
    uploadAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    // Focus file picker shortly after scroll
    setTimeout(() => fileInputRef.current?.focus(), 350);
  };

  return (
    <section className="mt-8">
      <h2 className="serif-display text-lg font-bold">历年真题 · 文件资料库</h2>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        共 {papers.length} 个场次：已做 {done} 套、已复盘 {reviewed} 套；资料库已存{" "}
        {paperFiles.length} 份文件（{formatBytes(totalBytes)}）。每个场次原有的「真题及解析 / 在线做题」链接保留不变，文件存到对应场次下，可在线预览、下载。官方不公布标准答案，解析均为第三方整理，对照时以教材为准。
      </p>

      {/* ---------- Backfill missing sessions (admin only) ---------- */}
      {isAdmin && (
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-52 flex-1">
              <p className="text-sm font-semibold">补齐缺失年份文件</p>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
                从 GitHub 开源资料库（huoxudong125）补 2009–2014 年分科 PDF 与
                2019–2023 年真题 PDF；2024 上半年–2026 下半年只有网页回忆版的场次，抓取正文存为
                Markdown 入库。已有的文件自动跳过，不会产生副本。
              </p>
            </div>
            <button
              type="button"
              aria-label="补齐缺失年份文件"
              disabled={importMissing.isPending}
              onClick={() => {
                setImportResult("");
                importMissing.mutate();
              }}
              className="rounded-md bg-[var(--accent)] px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            >
              {importMissing.isPending ? "导入中…（文件较多，请稍候）" : "一键补齐"}
            </button>
          </div>
          {importResult && (
            <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
              {importResult}
            </p>
          )}
        </div>
      )}

      {/* ---------- Upload (admin only) ---------- */}
      {isAdmin && (
        <div
          ref={uploadAnchorRef}
          className="mt-3 rounded-xl border border-dashed border-[var(--accent)] bg-[var(--surface)] p-4"
        >
          <p className="text-sm font-semibold">上传文件到资料库</p>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            支持 PDF、图片、Word、文本、压缩包等，单个文件不超过 20 MB。从 GitHub 资料库或题库下载的真题 PDF 可直接传进来，按场次归档后随时打开。
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              归档场次
              <select
                aria-label="文件归档场次"
                value={uploadSessionId}
                onChange={(e) => setUploadSessionId(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              >
                <option value="">未归档（通用资料）</option>
                {papers.map((p) => (
                  <option key={p.id} value={String(p.id)}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
              文件类别
              <select
                aria-label="文件类别"
                value={uploadCategory}
                onChange={(e) =>
                  setUploadCategory(
                    e.target.value as (typeof PAPER_FILE_CATEGORIES)[number],
                  )
                }
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              >
                {PAPER_FILE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              标题（可空，默认用文件名）
              <input
                {...FIELDS.uploadPaperFile.title}
                type="text"
                aria-label="文件标题"
                placeholder="如：2025上半年 综合知识真题"
                value={uploadTitle}
                onChange={(e) => setUploadTitle(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="flex min-w-52 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              选择文件
              <input
                ref={fileInputRef}
                type="file"
                aria-label="选择要上传的文件"
                onChange={(e) => {
                  setUploadError("");
                  setSelectedFile(e.target.files?.[0] ?? null);
                }}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)] file:mr-2 file:rounded file:border-0 file:bg-[var(--space-surface-alt)] file:px-2 file:py-1 file:text-xs"
              />
            </label>
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              备注（可空）
              <input
                {...FIELDS.uploadPaperFile.note}
                type="text"
                aria-label="文件备注"
                placeholder="来源、版本说明…"
                value={uploadNote}
                onChange={(e) => setUploadNote(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
            <button
              type="button"
              disabled={upload.isPending || !selectedFile}
              onClick={() => {
                if (!selectedFile) {
                  setUploadError("请先选择文件");
                  return;
                }
                if (selectedFile.size > 20 * 1024 * 1024) {
                  setUploadError("文件超过 20 MB，请压缩或拆分后重试");
                  return;
                }
                if (selectedFile.size === 0) {
                  setUploadError("文件为空，请重新选择");
                  return;
                }
                setUploadError("");
                upload.mutate();
              }}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white disabled:opacity-50"
            >
              {upload.isPending ? "上传中…" : "上传保存"}
            </button>
          </div>
          {selectedFile && (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              已选：{selectedFile.name}（{formatBytes(selectedFile.size)}）
              {uploadSessionId
                ? ` → ${papers.find((p) => String(p.id) === uploadSessionId)?.label ?? ""}`
                : " → 未归档"}
              {" · "}
              {uploadCategory}
            </p>
          )}
          {uploadError && <p className="mt-1.5 text-xs text-[var(--seal)]">{uploadError}</p>}
          {upload.isSuccess && !selectedFile && (
            <p className="mt-1.5 text-xs text-[var(--accent)]">已保存到资料库，在下方文件列表和对应场次里都能打开。</p>
          )}
        </div>
      )}

      {/* ---------- File library toolbar + list ---------- */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <label className="flex min-w-44 flex-1 items-center gap-2 text-xs text-[var(--dim)]">
          <span className="sr-only">搜索文件</span>
          <input
            type="search"
            aria-label="搜索文件"
            placeholder="搜索文件名、标题、场次…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)]"
          />
        </label>
        <select
          aria-label="按类别筛选文件"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
        >
          <option value="全部">全部类别</option>
          {PAPER_FILE_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select
          aria-label="按场次筛选文件"
          value={sessionFilter}
          onChange={(e) => setSessionFilter(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
        >
          <option value="全部场次">全部场次</option>
          <option value="unfiled">未归档</option>
          {papers.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.label}
            </option>
          ))}
        </select>
      </div>

      <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2">
        <p className="py-1 text-xs font-medium text-[var(--dim)]">
          文件列表 · {filteredFiles.length} / {paperFiles.length} 份
        </p>
        {paperFiles.length === 0 ? (
          <p className="py-4 text-sm leading-relaxed text-[var(--dim)]">
            {isAdmin
              ? "资料库还是空的。用上方上传区把第一份文件存进来——比如从场次里的「真题及解析」链接下载 2025 年真题 PDF，再归档到对应场次，之后就能在这里直接预览和下载，不必每次再去外站找。"
              : "资料库还是空的，管理员上传文件后会显示在这里。"}
          </p>
        ) : filteredFiles.length === 0 ? (
          <p className="py-4 text-sm text-[var(--dim)]">没有符合筛选条件的文件，换个关键词或清除筛选试试。</p>
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {filteredFiles.map((f) => (
              <li key={f.id} className="flex items-center gap-3 py-2.5">
                <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-[var(--space-surface-alt)] text-[10px] font-bold text-[var(--accent-ink)]">
                  {fileKindLabel(f)}
                </span>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => setPreviewFile(f)}
                    className="block max-w-full truncate text-left text-sm font-medium hover:underline"
                  >
                    {f.title}
                  </button>
                  <p className="mt-0.5 truncate text-xs text-[var(--dim)]">
                    {f.paperLabel ?? "未归档"} · {f.category} · {formatBytes(f.sizeBytes)} ·{" "}
                    {new Date(f.createdAt).toLocaleDateString("zh-CN", {
                      timeZone: "Asia/Shanghai",
                      month: "numeric",
                      day: "numeric",
                    })}
                    {f.note ? ` · ${f.note}` : ""}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewFile(f)}
                  className="shrink-0 rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-xs"
                >
                  预览
                </button>
                <PaperDownloadButton file={f} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* ---------- Sessions (links + progress preserved) ---------- */}
      <h3 className="mt-5 text-sm font-semibold text-[var(--accent-ink)]">
        场次索引 · 外部链接与做题进度
      </h3>
      <p className="mt-0.5 text-xs text-[var(--dim)]">
        每个场次保留开源资料库的真题解析链接和在线做题入口；已上传的文件会列在对应场次下面。
      </p>
      <div className="mt-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-1">
        <ul>
          {papers.map((p) => (
            <PaperRow
              key={p.id}
              paper={p}
              files={filesBySession.get(p.id) ?? []}
              saving={save.isPending}
              onPreviewFile={(f) => setPreviewFile(f)}
              onQuickUpload={isAdmin ? handleQuickUpload : undefined}
              onSave={(paper, patch) => {
                setError("");
                save.mutate({ id: paper.id, ...patch });
              }}
            />
          ))}
        </ul>
      </div>
      {paperFiles.some((f) => f.paperSessionId == null) && (
        <p className="mt-2 text-xs text-[var(--dim)]">
          另有 {paperFiles.filter((f) => f.paperSessionId == null).length} 份未归档文件，在上方文件列表选「未归档」可筛出。
        </p>
      )}
      {error && <p className="mt-1.5 text-xs text-[var(--seal)]">{error}</p>}

      {previewFile && (
        <FilePreviewModal
          file={previewFile}
          onClose={() => setPreviewFile(null)}
          deleting={delFile.isPending}
          onDelete={isAdmin ? (f) => delFile.mutate(f.id) : undefined}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------

function ResourcesSection({ resources }: { resources: State["resources"] }) {
  const queryClient = useQueryClient();
  const isAdmin = useIsAdmin();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["state"] });
  const [title, setTitle] = useState("");
  const [category, setCategory] =
    useState<(typeof RESOURCE_CATEGORIES)[number]>("课程");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  const add = useMutation({
    mutationFn: async () =>
      await api.addResource({
        title: title.trim(),
        category,
        url: url.trim(),
        note: note.trim(),
      }),
    onSuccess: () => {
      setTitle("");
      setUrl("");
      setNote("");
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "保存失败"),
  });
  const del = useMutation({
    mutationFn: async (id: number) => await api.deleteResource({ id }),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "删除失败"),
  });

  return (
    <section className="mt-8">
      <h2 className="serif-display text-lg font-bold">课程与资料</h2>
      <div className="mt-2 space-y-4">
        {RESOURCE_CATEGORIES.map((cat) => {
          const items = resources.filter((r) => r.category === cat);
          if (items.length === 0) return null;
          return (
            <div key={cat}>
              <h3 className="text-sm font-semibold text-[var(--accent-ink)]">{cat}</h3>
              <ul className="mt-1.5 divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4">
                {items.map((r) => (
                  <li key={r.id} className="flex items-start gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      {r.url ? (
                        <a
                          href={r.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sm font-medium text-[var(--accent)] underline-offset-2 hover:underline"
                        >
                          {r.title}
                        </a>
                      ) : (
                        <span className="text-sm font-medium">{r.title}</span>
                      )}
                      {r.note && (
                        <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">{r.note}</p>
                      )}
                    </div>
                    {isAdmin && (
                      <button
                        type="button"
                        aria-label={`删除资料：${r.title}`}
                        onClick={() => del.mutate(r.id)}
                        className="shrink-0 px-1 text-[var(--dim)]"
                      >
                        ✕
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>

      {isAdmin && (
        <div className="mt-4 rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] p-4">
          <p className="text-sm font-medium">添加自己的资料</p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              名称
              <input
                {...FIELDS.addResource.title}
                type="text"
                aria-label="资料名称"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
              类别
              <select
                aria-label="资料类别"
                value={category}
                onChange={(e) =>
                  setCategory(e.target.value as (typeof RESOURCE_CATEGORIES)[number])
                }
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              >
                {RESOURCE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              链接（可空）
              <input
                {...FIELDS.addResource.url}
                type="url"
                aria-label="资料链接"
                placeholder="https://"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
            <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-[var(--dim)]">
              备注
              <input
                {...FIELDS.addResource.note}
                type="text"
                aria-label="资料备注"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
            <button
              type="button"
              disabled={add.isPending}
              onClick={() => {
                if (!title.trim()) {
                  setError("先填资料名称");
                  return;
                }
                if (url.trim() && !/^https?:\/\//.test(url.trim())) {
                  setError("链接需以 http:// 或 https:// 开头");
                  return;
                }
                setError("");
                add.mutate();
              }}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white disabled:opacity-50"
            >
              添加
            </button>
          </div>
          {error && <p className="mt-2 text-xs text-[var(--seal)]">{error}</p>}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------

function MaterialsSection({ materials }: { materials: State["materials"] }) {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["state"] });
  const [kind, setKind] = useState<"project" | "essay">("project");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [background, setBackground] = useState("");
  const [techStack, setTechStack] = useState("");
  const [points, setPoints] = useState("");
  const [score, setScore] = useState("");
  const [error, setError] = useState("");

  const resetForm = () => {
    setEditingId(null);
    setTitle("");
    setBackground("");
    setTechStack("");
    setPoints("");
    setScore("");
  };

  const startEdit = (m: Material) => {
    setEditingId(m.id);
    setKind(m.kind);
    setTitle(m.title);
    setBackground(m.background);
    setTechStack(m.techStack);
    setPoints(m.points);
    setScore(m.score?.toString() ?? "");
  };

  const add = useMutation({
    mutationFn: async () =>
      await api.addMaterial({
        kind,
        title: title.trim(),
        background: background.trim(),
        techStack: techStack.trim(),
        points: points.trim(),
        score: score.trim() === "" ? null : Number(score),
      }),
    onSuccess: () => {
      resetForm();
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "保存失败"),
  });
  const update = useMutation({
    mutationFn: async () =>
      await api.updateMaterial({
        id: editingId ?? 0,
        title: title.trim(),
        background: background.trim(),
        techStack: techStack.trim(),
        points: points.trim(),
        score: score.trim() === "" ? null : Number(score),
      }),
    onSuccess: () => {
      resetForm();
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "保存失败"),
  });
  const del = useMutation({
    mutationFn: async (id: number) => await api.deleteMaterial({ id }),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "删除失败"),
  });

  const projects = materials.filter((m) => m.kind === "project");
  const essays = materials.filter((m) => m.kind === "essay");

  const renderCard = (m: Material) => (
    <li key={m.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-sm font-semibold">{m.title}</p>
        {m.kind === "essay" && m.score != null && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
              m.score >= 45
                ? "bg-[var(--accent)] text-white"
                : "bg-[var(--seal)] text-white"
            }`}
          >
            自评 {m.score} 分
          </span>
        )}
        <button
          type="button"
          onClick={() => startEdit(m)}
          className="shrink-0 text-xs text-[var(--accent)] underline underline-offset-2"
        >
          编辑
        </button>
        <button
          type="button"
          aria-label={`删除：${m.title}`}
          onClick={() => del.mutate(m.id)}
          className="shrink-0 px-0.5 text-[var(--dim)]"
        >
          ✕
        </button>
      </div>
      {m.background && (
        <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-[var(--dim)]">
          {m.background}
        </p>
      )}
      {m.techStack && (
        <p className="mt-1 text-xs text-[var(--dim)]">技术栈：{m.techStack}</p>
      )}
      {m.points && (
        <p className="mt-1.5 whitespace-pre-wrap border-t border-[var(--border)] pt-1.5 text-sm leading-relaxed">
          {m.points}
        </p>
      )}
    </li>
  );

  return (
    <section id="materials-section" className="mt-8 scroll-mt-4">
      <h2 className="serif-display text-lg font-bold">论文素材</h2>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        论文最容易翻车：提前把你真实做过的 1–2 个项目写成素材卡（背景、规模、你的职责、架构决策），高频题目都往这两个项目上靠；每次限时练笔后把题目、自评和复盘记下来。
      </p>

      <h3 className="mt-4 text-sm font-semibold text-[var(--accent-ink)]">项目素材</h3>
      {projects.length === 0 ? (
        <p className="mt-1.5 text-sm text-[var(--dim)]">还没有项目素材，用下方表单添加第一个。</p>
      ) : (
        <ul className="mt-1.5 space-y-2">{projects.map(renderCard)}</ul>
      )}

      <h3 className="mt-4 text-sm font-semibold text-[var(--accent-ink)]">练笔记录</h3>
      {essays.length === 0 ? (
        <p className="mt-1.5 text-sm text-[var(--dim)]">还没有练笔记录。论文期（第 17 周起）每周至少限时写 1 篇。</p>
      ) : (
        <ul className="mt-1.5 space-y-2">{essays.map(renderCard)}</ul>
      )}

      <div className="mt-4 rounded-xl border border-dashed border-[var(--border)] bg-[var(--surface)] p-4">
        <p className="text-sm font-medium">{editingId ? "编辑素材" : "添加素材"}</p>
        <div className="mt-2 flex gap-2" role="radiogroup" aria-label="素材类型">
          {(
            [
              ["project", "项目素材"],
              ["essay", "练笔记录"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={kind === k}
              disabled={editingId != null}
              onClick={() => setKind(k)}
              className={`rounded-full px-3 py-1.5 text-sm ${
                kind === k
                  ? "bg-[var(--accent)] text-white"
                  : "border border-[var(--border)] text-[var(--dim)]"
              } disabled:opacity-50`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="mt-3 space-y-2">
          <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
            {kind === "project" ? "项目名称" : "论文题目"}
            <input
              {...FIELDS.addMaterial.title}
              type="text"
              aria-label={kind === "project" ? "项目名称" : "论文题目"}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
            {kind === "project"
              ? "项目背景（业务、规模、用户量、你在项目中的职责）"
              : "提纲 / 摘要要点"}
            <textarea
              {...FIELDS.addMaterial.background}
              aria-label={kind === "project" ? "项目背景" : "提纲摘要"}
              rows={3}
              value={background}
              onChange={(e) => setBackground(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          {kind === "project" && (
            <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
              技术栈
              <input
                {...FIELDS.addMaterial.techStack}
                type="text"
                aria-label="技术栈"
                value={techStack}
                onChange={(e) => setTechStack(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
          )}
          <label className="flex flex-col gap-1 text-xs text-[var(--dim)]">
            {kind === "project"
              ? "架构要点（架构风格、质量属性取舍、关键技术决策——论文的论据）"
              : "复盘要点（超时了吗、论据够不够、哪里扣分）"}
            <textarea
              {...FIELDS.addMaterial.points}
              aria-label={kind === "project" ? "架构要点" : "复盘要点"}
              rows={3}
              value={points}
              onChange={(e) => setPoints(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            />
          </label>
          {kind === "essay" && (
            <label className="flex w-32 flex-col gap-1 text-xs text-[var(--dim)]">
              自评分（0–75）
              <input
                {...FIELDS.addMaterial.score}
                type="number"
                inputMode="numeric"
                aria-label="论文自评分"
                value={score}
                onChange={(e) => setScore(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
          )}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            disabled={add.isPending || update.isPending}
            onClick={() => {
              if (!title.trim()) {
                setError(kind === "project" ? "先填项目名称" : "先填论文题目");
                return;
              }
              if (score.trim() !== "") {
                const n = Number(score);
                if (!Number.isFinite(n) || n < 0 || n > 75) {
                  setError("自评分请填 0–75");
                  return;
                }
              }
              setError("");
              if (editingId) update.mutate();
              else add.mutate();
            }}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white disabled:opacity-50"
          >
            {editingId ? "保存修改" : "添加"}
          </button>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="text-sm text-[var(--dim)]"
            >
              取消编辑
            </button>
          )}
        </div>
        {error && <p className="mt-2 text-xs text-[var(--seal)]">{error}</p>}
      </div>
    </section>
  );
}
