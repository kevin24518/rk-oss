// Login / register / forgot / reset-password / first-admin setup pages
// (multi-user phase). Plain path-routed pages rendered by main.tsx;
// styling follows the app's CSS variables so both color schemes work.

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { authClient } from "./authClient";
import PasswordInput from "./PasswordInput";

const QUOTA_HINT =
  "今日验证邮件发送量已达上限，验证邮件将于明日上午自动补发至你的邮箱，请留意查收（含垃圾箱）；着急的话也可以明天在登录页点击「重发验证邮件」。";

const REGISTER_NOTICE =
  "注册须知：本站注册需持有注册码，一个邮箱只能注册一个账号。请使用本人长期使用的真实邮箱，系统将发送验证邮件（链接 24 小时内有效），未验证的账号无法登录。一次性邮箱、临时邮箱无法注册。注册邮箱用于登录与找回密码，注册后不可自行修改，请勿使用他人邮箱。";

const styles: Record<string, React.CSSProperties> = {
  wrap: {
    display: "grid",
    placeItems: "center",
    minHeight: "100dvh",
    padding: 16,
    background: "var(--bg)",
    color: "var(--text)",
    fontFamily: "system-ui, sans-serif",
  },
  card: {
    display: "grid",
    gap: 12,
    width: "min(360px, 92vw)",
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: 14,
    padding: 24,
  },
  h1: { fontSize: 19, margin: 0 },
  sub: { fontSize: 13, color: "var(--dim)", margin: 0, lineHeight: 1.6 },
  input: {
    font: "inherit",
    padding: "10px 12px",
    borderRadius: 10,
    border: "1px solid var(--border)",
    background: "transparent",
    color: "var(--text)",
    width: "100%",
    boxSizing: "border-box",
  },
  button: {
    font: "inherit",
    padding: "10px 12px",
    borderRadius: 10,
    border: "none",
    background: "#2f55e6",
    color: "#fff",
    cursor: "pointer",
  },
  ghostButton: {
    font: "inherit",
    padding: "8px 12px",
    borderRadius: 10,
    border: "1px solid var(--border)",
    background: "transparent",
    color: "var(--text)",
    cursor: "pointer",
  },
  err: { color: "#c0392b", fontSize: 14, minHeight: 20, lineHeight: 1.5 },
  ok: { color: "#0e7a3d", fontSize: 14, lineHeight: 1.6 },
  small: { fontSize: 12, color: "var(--dim)", lineHeight: 1.7 },
  row: { display: "flex", justifyContent: "space-between", fontSize: 13 },
  link: { color: "#2f55e6", textDecoration: "none" },
};

function Shell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={styles.wrap}>
      <div style={styles.card}>
        <img
          src="/logo-lockup.svg"
          alt="软考备考"
          style={{ width: "min(300px, 70vw)", height: "auto", display: "block", margin: "0 auto 10px" }}
        />
        <h1 style={styles.h1}>{title}</h1>
        {children}
      </div>
    </div>
  );
}

interface MailQuota {
  dayExhausted: boolean;
  monthExhausted: boolean;
}

function useMailQuota(): MailQuota | null {
  const [quota, setQuota] = useState<MailQuota | null>(null);
  useEffect(() => {
    fetch("/api/public/mail-quota")
      .then((r) => r.json())
      .then((j) =>
        setQuota({
          dayExhausted: !!j.dayExhausted,
          monthExhausted: !!j.monthExhausted,
        }),
      )
      .catch(() => setQuota(null));
  }, []);
  return quota;
}

function useSetupRedirect() {
  useEffect(() => {
    fetch("/api/public/setup-state")
      .then((r) => r.json())
      .then((j) => {
        if (j.needsSetup) window.location.href = "/setup";
      })
      .catch(() => {});
  }, []);
}

