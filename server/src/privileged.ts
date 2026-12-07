// Host-side privileged handlers: read course handout PDFs from a local
// directory so the importAllCourseHandouts action can store them as
// in-space blobs.
//
// This file runs on the host (not in the sandboxed action worker), so it
// may use node:fs. It is never imported by actions.ts; actions declare the
// contracts from `@space/privileged` and call ctx.executePrivileged.
//
// The handout PDFs live in a local directory (HANDOUT_SRC_DIR), named by
// lesson ID. Only basenames matching `{lessonId}.pdf` / `{lessonId}-2.pdf`
// are ever read, so a request can never steer the lookup outside that
// directory. In the standalone deployment these contracts are served by
// server/src/shims/privileged-host.ts; this file defines the contracts.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const HANDOUT_DIR = process.env.HANDOUT_SRC_DIR ?? "";

// Per-call payload cap: files past the cap come back as deferred so the
// caller can re-queue them in a later batch. The largest single handout
// is ~5 MB, well under the cap, so a deferred file always fits alone.
const MAX_BATCH_BYTES = 20 * 1024 * 1024;

export const privileged = definePrivilegedContracts({
  readCourseHandoutFiles: {
    request: z.object({
      localFiles: z.array(z.string().min(1).max(80)).min(1).max(16),
    }),
    response: z.object({
      files: z.array(
        z.object({
          localFile: z.string(),
          ok: z.boolean(),
          deferred: z.boolean(),
          sizeBytes: z.number().nullable(),
          dataBase64: z.string().nullable(),
          error: z.string().nullable(),
        }),
      ),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 30000,
  },
  exportSourceArchive: {
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      packedAt: z.string(),
      fileCount: z.number(),
      totalBytes: z.number(),
      zipBytes: z.number(),
      dataBase64: z.string().nullable(),
    }),
    capabilities: ["fs.read"],
    timeoutMs: 60000,
  },
});

const LOCAL_FILE_RE = /^\d{10,25}(-\d)?\.pdf$/;

// ---------------------------------------------------------------------------
// Source-tree backup: pack this space's own source files into a zip.
//
// The export is an explicit allowlist — client/server source, drizzle
// migrations, and the root config files — so build output (.space-build*,
// client/dist*, node_modules), the database (app.db*) and all blob file
// data (blobs/) can never leak into the archive. A BACKUP-MANIFEST.txt
// with the packing time and the full file list is generated into the zip
// root by the handler.
// ---------------------------------------------------------------------------

const SPACE_ROOT = process.env.RK_SOURCE_ROOT ?? process.cwd();

const SOURCE_FILES = [
  "AGENTS.md",
  "DATA-PLAN.md",
  "bunfig.toml",
  "bun.lock",
  "package.json",
  "space.json",
  "tsconfig.base.json",
  "client/build.mjs",
  "client/index.html",
  "client/tsconfig.json",
  "server/tsconfig.json",
];

const SOURCE_DIRS = ["client/src", "server/src", "drizzle"];

// Refuse to build an archive past this size (the source tree is ~350 KB).
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i] ?? 0;
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

type ZipEntry = { name: string; data: Buffer };

