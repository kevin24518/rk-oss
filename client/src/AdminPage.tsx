// Admin console (multi-user phase): user management via the Better Auth
// admin plugin (list / ban / role / reset password), registration-code
// management via our own actions (generate with one-time plaintext +
// CSV export, list, revoke, redemptions), and the Resend mail-usage
// panel (design doc sections 6.1 / 7).

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type ApiResponse } from "./api";
import { authClient, useSession } from "./authClient";

type Codes = ApiResponse<typeof api, "adminListCodes">["codes"];
type Redemptions = ApiResponse<
  typeof api,
  "adminListRedemptions"
>["redemptions"];
type MailUsage = ApiResponse<typeof api, "adminMailUsage">;
type Generated = ApiResponse<typeof api, "adminGenerateCodes">["codes"];

interface AdminUser {
  id: string;
  email: string;
  name: string;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
  emailVerified: boolean;
  createdAt: string | Date;
}

const page: React.CSSProperties = {
  maxWidth: 980,
  margin: "0 auto",
  padding: "20px 16px 60px",
  fontFamily: "system-ui, sans-serif",
  color: "var(--text)",
  display: "grid",
  gap: 28,
};
const h2: React.CSSProperties = { fontSize: 17, margin: "0 0 10px" };
const table: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 13,
};
const thtd: React.CSSProperties = {
  borderBottom: "1px solid var(--border)",
  padding: "6px 8px",
  textAlign: "left",
  verticalAlign: "top",
};
const input: React.CSSProperties = {
  font: "inherit",
  fontSize: 13,
  padding: "7px 9px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "var(--text)",
};
const btn: React.CSSProperties = {
  font: "inherit",
  fontSize: 13,
  padding: "6px 12px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "var(--text)",
  cursor: "pointer",
};
const primaryBtn: React.CSSProperties = {
  ...btn,
  background: "#2f55e6",
  border: "none",
  color: "#fff",
};
const dim: React.CSSProperties = { color: "var(--dim)", fontSize: 12 };
const errStyle: React.CSSProperties = { color: "#c0392b", fontSize: 13 };

function fmtTime(v: string | Date | null | undefined): string {
  if (!v) return "—";
  const d = typeof v === "string" ? new Date(v) : v;
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("zh-CN");
}

function usageColor(used: number, limit: number): string | undefined {
  if (used >= limit) return "#c0392b";
  if (used >= limit * 0.8) return "#b97a1d";
  return undefined;
}