export function LoginPage() {
  useSetupRedirect();
  const quota = useMailQuota();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [unverified, setUnverified] = useState(false);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    setNotice("");
    setUnverified(false);
    const { error } = await authClient.signIn.email({ email, password });
    setBusy(false);
    if (!error) {
      window.location.href = "/";
      return;
    }
    if (error.code === "EMAIL_NOT_VERIFIED") {
      setUnverified(true);
      setErr("邮箱尚未验证，请先点击验证邮件中的链接完成验证。");
    } else if (error.code === "BANNED_USER") {
      setErr("该账号已被禁用，请联系管理员。");
    } else {
      setErr("邮箱或密码不正确，请重试。");
    }
  }

  async function resend() {
    setBusy(true);
    const { error } = await authClient.sendVerificationEmail({
      email,
      callbackURL: "/",
    });
    setBusy(false);
    if (error) {
      setErr("重发失败，请稍后再试。");
    } else if (quota?.dayExhausted || quota?.monthExhausted) {
      setNotice(QUOTA_HINT);
    } else {
      setNotice("验证邮件已重新发送，请查收邮箱（含垃圾箱）。");
    }
  }

  return (
    <Shell title="软考高级架构师备考 · 登录">
      <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
        <input
          style={styles.input}
          type="email"
          placeholder="邮箱"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
        <PasswordInput
          style={styles.input}
          
          placeholder="密码"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
        <div style={styles.err}>{err}</div>
        {notice ? <div style={styles.ok}>{notice}</div> : null}
        <button style={styles.button} type="submit" disabled={busy}>
          {busy ? "处理中…" : "登录"}
        </button>
        {unverified ? (
          <button
            style={styles.ghostButton}
            type="button"
            onClick={resend}
            disabled={busy}
          >
            重发验证邮件
          </button>
        ) : null}
      </form>
      <div style={styles.row}>
        <a style={styles.link} href="/forgot">
          忘记密码
        </a>
        <a style={styles.link} href="/register">
          没有账号？注册
        </a>
      </div>
      {quota?.dayExhausted || quota?.monthExhausted ? (
        <p style={styles.small}>{QUOTA_HINT}</p>
      ) : null}
    </Shell>
  );
}

export function RegisterPage() {
  const quota = useMailQuota();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    // The sign-up body carries our extra registrationCode field, which
    // the server strips and redeems in the creation hook; the typed
    // client would not forward unknown fields, so post directly.
    const res = await fetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        name,
        registrationCode: code.trim(),
      }),
    });
    setBusy(false);
    if (res.ok) {
      setDone(true);
      return;
    }
    const data = (await res.json().catch(() => null)) as {
      message?: string;
    } | null;
    setErr(data?.message ?? `注册失败（${res.status}），请稍后再试`);
  }

  if (done) {
    return (
      <Shell title="注册成功">
        <p style={styles.sub}>
          账号已创建。验证邮件已发送至 {email}
          ，请在 24 小时内点击邮件中的链接完成验证，然后回来登录。
        </p>
        {quota?.dayExhausted || quota?.monthExhausted ? (
          <p style={styles.small}>{QUOTA_HINT}</p>
        ) : null}
        <a style={styles.link} href="/login">
          去登录
        </a>
      </Shell>
    );
  }

  return (
    <Shell title="注册账号">
      <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
        <input
          style={styles.input}
          type="text"
          placeholder="姓名（可填昵称）"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
        <input
          style={styles.input}
          type="email"
          placeholder="邮箱"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
        <PasswordInput
          style={styles.input}
          
          placeholder="密码（至少 10 位）"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={10}
          required
        />
        <input
          style={styles.input}
          type="text"
          placeholder="注册码（如 RK-XXXXX-XXXXX-XXXXX）"
          autoComplete="off"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          required
        />
        <div style={styles.err}>{err}</div>
        <button style={styles.button} type="submit" disabled={busy}>
          {busy ? "处理中…" : "注册"}
        </button>
        <p style={styles.small}>{REGISTER_NOTICE}</p>
      </form>
      <div style={styles.row}>
        <span />
        <a style={styles.link} href="/login">
          已有账号？登录
        </a>
      </div>
    </Shell>
  );
}

