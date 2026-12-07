// Top bar for signed-in pages: current account, admin entry, change
// password, sign out. Renders nothing while the session is loading or
// when nobody is signed in (the API layer redirects to /login then).

import { useState, type FormEvent } from "react";
import { authClient, signOut, useSession } from "./authClient";
import PasswordInput from "./PasswordInput";

const barStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  flexWrap: "wrap",
  padding: "8px 16px",
  fontSize: 13,
  fontFamily: "system-ui, sans-serif",
  color: "var(--text)",
  background: "var(--surface)",
  borderBottom: "1px solid var(--border)",
};

const btnStyle: React.CSSProperties = {
  font: "inherit",
  fontSize: 13,
  padding: "4px 10px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "var(--text)",
  cursor: "pointer",
};

const inputStyle: React.CSSProperties = {
  font: "inherit",
  fontSize: 13,
  padding: "5px 8px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "var(--text)",
};

export function SessionBar() {
  const { data } = useSession();
  const [showPw, setShowPw] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [msg, setMsg] = useState("");
  if (!data?.user) return null;
  const user = data.user;
  const isAdmin = user.role === "admin";

  async function changePw(ev: FormEvent) {
    ev.preventDefault();
    setMsg("");
    const { error } = await authClient.changePassword({
      currentPassword: current,
      newPassword: next,
      revokeOtherSessions: true,
    });
    if (error) {
      setMsg("修改失败：请确认当前密码无误、新密码至少 10 位。");
    } else {
      setMsg("密码已修改，其他设备的登录已失效。");
      setCurrent("");
      setNext("");
    }
  }

  return (
    <div>
      <div style={barStyle}>
        <img src="/logo.svg" alt="" width={22} height={22} style={{ display: "block" }} />
        <span style={{ fontWeight: 600 }}>软考备考</span>
        <span style={{ color: "var(--dim)" }}>{user.email}</span>
        {isAdmin ? (
          <span
            style={{
              fontSize: 11,
              padding: "1px 7px",
              borderRadius: 999,
              border: "1px solid var(--border)",
              color: "var(--amber)",
            }}
          >
            管理员
          </span>
        ) : null}
        <span style={{ flex: 1 }} />
        {isAdmin ? (
          <a href="/admin" style={{ color: "#2f55e6", textDecoration: "none" }}>
            管理后台
          </a>
        ) : null}
        <a href="/" style={{ color: "#2f55e6", textDecoration: "none" }}>
          学习首页
        </a>
        <button
          style={btnStyle}
          type="button"
          onClick={() => setShowPw((v) => !v)}
        >
          修改密码
        </button>
        <button
          style={btnStyle}
          type="button"
          onClick={async () => {
            await signOut();
            window.location.href = "/login";
          }}
        >
          退出
        </button>
      </div>
      {showPw ? (
        <form
          onSubmit={changePw}
          style={{
            ...barStyle,
            borderBottom: "1px solid var(--border)",
          }}
        >
          <PasswordInput
            style={inputStyle}
            
            placeholder="当前密码"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            required
          />
          <PasswordInput
            style={inputStyle}
            
            placeholder="新密码（至少 10 位）"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            minLength={10}
            required
          />
          <button style={btnStyle} type="submit">
            确认修改
          </button>
          {msg ? <span style={{ color: "var(--dim)" }}>{msg}</span> : null}
        </form>
      ) : null}
    </div>
  );
}
