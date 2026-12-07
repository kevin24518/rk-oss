// Builds the `ctx` object the original Space actions expect, backed by
// this port's own database, blob storage and (optional) AI services.

import { makeInference, makeWebSearch, type AiEnv } from "./ai";
import {
  exportSourceArchive,
  readCourseHandoutFiles,
} from "./privileged-host";
import { PRIVILEGED_NAME, type Ctx, type SessionUser } from "./space-sdk";
import { blobUrl, type BlobStorage } from "./storage";

export interface HostOptions {
  // A drizzle database instance for the schema in server/src/schema.ts.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  storage: BlobStorage;
  env: AiEnv;
  /** Self-hosted only: enables the fs-backed privileged handlers. */
  privilegedEnabled: boolean;
  /** Project root used by the source-archive export (self-hosted). */
  projectRoot: string;
  /** Directory the handout import reads lesson PDFs from. */
  handoutDir: string;
  /**
   * Total blob budget in bytes. Defaults to 9 GB: the R2 free tier holds
   * 10 GB, and uploads are refused before the ledger (paper + course file
   * rows) would pass this cap. Overridable via RK_STORAGE_CAP_BYTES.
   */
  storageCapBytes?: number;
}

export const DEFAULT_STORAGE_CAP_BYTES = 9_000_000_000;

export interface CtxSession {
  user: SessionUser | null;
  isSystem: boolean;
}

export function makeCtx(
  opts: HostOptions,
  session: CtxSession = { user: null, isSystem: true },
): Ctx {
  return {
    user: session.user,
    isSystem: session.isSystem,
    db: () => opts.db,
    blobs: {
      put: async (key, bytes, putOpts) => {
        await opts.storage.put(
          key,
          bytes,
          putOpts?.contentType ?? "application/octet-stream",
        );
      },
      getUrl: async (key) => blobUrl(key),
      delete: async (key) => {
        await opts.storage.delete(key);
      },
      createMultipart: async (key, contentType) =>
        opts.storage.createMultipart(key, contentType),
      uploadPart: async (key, uploadId, partNumber, bytes) =>
        opts.storage.uploadPart(key, uploadId, partNumber, bytes),
      completeMultipart: async (key, uploadId, parts) => {
        await opts.storage.completeMultipart(key, uploadId, parts);
      },
      abortMultipart: async (key, uploadId) => {
        await opts.storage.abortMultipart(key, uploadId);
      },
    },
    storageCapBytes: opts.storageCapBytes ?? DEFAULT_STORAGE_CAP_BYTES,
    invalidateQueries: () => {
      // The Space runtime used this to refresh client caches; the port's
      // client refetches through react-query invalidation of its own.
    },
    tool: { web_search: makeWebSearch(opts.env) },
    inference: makeInference(opts.env) as unknown as Ctx["inference"],
    executePrivileged: (async (contract: object, args: Record<string, unknown>) => {
      const name = (contract as Record<symbol, unknown>)[PRIVILEGED_NAME];
      if (name === "readCourseHandoutFiles") {
        if (!opts.privilegedEnabled) {
          const localFiles = (args.localFiles as string[]) ?? [];
          return {
            files: localFiles.map((localFile) => ({
              localFile,
              ok: false,
              deferred: false,
              sizeBytes: null,
              dataBase64: null,
              error: "此部署不支持从本地目录导入讲义",
            })),
          };
        }
        return readCourseHandoutFiles(
          opts.handoutDir,
          args as { localFiles: string[] },
        );
      }
      if (name === "exportSourceArchive") {
        if (!opts.privilegedEnabled) {
          return {
            ok: false,
            error: "源码备份请通过 Git 仓库获取（此部署未开启本地打包）",
            packedAt: new Date().toISOString(),
            fileCount: 0,
            totalBytes: 0,
            zipBytes: 0,
            dataBase64: null,
          };
        }
        return exportSourceArchive(opts.projectRoot);
      }
      throw new Error(`unknown privileged contract: ${String(name)}`);
    }) as unknown as Ctx["executePrivileged"],
  };
}

// drizzle's SQLite drivers (bun-sqlite / better-sqlite3) have no native
// .batch(); the seeded inserts in actions.ts use it. A sequential await
// loop is equivalent for these small, independent statements.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function attachSequentialBatch(db: any): void {
  if (typeof db.batch === "function") return;
  db.batch = async (items: unknown[]) => {
    const out: unknown[] = [];
    for (const item of items) out.push(await item);
    return out;
  };
}

// --- migrations ----------------------------------------------------------

export interface MigrationDb {
  exec: (sql: string) => Promise<void>;
  all: (sql: string) => Promise<Array<Record<string, unknown>>>;
}

export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  for (const chunk of sql.split("--> statement-breakpoint")) {
    for (const piece of chunk.split(/;\s*(?:\r?\n|$)/)) {
      const stmt = piece.trim();
      if (stmt) out.push(stmt);
    }
  }
  return out;
}

export async function runMigrations(
  db: MigrationDb,
  files: Array<{ name: string; sql: string }>,
): Promise<string[]> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS _rk_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const applied = new Set(
    (await db.all("SELECT name FROM _rk_migrations")).map((r) => String(r.name)),
  );
  const done: string[] = [];
  for (const file of files) {
    if (applied.has(file.name)) continue;
    for (const stmt of splitStatements(file.sql)) await db.exec(stmt);
    await db.exec(
      `INSERT INTO _rk_migrations (name, applied_at) VALUES ('${file.name.replace(/'/g, "''")}', ${Date.now()})`,
    );
    done.push(file.name);
  }
  return done;
}
