// RPC client for the port's HTTP API. Speaks the same protocol the
// original Space client used — api.<action>(args) — but over plain fetch
// to POST /api/actions. Types come straight from server/src/actions.ts
// (type-only import; nothing server-side enters the client bundle).

import type { Actions } from "../../server/src/actions";

// zod v4 schemas carry their input/output types on the `_zod` property;
// infer from there instead of zod's renamed alias types.
type SchemaOutput<S> = S extends { _zod: { output: infer O } } ? O : never;

type ActionRequest<K extends keyof typeof Actions> = SchemaOutput<
  (typeof Actions)[K]["request"]
>;
type ActionResponse<K extends keyof typeof Actions> = SchemaOutput<
  (typeof Actions)[K]["response"]
>;

// Helpers matching the original SDK's shapes: they take the client
// (typeof api) and an action name, and unwrap the call signature.
export type ApiRequest<T, K extends keyof T> = T[K] extends (
  args: infer A,
) => Promise<unknown>
  ? A
  : never;

export type ApiResponse<T, K extends keyof T> = T[K] extends (
  args: never,
) => Promise<infer R>
  ? R
  : never;

type Client = {
  [K in keyof typeof Actions]: (
    args: ActionRequest<K>,
  ) => Promise<ActionResponse<K>>;
};

async function call(action: string, args: unknown): Promise<unknown> {
  const res = await fetch("/api/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args: args ?? {} }),
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("未登录或登录已过期");
  }
  const data = (await res.json().catch(() => null)) as {
    result?: unknown;
    error?: string;
  } | null;
  if (!res.ok || !data || data.error) {
    throw new Error(data?.error ?? `请求失败（${res.status}）`);
  }
  return data.result;
}

export const api: Client = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return (args: unknown) => call(prop, args);
    },
  },
) as Client;