export function ForgotPage() {
  const [email, setEmail] = useState("");
  const [err, setErr] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    const { error } = await authClient.requestPasswordReset({
      email,
      redirectTo: "/reset-password",
    });
    setBusy(false);
    if (error) setErr("发送失败，请确认邮箱无误后重试。");
    else setSent(true);
  }

  if (sent) {
    return (
      <Shell title="找回密码">
        <p style={styles.sub}>
          如果该邮箱已注册，重置密码邮件已发送，请在 1
          小时内点击邮件中的链接设置新密码。
        </p>
        <a style={styles.link} href="/login">
          返回登录
        </a>
      </Shell>
    );
  }

  return (
    <Shell title="找回密码">
      <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
        <input
          style={styles.input}
          type="email"
          placeholder="注册邮箱"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
        <div style={styles.err}>{err}</div>
        <button style={styles.button} type="submit" disabled={busy}>
          {busy ? "处理中…" : "发送重置邮件"}
        </button>
      </form>
      <div style={styles.row}>
        <span />
        <a style={styles.link} href="/login">
          返回登录
        </a>
      </div>
    </Shell>
  );
}

export function ResetPasswordPage() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("token") ?? "";
  const linkError = params.get("error");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    const { error } = await authClient.resetPassword({
      newPassword: password,
      token,
    });
    setBusy(false);
    if (error) setErr("链接已失效或无效，请重新申请重置邮件。");
    else setDone(true);
  }

  if (linkError || !token) {
    return (
      <Shell title="重置密码">
        <p style={styles.sub}>
          这个重置链接已失效或无效（有效期 1 小时），请重新申请。
        </p>
        <a style={styles.link} href="/forgot">
          重新申请重置邮件
        </a>
      </Shell>
    );
  }
  if (done) {
    return (
      <Shell title="重置密码">
        <p style={styles.sub}>密码已更新，请用新密码登录。</p>
        <a style={styles.link} href="/login">
          去登录
        </a>
      </Shell>
    );
  }
  return (
    <Shell title="设置新密码">
      <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
        <PasswordInput
          style={styles.input}
          
          placeholder="新密码（至少 10 位）"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={10}
          required
        />
        <div style={styles.err}>{err}</div>
        <button style={styles.button} type="submit" disabled={busy}>
          {busy ? "处理中…" : "设置新密码"}
        </button>
      </form>
    </Shell>
  );
}

export function SetupPage() {
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);

  useEffect(() => {
    fetch("/api/public/setup-state")
      .then((r) => r.json())
      .then((j) => {
        if (!j.needsSetup) setClosed(true);
      })
      .catch(() => {});
  }, []);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    const res = await fetch("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, email, name, password }),
    });
    setBusy(false);
    if (res.ok) {
      window.location.href = "/login";
      return;
    }
    const data = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    setErr(data?.error ?? `初始化失败（${res.status}）`);
  }

  if (closed) {
    return (
      <Shell title="初始化已完成">
        <p style={styles.sub}>本站已完成初始化，请直接登录。</p>
        <a style={styles.link} href="/login">
          去登录
        </a>
      </Shell>
    );
  }

  return (
    <Shell title="初始化 · 创建管理员">
      <p style={styles.sub}>
        本站尚未创建任何账号。输入部署时设置的 SETUP_TOKEN，创建第一个管理员账号；完成后此入口永久关闭。
      </p>
      <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
        <PasswordInput
          style={styles.input}
          
          placeholder="SETUP_TOKEN"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          required
        />
        <input
          style={styles.input}
          type="text"
          placeholder="姓名"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
        <input
          style={styles.input}
          type="email"
          placeholder="管理员邮箱"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
        <PasswordInput
          style={styles.input}
          
          placeholder="密码（至少 10 位）"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={10}
          required
        />
        <div style={styles.err}>{err}</div>
        <button style={styles.button} type="submit" disabled={busy}>
          {busy ? "处理中…" : "创建管理员"}
        </button>
      </form>
    </Shell>
  );
}