export function AdminPage() {
  const { data } = useSession();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [codes, setCodes] = useState<Codes>([]);
  const [redemptions, setRedemptions] = useState<Redemptions>([]);
  const [mail, setMail] = useState<MailUsage | null>(null);
  const [generated, setGenerated] = useState<Generated>([]);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");

  // generate-form state
  const [batch, setBatch] = useState("");
  const [count, setCount] = useState(10);
  const [maxUses, setMaxUses] = useState(1);
  const [expiresAt, setExpiresAt] = useState("");
  const [note, setNote] = useState("");
  const [priceYuan, setPriceYuan] = useState("");
  const [channel, setChannel] = useState("");

  const isAdmin = data?.user?.role === "admin";

  const loadAll = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const list = await authClient.admin.listUsers({
        query: { limit: 200, sortBy: "createdAt", sortDirection: "desc" },
      });
      if (list.data) {
        setUsers(list.data.users as unknown as AdminUser[]);
      }
      const [c, r, m] = await Promise.all([
        api.adminListCodes({ limit: 200 }),
        api.adminListRedemptions({ limit: 200 }),
        api.adminMailUsage({}),
      ]);
      setCodes(c.codes);
      setRedemptions(r.redemptions);
      setMail(m);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "加载失败");
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (data && !isAdmin) {
    return (
      <div style={page}>
        <p>需要管理员权限。</p>
      </div>
    );
  }
  if (!data) {
    return (
      <div style={page}>
        <p style={dim}>加载中…</p>
      </div>
    );
  }

  async function userAction(fn: () => Promise<unknown>, okMsg: string) {
    setErr("");
    setNotice("");
    try {
      await fn();
      setNotice(okMsg);
      await loadAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "操作失败");
    }
  }

  async function generate(ev: FormEvent) {
    ev.preventDefault();
    setErr("");
    setNotice("");
    try {
      const res = await api.adminGenerateCodes({
        batch: batch.trim(),
        count,
        maxUses,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        note: note.trim(),
        priceCents:
          priceYuan.trim() === ""
            ? null
            : Math.round(Number(priceYuan) * 100),
        channel: channel.trim() === "" ? null : channel.trim(),
      });
      setGenerated(res.codes);
      setNotice(
        `已生成 ${res.codes.length} 个注册码。明文只显示这一次，请立即导出 CSV 保存。`,
      );
      await loadAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "生成失败");
    }
  }

  function exportCsv() {
    const header = "code,prefix,batch,max_uses,expires_at,note\n";
    const lines = generated.map((g) => {
      const row = codes.find((c) => c.id === g.id);
      return [
        g.code,
        g.prefix,
        row?.batch ?? batch,
        row?.maxUses ?? maxUses,
        row?.expiresAt ?? "",
        (row?.note ?? note).replace(/,/g, "，"),
      ].join(",");
    });
    const blob = new Blob(["\ufeff" + header + lines.join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `registration-codes-${batch || "batch"}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div style={page}>
      <h1 style={{ fontSize: 20, margin: 0 }}>管理后台</h1>
      {err ? <div style={errStyle}>{err}</div> : null}
      {notice ? <div style={{ fontSize: 13 }}>{notice}</div> : null}

      <section>
        <h2 style={h2}>邮件用量（Resend 免费版）</h2>
        {mail ? (
          <div style={{ display: "grid", gap: 6, fontSize: 14 }}>
            <div>
              今日{" "}
              <b style={{ color: usageColor(mail.dayUsed, mail.dayLimit) }}>
                {mail.dayUsed} / {mail.dayLimit}
              </b>
              {mail.dayExhausted ? "（已达上限，新邮件将排队次日 08:05 补发）" : ""}
            </div>
            <div>
              本月{" "}
              <b
                style={{ color: usageColor(mail.monthUsed, mail.monthLimit) }}
              >
                {mail.monthUsed} / {mail.monthLimit}
              </b>
              {mail.monthExhausted ? "（已达上限）" : ""}
            </div>
            <p style={dim}>
              用量达到 80% 时请留意；达到上限后验证/找回邮件会进入待发队列，每天
              08:05 自动补发。量再大时考虑升级 Resend Pro。
            </p>
            <table style={table}>
              <thead>
                <tr>
                  <th style={thtd}>时间</th>
                  <th style={thtd}>类型</th>
                  <th style={thtd}>收件人</th>
                  <th style={thtd}>状态</th>
                  <th style={thtd}>备注</th>
                </tr>
              </thead>
              <tbody>
                {mail.recent.map((r) => (
                  <tr key={r.id}>
                    <td style={thtd}>{fmtTime(r.createdAt)}</td>
                    <td style={thtd}>{r.kind === "verify" ? "验证" : "找回"}</td>
                    <td style={thtd}>{r.recipient}</td>
                    <td style={thtd}>{r.status}</td>
                    <td style={thtd}>
                      {r.error ?? ""}
                      {r.capturedUrl ? (
                        <>
                          {" "}
                          <a href={r.capturedUrl} target="_blank" rel="noreferrer">
                            捕获链接
                          </a>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p style={dim}>加载中…</p>
        )}
      </section>

      <section>
        <h2 style={h2}>用户管理</h2>
        <table style={table}>
          <thead>
            <tr>
              <th style={thtd}>邮箱</th>
              <th style={thtd}>姓名</th>
              <th style={thtd}>角色</th>
              <th style={thtd}>邮箱验证</th>
              <th style={thtd}>状态</th>
              <th style={thtd}>注册时间</th>
              <th style={thtd}>操作</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td style={thtd}>{u.email}</td>
                <td style={thtd}>{u.name}</td>
                <td style={thtd}>{u.role ?? "user"}</td>
                <td style={thtd}>{u.emailVerified ? "已验证" : "未验证"}</td>
                <td style={thtd}>{u.banned ? "已禁用" : "正常"}</td>
                <td style={thtd}>{fmtTime(u.createdAt)}</td>
                <td style={{ ...thtd, whiteSpace: "nowrap" }}>
                  {u.banned ? (
                    <button
                      style={btn}
                      type="button"
                      onClick={() =>
                        void userAction(
                          () => authClient.admin.unbanUser({ userId: u.id }),
                          "已启用该用户",
                        )
                      }
                    >
                      启用
                    </button>
                  ) : (
                    <button
                      style={btn}
                      type="button"
                      onClick={() => {
                        const reason = window.prompt(
                          "禁用原因（可空）：",
                          "",
                        );
                        if (reason === null) return;
                        void userAction(
                          () =>
                            authClient.admin.banUser({
                              userId: u.id,
                              banReason: reason || undefined,
                            }),
                          "已禁用该用户，其现有会话已失效",
                        );
                      }}
                    >
                      禁用
                    </button>
                  )}{" "}
                  <button
                    style={btn}
                    type="button"
                    onClick={() =>
                      void userAction(
                        () =>
                          authClient.admin.setRole({
                            userId: u.id,
                            role:
                              u.role === "admin"
                                ? ("user" as "admin")
                                : ("admin" as "admin"),
                          }),
                        "角色已更新",
                      )
                    }
                  >
                    {u.role === "admin" ? "降为用户" : "设为管理员"}
                  </button>{" "}
                  <button
                    style={btn}
                    type="button"
                    onClick={() => {
                      const pw = window.prompt(
                        `为 ${u.email} 设置新密码（至少 10 位）：`,
                        "",
                      );
                      if (!pw) return;
                      void userAction(
                        () =>
                          authClient.admin.setUserPassword({
                            userId: u.id,
                            newPassword: pw,
                          }),
                        "密码已重置",
                      );
                    }}
                  >
                    重置密码
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2 style={h2}>注册码 · 生成</h2>
        <form
          onSubmit={generate}
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <input
            style={input}
            placeholder="批次名，如 2026-12-首批"
            value={batch}
            onChange={(e) => setBatch(e.target.value)}
          />
          <label style={dim}>
            数量{" "}
            <input
              style={{ ...input, width: 70 }}
              type="number"
              min={1}
              max={500}
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
            />
          </label>
          <label style={dim}>
            每码可用次数{" "}
            <input
              style={{ ...input, width: 70 }}
              type="number"
              min={1}
              max={1000}
              value={maxUses}
              onChange={(e) => setMaxUses(Number(e.target.value))}
            />
          </label>
          <label style={dim}>
            核销截止（可空）{" "}
            <input
              style={input}
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
          </label>
          <input
            style={input}
            placeholder="备注（发放渠道等）"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <input
            style={{ ...input, width: 110 }}
            placeholder="面额（元，可空）"
            value={priceYuan}
            onChange={(e) => setPriceYuan(e.target.value)}
          />
          <input
            style={{ ...input, width: 130 }}
            placeholder="渠道（可空，收费预留）"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          />
          <button style={primaryBtn} type="submit">
            生成注册码
          </button>
        </form>
        {generated.length > 0 ? (
          <div style={{ marginTop: 12 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <b style={{ fontSize: 13 }}>
                本次生成的明文（只显示这一次）：
              </b>
              <button style={btn} type="button" onClick={exportCsv}>
                导出 CSV
              </button>
            </div>
            <pre
              style={{
                fontSize: 12,
                lineHeight: 1.8,
                background: "var(--surface)",
                border: "1px solid var(--border)",
                borderRadius: 10,
                padding: 12,
                overflowX: "auto",
              }}
            >
              {generated.map((g) => g.code).join("\n")}
            </pre>
          </div>
        ) : null}
      </section>

      <section>
        <h2 style={h2}>注册码 · 列表</h2>
        <table style={table}>
          <thead>
            <tr>
              <th style={thtd}>前缀</th>
              <th style={thtd}>批次</th>
              <th style={thtd}>使用</th>
              <th style={thtd}>状态</th>
              <th style={thtd}>核销截止</th>
              <th style={thtd}>备注</th>
              <th style={thtd}>面额</th>
              <th style={thtd}>创建时间</th>
              <th style={thtd}>操作</th>
            </tr>
          </thead>
          <tbody>
            {codes.map((c) => (
              <tr key={c.id}>
                <td style={thtd}>{c.prefix}…</td>
                <td style={thtd}>{c.batch || "—"}</td>
                <td style={thtd}>
                  {c.usedCount} / {c.maxUses}
                </td>
                <td style={thtd}>{c.status}</td>
                <td style={thtd}>{fmtTime(c.expiresAt)}</td>
                <td style={thtd}>{c.note || "—"}</td>
                <td style={thtd}>
                  {c.priceCents != null
                    ? `¥${(c.priceCents / 100).toFixed(2)}`
                    : "—"}
                </td>
                <td style={thtd}>{fmtTime(c.createdAt)}</td>
                <td style={thtd}>
                  {c.status === "active" ? (
                    <button
                      style={btn}
                      type="button"
                      onClick={() =>
                        void (async () => {
                          setErr("");
                          try {
                            await api.adminRevokeCode({ id: c.id });
                            setNotice("注册码已作废");
                            await loadAll();
                          } catch (e) {
                            setErr(
                              e instanceof Error ? e.message : "作废失败",
                            );
                          }
                        })()
                      }
                    >
                      作废
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2 style={h2}>注册码 · 核销记录</h2>
        <table style={table}>
          <thead>
            <tr>
              <th style={thtd}>时间</th>
              <th style={thtd}>码前缀</th>
              <th style={thtd}>使用者邮箱</th>
              <th style={thtd}>IP</th>
            </tr>
          </thead>
          <tbody>
            {redemptions.map((r) => (
              <tr key={r.id}>
                <td style={thtd}>{fmtTime(r.redeemedAt)}</td>
                <td style={thtd}>{r.prefix}…</td>
                <td style={thtd}>{r.email}</td>
                <td style={thtd}>{r.ip ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {redemptions.length === 0 ? <p style={dim}>暂无核销记录。</p> : null}
      </section>
    </div>
  );
}
