// Local-disk BlobStorage for the self-hosted (Bun/Node + Docker) target.
// Layout under <root>: the blob bytes at <root>/<key>, plus a sidecar
// <root>/<key>.meta.json holding {"contentType": "..."}.
// Multipart uploads stage parts under <root>/.multipart/<uploadId>/
// (manifest.json + part-<n> files) and stream-concatenate them into the
// target blob on complete, so large videos never sit in memory whole.

import { createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type BlobStorage,
  type UploadedPart,
  sanitizeKey,
} from "./storage";

interface MultipartManifest {
  key: string;
  contentType: string;
}

export class DiskStorage implements BlobStorage {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    const clean = sanitizeKey(key);
    const abs = resolve(join(this.root, clean));
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new Error(`非法的文件路径: ${key}`);
    }
    return abs;
  }

  private async contentTypeOf(abs: string): Promise<string> {
    try {
      const meta = JSON.parse(await readFile(`${abs}.meta.json`, "utf8")) as {
        contentType?: string;
      };
      if (meta.contentType) return meta.contentType;
    } catch {
      // sidecar missing: fall back to the generic type
    }
    return "application/octet-stream";
  }

  async put(key: string, bytes: Uint8Array, contentType: string) {
    const abs = this.pathFor(key);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, bytes);
    await writeFile(
      `${abs}.meta.json`,
      JSON.stringify({ contentType }),
      "utf8",
    );
  }

  async get(key: string) {
    const abs = this.pathFor(key);
    try {
      const bytes = new Uint8Array(await readFile(abs));
      return { bytes, contentType: await this.contentTypeOf(abs) };
    } catch {
      return null;
    }
  }

  async delete(key: string) {
    const abs = this.pathFor(key);
    await rm(abs, { force: true });
    await rm(`${abs}.meta.json`, { force: true });
  }

  async head(key: string) {
    const abs = this.pathFor(key);
    try {
      const st = await stat(abs);
      return {
        sizeBytes: st.size,
        contentType: await this.contentTypeOf(abs),
      };
    } catch {
      return null;
    }
  }

  async getRange(key: string, offset: number, length: number) {
    const abs = this.pathFor(key);
    let handle;
    try {
      handle = await open(abs, "r");
      const st = await handle.stat();
      const start = Math.min(Math.max(offset, 0), st.size);
      const want = Math.max(0, Math.min(length, st.size - start));
      const buf = new Uint8Array(want);
      if (want > 0) await handle.read(buf, 0, want, start);
      return {
        bytes: buf,
        contentType: await this.contentTypeOf(abs),
        sizeBytes: st.size,
        offset: start,
      };
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private multipartDir(uploadId: string): string {
    if (!/^[\w-]+$/.test(uploadId)) throw new Error("非法的上传编号");
    return join(this.root, ".multipart", uploadId);
  }

  private async readManifest(
    uploadId: string,
  ): Promise<MultipartManifest | null> {
    try {
      return JSON.parse(
        await readFile(join(this.multipartDir(uploadId), "manifest.json"), "utf8"),
      ) as MultipartManifest;
    } catch {
      return null;
    }
  }

  async createMultipart(key: string, contentType: string) {
    const uploadId = crypto.randomUUID();
    const dir = this.multipartDir(uploadId);
    await mkdir(dir, { recursive: true });
    const manifest: MultipartManifest = {
      key: sanitizeKey(key),
      contentType,
    };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
    return { uploadId };
  }

  async uploadPart(
    _key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ) {
    const dir = this.multipartDir(uploadId);
    if (!(await this.readManifest(uploadId))) {
      throw new Error("上传会话不存在或已结束");
    }
    await writeFile(join(dir, `part-${partNumber}`), bytes);
    // The disk backend assembles parts by number; the etag is a formality
    // the client echoes back to completeMultipart.
    return { partNumber, etag: `disk-${partNumber}` };
  }

  async completeMultipart(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ) {
    const dir = this.multipartDir(uploadId);
    const manifest = await this.readManifest(uploadId);
    if (!manifest) throw new Error("上传会话不存在或已结束");
    if (manifest.key !== sanitizeKey(key)) {
      throw new Error("上传会话与文件不匹配");
    }
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const names = await readdir(dir);
    for (const p of ordered) {
      if (!names.includes(`part-${p.partNumber}`)) {
        throw new Error(`缺少分片 ${p.partNumber}，请重新上传`);
      }
    }
    const abs = this.pathFor(manifest.key);
    await mkdir(dirname(abs), { recursive: true });
    const out = createWriteStream(abs);
    try {
      for (const p of ordered) {
        await pipeline(createReadStream(join(dir, `part-${p.partNumber}`)), out, {
          end: false,
        });
      }
    } finally {
      out.end();
    }
    await writeFile(
      `${abs}.meta.json`,
      JSON.stringify({ contentType: manifest.contentType }),
      "utf8",
    );
    await rm(dir, { recursive: true, force: true });
  }

  async abortMultipart(_key: string, uploadId: string) {
    await rm(this.multipartDir(uploadId), { recursive: true, force: true });
  }
}
