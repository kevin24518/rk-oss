// Host implementations of the two privileged contracts used by
// actions.ts (via ctx.executePrivileged):
//   - readCourseHandoutFiles: reads handout PDFs from a local
//     directory so importAllCourseHandouts can store them as blobs.
//     In this port the directory is configurable (HANDOUT_SRC_DIR);
//     during data migration the exported handout files are dropped in
//     there and the original import action does the rest.
//   - exportSourceArchive: packs this project's own source tree into a
//     zip (allowlist only), mirroring the Space version's behavior.
// Both mirror the original handlers' response shapes and safeguards.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

const LOCAL_FILE_RE = /^\d{10,25}(-\d)?\.pdf$/;
const MAX_BATCH_BYTES = 20 * 1024 * 1024;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

interface HandoutFileResult {
  localFile: string;
  ok: boolean;
  deferred: boolean;
  sizeBytes: number | null;
  dataBase64: string | null;
  error: string | null;
}

export function readCourseHandoutFiles(
  handoutDir: string,
  args: { localFiles: string[] },
): { files: HandoutFileResult[] } {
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
    const path = join(handoutDir, localFile);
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
}

// --- minimal zip writer (deflate, CRC32) --------------------------------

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

function dosDateTime(d: Date): { time: number; date: number } {
  const time =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() / 2) & 0x1f);
  const date =
    (((d.getFullYear() - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0xf) << 5) |
    (d.getDate() & 0x1f);
  return { time, date };
}

export function buildZip(
  entries: Array<{ name: string; data: Buffer }>,
  when: Date,
): Buffer {
  const { time, date } = dosDateTime(when);
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const compressed = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filenames
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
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
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(date, 14);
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

// --- source archive ------------------------------------------------------

const SOURCE_FILES = [
  "README.md",
  "package.json",
  "tsconfig.base.json",
  "client/index.html",
  "client/tsconfig.json",
  "client/vite.config.ts",
  "server/tsconfig.json",
];
const SOURCE_DIRS = ["client/src", "server/src", "drizzle", "deploy", "scripts"];

function collectSourceFiles(
  root: string,
): Array<{ rel: string; data: Buffer }> {
  const out: Array<{ rel: string; data: Buffer }> = [];
  const addFile = (abs: string) => {
    const rel = relative(root, abs).split(sep).join("/");
    out.push({ rel, data: readFileSync(abs) });
  };
  for (const rel of SOURCE_FILES) {
    try {
      const abs = join(root, rel);
      if (statSync(abs).isFile()) addFile(abs);
    } catch {
      // absent: skip
    }
  }
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const child = join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) addFile(child);
    }
  };
  for (const rel of SOURCE_DIRS) {
    try {
      const abs = join(root, rel);
      if (statSync(abs).isDirectory()) walk(abs);
    } catch {
      // absent: skip
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

export function exportSourceArchive(projectRoot: string) {
  const packedAt = new Date();
  const fail = (error: string) => ({
    ok: false,
    error,
    packedAt: packedAt.toISOString(),
    fileCount: 0,
    totalBytes: 0,
    zipBytes: 0,
    dataBase64: null as string | null,
  });
  let files: Array<{ rel: string; data: Buffer }>;
  try {
    files = collectSourceFiles(projectRoot);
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
    "软考高级架构师备考应用（移植版） · 源码备份清单",
    `打包时间：${shanghai}（Asia/Shanghai）`,
    `ISO 时间：${packedAt.toISOString()}`,
    `文件总数：${files.length}（不含本清单）`,
    `源码总大小：${totalBytes} 字节`,
    "",
    "包含范围：client/src、server/src、drizzle 迁移、deploy 与 scripts、根目录与子目录构建/类型配置。",
    "排除范围：构建产物（client/dist、server/dist）、node_modules、data/ 数据目录（数据库与文件本体不在源码备份内）。",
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
    error: null as string | null,
    packedAt: packedAt.toISOString(),
    fileCount: files.length,
    totalBytes,
    zipBytes: zip.length,
    dataBase64: zip.toString("base64"),
  };
}