function buildZip(entries: ZipEntry[], stamp: Date): Buffer {
  const dosTime =
    ((stamp.getHours() << 11) |
      (stamp.getMinutes() << 5) |
      (stamp.getSeconds() >> 1)) &
    0xffff;
  const dosDate =
    (((stamp.getFullYear() - 1980) << 9) |
      ((stamp.getMonth() + 1) << 5) |
      stamp.getDate()) &
    0xffff;
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, compressed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(compressed.length, 20);
    cen.writeUInt32LE(entry.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function collectSourceFiles(): { rel: string; data: Buffer }[] {
  const out: { rel: string; data: Buffer }[] = [];
  const pushFile = (abs: string) => {
    const rel = relative(SPACE_ROOT, abs).split(sep).join("/");
    out.push({ rel, data: readFileSync(abs) });
  };
  for (const rel of SOURCE_FILES) {
    const abs = join(SPACE_ROOT, rel);
    try {
      if (statSync(abs).isFile()) pushFile(abs);
    } catch {
      // A listed config file that is absent is simply left out.
    }
  }
  const walk = (absDir: string) => {
    for (const name of readdirSync(absDir).sort()) {
      const abs = join(absDir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) pushFile(abs);
    }
  };
  for (const rel of SOURCE_DIRS) {
    const abs = join(SPACE_ROOT, rel);
    try {
      if (statSync(abs).isDirectory()) walk(abs);
    } catch {
      // Directory absent: nothing to pack from it.
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

type HandoutFileResult = {
  localFile: string;
  ok: boolean;
  deferred: boolean;
  sizeBytes: number | null;
  dataBase64: string | null;
  error: string | null;
};

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  readCourseHandoutFiles(args) {
    const files: HandoutFileResult[] = [];
    let batchBytes = 0;
    for (const localFile of args.localFiles) {
      const fail = (error: string): HandoutFileResult => ({
        localFile,
        ok: false,
        deferred: false,
        sizeBytes: null,
        dataBase64: null,
        error,
      });
      if (!LOCAL_FILE_RE.test(localFile)) {
        files.push(fail("文件名不合法"));
        continue;
      }
      const path = join(HANDOUT_DIR, localFile);
      let size: number;
      try {
        const st = statSync(path);
        if (!st.isFile()) {
          files.push(fail("不是文件"));
          continue;
        }
        size = st.size;
      } catch {
        files.push(fail("文件不存在"));
        continue;
      }
      if (batchBytes > 0 && batchBytes + size > MAX_BATCH_BYTES) {
        files.push({
          localFile,
          ok: false,
          deferred: true,
          sizeBytes: size,
          dataBase64: null,
          error: null,
        });
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        files.push(fail("读取失败"));
        continue;
      }
      const isPdf =
        bytes.length >= 4 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46;
      if (!isPdf) {
        files.push(fail("文件不是 PDF"));
        continue;
      }
      batchBytes += bytes.length;
      files.push({
        localFile,
        ok: true,
        deferred: false,
        sizeBytes: bytes.length,
        dataBase64: bytes.toString("base64"),
        error: null,
      });
    }
    return { files };
  },

  exportSourceArchive() {
    const packedAt = new Date();
    const fail = (error: string) => ({
      ok: false,
      error,
      packedAt: packedAt.toISOString(),
      fileCount: 0,
      totalBytes: 0,
      zipBytes: 0,
      dataBase64: null,
    });
    let files: { rel: string; data: Buffer }[];
    try {
      files = collectSourceFiles();
    } catch {
      return fail("读取源码目录失败");
    }
    if (files.length === 0) return fail("源码目录为空，未能打包");
    const totalBytes = files.reduce((sum, f) => sum + f.data.length, 0);
    if (totalBytes > MAX_SOURCE_BYTES) {
      return fail(`源码体积 ${totalBytes} 字节超出打包上限，已中止`);
    }
    const shanghai = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(packedAt);
    const manifest = [
      "软考高级架构师备考空间 · 源码备份清单",
      `打包时间：${shanghai}（Asia/Shanghai）`,
      `ISO 时间：${packedAt.toISOString()}`,
      `文件总数：${files.length}（不含本清单）`,
      `源码总大小：${totalBytes} 字节`,
      "",
      "包含范围：client/src、server/src、drizzle 迁移、client 与 server 的构建/类型配置、根目录 space.json / package.json / tsconfig 等源码与配置。",
      "排除范围：构建产物（.space-build*、client/dist*）、node_modules、app.db 数据库与 blobs/ 下的全部文件数据（真题、讲义等附件不在源码备份内）。",
      "",
      "文件列表（路径  字节数）：",
      ...files.map((f) => `${f.rel}  ${f.data.length}`),
      "",
    ].join("\n");
    const zip = buildZip(
      [
        { name: "BACKUP-MANIFEST.txt", data: Buffer.from(manifest, "utf8") },
        ...files.map((f) => ({ name: f.rel, data: f.data })),
      ],
      packedAt,
    );
    return {
      ok: true,
      error: null,
      packedAt: packedAt.toISOString(),
      fileCount: files.length,
      totalBytes,
      zipBytes: zip.length,
      dataBase64: zip.toString("base64"),
    };
  },
});
