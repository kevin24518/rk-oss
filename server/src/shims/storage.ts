// Storage abstraction for blob files (past-paper PDFs, course handouts and
// videos, source backups). Two implementations: local disk (self-hosted)
// and Cloudflare R2 (Workers). Keys are slash-separated paths such as
// "paper-files/1699-abc-report.pdf"; implementations must reject any key
// that tries to escape the storage root (".." segments, absolute paths).
//
// Beyond whole-blob put/get/delete, the interface supports:
//   head / getRange  — HTTP Range streaming for in-browser video playback
//   multipart upload — large files (lecture videos) uploaded in parts so
//                      neither the client request nor server memory ever
//                      holds the whole file. Parts are addressed by the
//                      uploadId returned from createMultipart; the client
//                      collects {partNumber, etag} pairs and hands them
//                      back to completeMultipart.

export interface BlobHead {
  sizeBytes: number;
  contentType: string;
}

export interface BlobRange extends BlobHead {
  bytes: Uint8Array;
  /** Offset of `bytes` within the whole object. */
  offset: number;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface BlobStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(
    key: string,
  ): Promise<{ bytes: Uint8Array; contentType: string } | null>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<BlobHead | null>;
  getRange(
    key: string,
    offset: number,
    length: number,
  ): Promise<BlobRange | null>;
  createMultipart(
    key: string,
    contentType: string,
  ): Promise<{ uploadId: string }>;
  uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ): Promise<UploadedPart>;
  completeMultipart(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ): Promise<void>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
}

export function sanitizeKey(key: string): string {
  const parts = key.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new Error(`非法的文件路径: ${key}`);
  }
  const clean = parts.join("/");
  if (!clean) throw new Error("文件路径为空");
  return clean;
}

export function blobUrl(key: string): string {
  return `/api/files/${key.split("/").map(encodeURIComponent).join("/")}`;
}
