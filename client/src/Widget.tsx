// Widget: glanceable countdown to the expected exam date, current phase,
// and today's plan progress. Reads the same getState action as the app.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { widgetId, widgetSize } from "./spaceTarget";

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

function daysBetween(a: string, b: string): number {
  const pa = a.split("-").map(Number);
  const pb = b.split("-").map(Number);
  const ms =
    Date.UTC(pb[0] ?? 1970, (pb[1] ?? 1) - 1, pb[2] ?? 1) -
    Date.UTC(pa[0] ?? 1970, (pa[1] ?? 1) - 1, pa[2] ?? 1);
  return Math.round(ms / 86400000);
}

const PHASE_NAMES = ["", "基础期", "案例期", "论文期", "冲刺期"];

export function Widget() {
  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
  });
  const data = state.data;
  const today = todayStr();

  let daysLeft: number | null = null;
  let phaseLabel = "";
  let todayDone = 0;
  let todayTotal = 0;
  if (data) {
    daysLeft = daysBetween(today, data.examDate);
    const todayTasks = data.tasks.filter((t) => t.dueDate === today);
    todayTotal = todayTasks.length;
    todayDone = todayTasks.filter((t) => t.done).length;
    const current = data.tasks.find(
      (t) => today >= t.weekStart && daysBetween(t.weekStart, today) <= 6,
    );
    if (current) {
      phaseLabel = `${PHASE_NAMES[current.phase] ?? ""} · 第 ${current.weekIndex} 周`;
    } else if (today < data.planStart) {
      phaseLabel = "计划尚未开始";
    }
  }

  const large = widgetSize === "large";

  return (
    <div
      className="flex h-screen w-screen flex-col justify-center bg-[var(--bg)] p-4 text-[var(--text)]"
      data-widget={widgetId ?? "default"}
      data-widget-size={widgetSize ?? "small"}
    >
      <p className="text-[11px] tracking-widest text-[var(--dim)]">
        系统架构设计师 · 2027 上半年
      </p>
      {state.isPending ? (
        <p className="mt-2 text-sm text-[var(--dim)]">加载中…</p>
      ) : !data ? (
        <p className="mt-2 text-sm text-[var(--dim)]">暂时无法加载</p>
      ) : (
        <>
          <p className="mt-1">
            <span className="serif-display text-5xl font-bold leading-none">
              {daysLeft != null && daysLeft >= 0 ? daysLeft : "—"}
            </span>
            <span className="ml-1 text-sm text-[var(--dim)]">天后开考（预计）</span>
          </p>
          {phaseLabel && (
            <p className="mt-2 text-sm font-medium">{phaseLabel}</p>
          )}
          {large && (
            <p className="mt-1 text-sm text-[var(--dim)]">
              {today < (data?.planStart ?? "")
                ? `第 1 周从 ${Number((data?.planStart ?? "").split("-")[1] ?? 0)}月${Number((data?.planStart ?? "").split("-")[2] ?? 0)}日开始`
                : todayTotal > 0
                  ? `今日任务 ${todayDone}/${todayTotal} 已完成`
                  : "今日无安排"}
            </p>
          )}
          {!large && todayTotal > 0 && (
            <p className="mt-1 text-xs text-[var(--dim)]">
              今日 {todayDone}/{todayTotal}
            </p>
          )}
        </>
      )}
    </div>
  );
}
