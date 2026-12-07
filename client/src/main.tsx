import { spaceQueryClient } from "@hatch/space-sdk/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AdminPage } from "./AdminPage";
import { App } from "./App";
import {
  ForgotPage,
  LoginPage,
  RegisterPage,
  ResetPasswordPage,
  SetupPage,
} from "./AuthPages";
import { SessionBar } from "./SessionBar";
import "./theme.css";
// Before rendering: stamps the device target on <html> (see spaceTarget.ts).
import { spaceView } from "./spaceTarget";
import { Widget } from "./Widget";

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// If you edit this file: keep `<QueryClientProvider client={spaceQueryClient}>`
// wrapping the app (every space shares the SDK's QueryClient), and keep
// BOTH the `hatch-space-root` class AND the `data-hatch-space-root`
// attribute on the outer div. The SDK styles select on
// `.hatch-space-root[data-hatch-space-root]` to apply mobile safe-area
// insets (notches, gesture bars, etc.), correct viewport sizing, and the
// hosting header/chrome offsets — dropping either breaks layout silently.
//
// The host opens the widget with `#hatch_view=widget`; it renders in the same
// frame as the app, in place of it.
//
// Path routing (multi-user phase): /login, /register, /forgot,
// /reset-password and /setup are standalone auth pages; /admin is the
// admin console; everything else is the study app. Both servers fall
// back to this index.html for non-API paths, so plain paths work.
function routedPage() {
  const path = window.location.pathname;
  switch (path) {
    case "/login":
      return <LoginPage />;
    case "/register":
      return <RegisterPage />;
    case "/forgot":
      return <ForgotPage />;
    case "/reset-password":
      return <ResetPasswordPage />;
    case "/setup":
      return <SetupPage />;
    case "/admin":
      return (
        <>
          <SessionBar />
          <AdminPage />
        </>
      );
    default:
      return (
        <>
          <SessionBar />
          <App />
        </>
      );
  }
}

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={spaceQueryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        {spaceView === "widget" ? <Widget /> : routedPage()}
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
