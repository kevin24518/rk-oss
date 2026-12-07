// Compatibility shim for "@hatch/space-sdk".
//
// The original Space server code (actions.ts, privileged.ts) was written
// against the Muse Space SDK. This module provides the small surface the
// code actually uses — defineAction / definePrivilegedContracts /
// definePrivilegedHandlers / z — so the original sources run unchanged on
// a standard stack. The host (shims/host.ts) builds the `ctx` object the
// handlers receive.

import { z } from "zod";

export { z };

export interface ActionDef {
  description?: string;
  // The concrete zod schema types are preserved by defineAction's
  // generic parameter; the constraint slots stay `any` so zod v4's
  // renamed type aliases are never referenced here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  request: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  response: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (ctx: Ctx, args: any) => Promise<unknown>;
}

export function defineAction<D extends ActionDef>(def: D): D {
  return def;
}

// Tag each privileged contract with its key name so the host can dispatch
// ctx.executePrivileged(contract, args) to the right implementation.
export const PRIVILEGED_NAME: unique symbol = Symbol("privilegedName");

export function definePrivilegedContracts<T extends Record<string, object>>(
  contracts: T,
): T {
  for (const [name, contract] of Object.entries(contracts)) {
    Object.defineProperty(contract, PRIVILEGED_NAME, {
      value: name,
      enumerable: false,
    });
  }
  return contracts;
}

type SchemaOutput<S> = S extends { _zod: { output: infer O } } ? O : never;
type SchemaInput<S> = S extends { _zod: { input: infer I } } ? I : never;

export function definePrivilegedHandlers<
  C extends Record<
    string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { request: any; response: any }
  >,
>(
  contracts: C,
  handlers: {
    [K in keyof C]: (
      args: SchemaInput<C[K]["request"]>,
    ) =>
      | SchemaOutput<C[K]["response"]>
      | Promise<SchemaOutput<C[K]["response"]>>;
  },
): typeof handlers {
  void contracts;
  return handlers;
}

export type ActionsModule = Record<string, ActionDef>;

/** The signed-in user attached to a request (null for system calls). */
export interface SessionUser {
  id: string;
  email: string;
  role: string | null;
}

// The ctx shape is provided by shims/host.ts; keep the type loose here so
// the original sources type-check against it as they did against the SDK.
export type Ctx = {
  /**
   * The Better Auth session user for this request, or null when the call
   * comes from a trusted in-process context (schedulers). Action handlers
   * scope per-user data (progress, logs, materials) by ctx.user.id.
   */
  user: SessionUser | null;
  /** True for in-process system calls (cron jobs), which act as admin. */
  isSystem: boolean;
  // Typed as the bun-sqlite drizzle database (the D1 driver exposes the
  // same query-builder surface), plus the .batch() the seed actions use
  // (native on D1, sequential-await shim on SQLite — see shims/ctx.ts).
  db: <S extends Record<string, unknown> = Record<string, unknown>>() =>
    import("drizzle-orm/bun-sqlite").BunSQLiteDatabase<S> & {
      batch: (items: unknown[]) => Promise<unknown[]>;
    };
  blobs: {
    put: (
      key: string,
      bytes: Uint8Array,
      opts?: { contentType?: string },
    ) => Promise<void>;
    getUrl: (key: string) => Promise<string>;
    delete: (key: string) => Promise<void>;
    createMultipart: (
      key: string,
      contentType: string,
    ) => Promise<{ uploadId: string }>;
    uploadPart: (
      key: string,
      uploadId: string,
      partNumber: number,
      bytes: Uint8Array,
    ) => Promise<{ partNumber: number; etag: string }>;
    completeMultipart: (
      key: string,
      uploadId: string,
      parts: { partNumber: number; etag: string }[],
    ) => Promise<void>;
    abortMultipart: (key: string, uploadId: string) => Promise<void>;
  };
  /** Total blob-storage budget in bytes (R2 free tier guard; see ctx.ts). */
  storageCapBytes: number;
  invalidateQueries: () => void;
  tool: { web_search: (query: string) => Promise<unknown> };
  inference: {
    complete: <S>(
      prompt: string,
      opts: { schema: S },
    ) => Promise<SchemaOutput<S>>;
  };
  executePrivileged: <C extends { response: unknown }>(
    contract: C,
    args: Record<string, unknown>,
  ) => Promise<SchemaOutput<C["response"]>>;
};
