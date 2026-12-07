// Replacement for the Space SDK's PdfViewer, built on pdfjs-dist.
// Keeps the contract the app's PdfPreview wrapper relies on:
//   - renders the current page into a <canvas>; the canvas carries the
//     `hidden` attribute until the first page has actually painted
//   - a load failure renders an element with role="alert"
//   - prev/next navigation with the caller's labels and page indicator
// Like the SDK viewer, it fetches the whole file before first paint.

import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

interface PdfViewerLabels {
  loading: string;
  loadError: string;
  pageError: string;
  navigationAriaLabel: string;
  pageAriaLabel: (n: number) => string;
  pageIndicator: (n: number, total: number) => string;
}

export function PdfViewer({
  src,
  ariaLabel,
  labels,
}: {
  src: string;
  ariaLabel?: string;
  labels: PdfViewerLabels;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    setPage(1);
    setTotal(0);
    setLoadError(false);
    setReady(false);
    (async () => {
      try {
        const res = await fetch(src);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const loaded = await pdfjs.getDocument({ data: buf }).promise;
        if (cancelled) {
          void loaded.destroy();
          return;
        }
        setDoc(loaded);
        setTotal(loaded.numPages);
      } catch {
        if (!cancelled) setLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    (async () => {
      try {
        setPageError(false);
        const pdfPage = await doc.getPage(page);
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        const parentWidth = canvas.parentElement?.clientWidth ?? 820;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const base = pdfPage.getViewport({ scale: 1 });
        const fitScale = Math.min(parentWidth / base.width, 2);
        const viewport = pdfPage.getViewport({ scale: fitScale * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        canvas.hidden = true;
        const context = canvas.getContext("2d");
        if (!context) return;
        await pdfPage.render({ canvasContext: context, viewport }).promise;
        if (!cancelled) {
          canvas.hidden = false;
          setReady(true);
        }
      } catch {
        if (!cancelled) setPageError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [doc, page]);

  if (loadError) {
    return (
      <div role="alert" style={{ padding: "24px 0", textAlign: "center" }}>
        {labels.loadError}
      </div>
    );
  }

  return (
    <div aria-label={ariaLabel}>
      {!ready && (
        <p style={{ textAlign: "center", padding: "12px 0" }}>
          {labels.loading}
        </p>
      )}
      {pageError && (
        <div role="alert" style={{ textAlign: "center", padding: "8px 0" }}>
          {labels.pageError}
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "center" }}>
        <canvas ref={canvasRef} hidden />
      </div>
      {total > 1 && (
        <nav
          aria-label={labels.navigationAriaLabel}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            padding: "10px 0 2px",
          }}
        >
          <button
            type="button"
            disabled={page <= 1}
            aria-label={labels.pageAriaLabel(Math.max(1, page - 1))}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            style={{ padding: "4px 14px" }}
          >
            ‹ 上一页
          </button>
          <span>{labels.pageIndicator(page, total)}</span>
          <button
            type="button"
            disabled={page >= total}
            aria-label={labels.pageAriaLabel(Math.min(total, page + 1))}
            onClick={() => setPage((p) => Math.min(total, p + 1))}
            style={{ padding: "4px 14px" }}
          >
            下一页 ›
          </button>
        </nav>
      )}
    </div>
  );
}
