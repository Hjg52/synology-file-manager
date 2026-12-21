import { useEffect, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { AnnotationMode, GlobalWorkerOptions, getDocument, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { endpoints } from "../api/client";

GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * PDF preview drawn by pdf.js onto canvases (pages render as they scroll
 * into view). Loaded on demand, so pdf.js never weighs on the main bundle.
 * Safety: the file is fetched as opaque bytes from our own stream route;
 * scripting, forms (XFA) and annotations (links included) are never
 * rendered, and nothing from the PDF becomes DOM.
 */
export default function PdfView({ fileRef, onReady, onError }: { fileRef: string; onReady: () => void; onError: () => void }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const task = getDocument({
      url: endpoints.streamUrl(fileRef),
      withCredentials: false,
      enableXfa: false,
      useWasm: false,
      useSystemFonts: true,
      disableAutoFetch: true,
      rangeChunkSize: 256 * 1024,
    });
    let alive = true;
    task.promise.then(
      (d) => {
        if (!alive) return;
        setDoc(d);
        onReady();
      },
      () => alive && onError(),
    );
    // Destroying the loading task also frees the document and its worker data.
    return () => {
      alive = false;
      setDoc(null);
      void task.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileRef]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const btn = "press inline-flex h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11 items-center justify-center rounded-lg text-white/85 hover:bg-white/10 hover:text-white disabled:opacity-30";
  return (
    <div className="relative flex h-full w-full max-w-4xl flex-col">
      {doc && (
        <div className="absolute right-3 top-2 z-10 flex items-center gap-1 rounded-lg bg-black/60 px-1 py-0.5 text-xs text-white/80">
          <button className={btn} onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))} disabled={zoom <= 0.5} aria-label="Zoom out">
            <Minus size={15} />
          </button>
          <span className="tabular w-10 text-center">{Math.round(zoom * 100)}%</span>
          <button className={btn} onClick={() => setZoom((z) => Math.min(3, z + 0.25))} disabled={zoom >= 3} aria-label="Zoom in">
            <Plus size={15} />
          </button>
          <span className="tabular px-1.5">{doc.numPages} pages</span>
        </div>
      )}
      <div ref={boxRef} className="min-h-0 flex-1 overflow-auto rounded-md" tabIndex={0} aria-label="PDF pages">
        {doc &&
          width > 0 &&
          Array.from({ length: doc.numPages }, (_, i) => <PdfPage key={i} doc={doc} n={i + 1} width={Math.floor((width - 16) * zoom)} root={boxRef} />)}
      </div>
    </div>
  );
}

function PdfPage({ doc, n, width, root }: { doc: PDFDocumentProxy; n: number; width: number; root: React.RefObject<HTMLDivElement | null> }) {
  const holder = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(n === 1);
  const [ratio, setRatio] = useState(1.414);

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => setVisible(es.some((e) => e.isIntersecting)), { root: root.current, rootMargin: "600px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!visible) return;
    let task: RenderTask | null = null;
    let cancelled = false;
    void doc.getPage(n).then((page) => {
      if (cancelled) return;
      const base = page.getViewport({ scale: 1 });
      setRatio(base.height / base.width);
      const viewport = page.getViewport({ scale: width / base.width });
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      task = page.render({
        canvas,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        annotationMode: AnnotationMode.DISABLE,
      });
      task.promise.catch(() => undefined);
    });
    return () => {
      cancelled = true;
      task?.cancel();
      // Free the bitmap of pages scrolled far away (2 GB phones, big PDFs).
      const c = canvasRef.current;
      if (c) c.width = c.height = 0;
    };
  }, [visible, doc, n, width]);

  return (
    <div ref={holder} className="mx-auto mb-3 bg-white shadow" style={{ width, height: Math.round(width * ratio) }}>
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%" }} aria-label={`Page ${n}`} />
    </div>
  );
}
