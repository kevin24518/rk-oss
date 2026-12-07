// Cloudflare R2 BlobStorage for the Workers target. The bucket is bound
// as an R2Bucket; the content type travels in R2's httpMetadata.

import {
  type BlobStorage,
  type UploadedPart,
  sanitizeKey,
} from "./storage";

interface R2ObjectLike {
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  httpMetadata?: { contentType?: string };
}

interface R2MultipartLike {
  uploadId: string;
  uploadPart(
    partNumber: number,
    value: Uint8Array,
  ): Promise<UploadedPart>;
  complete(parts: UploadedPart[]): Promise<unknown>;
  abort(): Promise<void>;
}

interface R2BucketLike {
  put(
    key: string,
    value: Uint8Array,
    opts?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(
    key: string,
    opts?: { range?: { offset: number; length: number } },
  ): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
  createMultipartUpload(
    key: string,
    opts?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2MultipartLike>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartLike;
}

export class R2Storage implements BlobStorage {
  constructor(private readonly bucket: R2BucketLike) {}

  async put(key: string, bytes: Uint8Array, contentType: string) {
    await this.bucket.put(sanitizeKey(key), bytes, {
      httpMetadata: { contentType },
    });
  }

  async get(key: string) {
    const obj = await this.bucket.get(sanitizeKey(key));
    if (!obj) return null;
    return {
      bytes: new Uint8Array(await obj.arrayBuffer()),
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async delete(key: string) {
    await this.bucket.delete(sanitizeKey(key));
  }

  async head(key: string) {
    const obj = await this.bucket.head(sanitizeKey(key));
    if (!obj) return null;
    return {
      sizeBytes: obj.size,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async getRange(key: string, offset: number, length: number) {
    const clean = sanitizeKey(key);
    const obj = await this.bucket.get(clean, { range: { offset, length } });
    if (!obj) return null;
    return {
      bytes: new Uint8Array(await obj.arrayBuffer()),
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      sizeBytes: obj.size,
      offset,
    };
  }

  async createMultipart(key: string, contentType: string) {
    const upload = await this.bucket.createMultipartUpload(sanitizeKey(key), {
      httpMetadata: { contentType },
    });
    return { uploadId: upload.uploadId };
  }

  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ) {
    const upload = this.bucket.resumeMultipartUpload(sanitizeKey(key), uploadId);
    const part = await upload.uploadPart(partNumber, bytes);
    return { partNumber: part.partNumber, etag: part.etag };
  }

  async completeMultipart(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ) {
    const upload = this.bucket.resumeMultipartUpload(sanitizeKey(key), uploadId);
    await upload.complete(
      [...parts].sort((a, b) => a.partNumber - b.partNumber),
    );
  }

  async abortMultipart(key: string, uploadId: string) {
    const upload = this.bucket.resumeMultipartUpload(sanitizeKey(key), uploadId);
    await upload.abort();
  }
}
