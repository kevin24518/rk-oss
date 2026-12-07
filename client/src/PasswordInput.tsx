// Password input with a show/hide (eye) toggle button. Used by every
// password field in the app (login, register, reset, setup, change
// password) so the affordance is identical everywhere.
import { useState, type CSSProperties, type InputHTMLAttributes } from "react";

type Props = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "type" | "style"
> & {
  style?: CSSProperties;
};

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
      {off && <line x1="3" y1="3" x2="21" y2="21" />}
    </svg>
  );
}

export default function PasswordInput({ style, ...rest }: Props) {
  const [show, setShow] = useState(false);
  return (
    <span style={{ position: "relative", display: "block" }}>
      <input
        {...rest}
        type={show ? "text" : "password"}
        style={{ ...style, paddingRight: 40 }}
      />
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        aria-label={show ? "隐藏密码" : "显示密码"}
        title={show ? "隐藏密码" : "显示密码"}
        style={{
          position: "absolute",
          right: 6,
          top: "50%",
          transform: "translateY(-50%)",
          display: "grid",
          placeItems: "center",
          width: 28,
          height: 28,
          padding: 0,
          background: "transparent",
          border: "none",
          borderRadius: 6,
          color: "var(--dim)",
          cursor: "pointer",
        }}
      >
        <EyeIcon off={!show} />
      </button>
    </span>
  );
}
