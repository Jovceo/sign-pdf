"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Placement = {
  id: number;
  pageIndex: number; // 0-based
  xPt: number; // PDF points, origin bottom-left
  yPt: number;
  widthPt: number;
  dataUrl: string;
  aspect: number; // height / width of the signature image
  // Overlay box, all four corners expressed in the rendered page's own
  // percentages. Stored (rather than recomputed from width) so the preview
  // and the downloaded stamp use exactly the same rectangle.
  leftPct: number; // top-left x, % of rendered page width
  topPct: number; // top-left y, % of rendered page height
  widthPct: number; // % of rendered page width
  heightPct: number; // % of rendered page height
};

type LoadedFile = {
  name: string;
  size: number;
  bytes: Uint8Array;
};

type Phase = "idle" | "loading" | "signing";

const SIGNATURE_WIDTH_PT = 150;

// Map/WeakMap upsert methods (TC39 proposal, shipped in the newest engines
// only). pdfjs-dist's modern build calls them with no polyfill, so engines
// without the proposal — WeChat's XWeb WebView, any older Chromium — throw
// "getOrInstallComputed is not a function" mid-render (reproduced verbatim
// 2026-11-13 by deleting the method on desktop). Installed in BOTH realms:
//   main   — module scope below, runs before the dynamic pdf.js import
//   worker — prepended to the blob the worker is built from (see preload)
// Guards make it a no-op where the methods already exist.
function installUpsertPolyfills() {
  function upsert(map: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (map.has(key)) return map.get(key);
    map.set(key, value);
    return value;
  }
  function upsertComputed(map: Map<unknown, unknown>, key: unknown, cb: (k: unknown) => unknown) {
    if (map.has(key)) return map.get(key);
    const value = cb(key);
    map.set(key, value);
    return value;
  }
  const M = Map.prototype as unknown as Record<string, unknown>;
  const W = WeakMap.prototype as unknown as Record<string, unknown>;
  if (!M.getOrInsert) M.getOrInsert = function (this: Map<unknown, unknown>, key: unknown, value: unknown) { return upsert(this, key, value); };
  if (!M.getOrInsertComputed) M.getOrInsertComputed = function (this: Map<unknown, unknown>, key: unknown, cb: (k: unknown) => unknown) { return upsertComputed(this, key, cb); };
  if (!W.getOrInsert) W.getOrInsert = function (this: WeakMap<object, unknown>, key: object, value: unknown) { return upsert(this as Map<unknown, unknown>, key, value); };
  if (!W.getOrInsertComputed) W.getOrInsertComputed = function (this: WeakMap<object, unknown>, key: object, cb: (k: unknown) => unknown) { return upsertComputed(this as Map<unknown, unknown>, key, cb); };
}
installUpsertPolyfills();
// same source ships into the worker blob — single source of truth
const WORKER_UPSERT_POLYFILL = ";(" + installUpsertPolyfills.toString() + ")();";



export function SignPdfTool() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<LoadedFile | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [uploadCount, setUploadCount] = useState(0);
  const [sigMode, setSigMode] = useState<"draw" | "type">("draw");
  const [typeName, setTypeName] = useState("");
  const [placements, setPlacements] = useState<Placement[]>([]);
  // render failures must never be a silent white page (that is how the CJK
  // blank-page bug reached a real user unnoticed)
  const [renderError, setRenderError] = useState<string | null>(null);
  // signature arming feedback: applySignature used to write refs with ZERO
  // visible response, so "Use this signature" looked dead (2026-11-13 report)
  const [sigReady, setSigReady] = useState(false);
  const [sigMsg, setSigMsg] = useState<string | null>(null);
  // guards against silently arming (and overwriting) a blank pad
  const padHasInkRef = useRef(false);
  // download feedback: download() was an unguarded async void — any failure
  // (pdf-lib cannot load encrypted PDFs, chunk fetch, save) died silently and
  // the button looked dead, exactly like the render bug before its banner
  const [dlBusy, setDlBusy] = useState(false);
  const [dlMsg, setDlMsg] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const pdfDocRef = useRef<unknown>(null); // pdf.js PDFDocumentProxy
  const fileRef = useRef<LoadedFile | null>(null);
  // the native file input, so a file picked before the handlers were attached
  // can be picked up on mount (see the effect after loadFile)
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const placementsRef = useRef<Placement[]>([]);
  const idRef = useRef(0);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const sigDataUrlRef = useRef<string | null>(null);
  // Always set synchronously when a signature is armed (see applySignature).
  // It used to be filled by an Image.onload callback, so a fast tap right
  // after typing/drawing stamped with the stale default aspect.
  const sigAspectRef = useRef(0.3);
  // Resolves once both chunks and the worker blob are ready. loadFile awaits it so
  // a fast user on a slow connection cannot open a file before workerSrc is set.
  const preloadRef = useRef<Promise<void> | null>(null);

  // placeAt only ever checked sigDataUrlRef, so clearing the pad, emptying the
  // typed name, or opening another document left an invisible armed signature
  // that kept stamping. Every disarm must clear the ref, not just the badge.
  const disarmSignature = useCallback(() => {
    sigDataUrlRef.current = null;
    setSigReady(false);
    setSigMsg(null);
  }, []);
  const resetSignatureState = useCallback(() => {
    disarmSignature();
    padHasInkRef.current = false;
    sigAspectRef.current = 0.3;
    setTypeName("");
    setSigMode("draw");
    setDlMsg(null);
  }, [disarmSignature]);

  placementsRef.current = placements;

  // ---------------------------------------------------------------------------
  // Request counter: wraps fetch / XHR / sendBeacon and counts any request that
  // carries the loaded document (by name or exact byte size). The badge on the
  // page shows this number - it must stay 0 for the client-side claim to hold.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const w = window as unknown as {
      __signPdfHooked?: boolean;
      __origFetch?: typeof fetch;
      __origXhrOpen?: typeof XMLHttpRequest.prototype.open;
      __origXhrSend?: typeof XMLHttpRequest.prototype.send;
      __origBeacon?: typeof navigator.sendBeacon;
    };
    if (w.__signPdfHooked) return;
    w.__signPdfHooked = true;

    const xhrMeta = new WeakMap<XMLHttpRequest, string>();

    const carriesDocument = (body: unknown): boolean => {
      const f = fileRef.current;
      if (!f) return false;
      try {
        if (typeof body === "string") return body.includes("%PDF");
        if (body instanceof FormData) {
          for (const [, v] of body.entries()) {
            if (v instanceof File && v.name === f.name && v.size === f.size) return true;
          }
          return false;
        }
        if (body instanceof Blob) return body.size === f.size;
        if (body instanceof ArrayBuffer) return body.byteLength === f.size;
        return false;
      } catch {
        return false;
      }
    };

    const bump = () => setUploadCount((n) => n + 1);

    w.__origFetch = window.fetch;
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const [, init] = args;
      if (init?.body && carriesDocument(init.body)) bump();
      return w.__origFetch!(...args);
    };
    w.__origXhrOpen = XMLHttpRequest.prototype.open;
    w.__origXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...openArgs: unknown[]) {
      xhrMeta.set(this, String(openArgs[0]));
      return (w.__origXhrOpen as (...a: unknown[]) => void).apply(this, openArgs);
    } as typeof XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      if (body && carriesDocument(body)) bump();
      return w.__origXhrSend!.call(this, body);
    } as typeof XMLHttpRequest.prototype.send;
    if (navigator.sendBeacon) {
      w.__origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (url, data) => {
        if (data && carriesDocument(data)) bump();
        return w.__origBeacon!(url, data);
      };
    }
    return () => {
      if (w.__origFetch) window.fetch = w.__origFetch;
      if (w.__origXhrOpen) XMLHttpRequest.prototype.open = w.__origXhrOpen;
      if (w.__origXhrSend) XMLHttpRequest.prototype.send = w.__origXhrSend;
      if (w.__origBeacon) navigator.sendBeacon = w.__origBeacon;
      w.__signPdfHooked = false;
    };
  }, []);

  // ---------------------------------------------------------------------------
  // Mount-time preload: both chunks + the worker as a blob URL, so the tool
  // works offline after the page itself has loaded (verified by the harder
  // offline sequence: page load -> server killed -> file selected -> sign).
  // ---------------------------------------------------------------------------
  useEffect(() => {
    preloadRef.current = (async () => {
      // Stay on the MODERN build: it demonstrably renders CJK samples with the
      // asset URLs configured, while the legacy build silently painted a blank
      // page for the same file (observed 2026-11-13, cause unknown). XWeb
      // compatibility comes from OUR upsert polyfills instead — main thread at
      // module scope (already installed), worker via the blob prefix below.
      const [pdfjs] = await Promise.all([import("pdfjs-dist"), import("pdf-lib")]);
      // prepend the polyfill to the worker source: the worker realm is where
      // the render actually runs, and blob workers have no other injection point
      const workerCode = await (await fetch("/pdf.worker.min.mjs")).text();
      const blob = new Blob([WORKER_UPSERT_POLYFILL + workerCode], {
        type: "text/javascript",
      });
      pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
    })().catch(() => {
      // preload is an optimization; failures surface when the user actually opens a file
    });
  }, []);

  // ---------------------------------------------------------------------------
  // PDF loading and rendering (pdf.js, worker from the mount-time blob URL)
  // ---------------------------------------------------------------------------
  // Renders are serialized through this chain: pdf.js throws "Cannot use the
  // same canvas during multiple render() operations" when two overlap — on a
  // phone, where a font-heavy page takes seconds, flipping pages mid-render
  // is enough to trigger it. The chain makes every render wait for the
  // previous one to settle; an in-flight task is also cancelled so the wait
  // stays short.
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  const renderSeqRef = useRef(0);
  const renderPage = useCallback(
    (doc: unknown, index: number) => {
      const myId = ++renderSeqRef.current;
      // cancel the in-flight render NOW so the chain advances quickly; the
      // cancelled task's rejection is swallowed inside its own run
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // already settled
        }
        renderTaskRef.current = null;
      }
      const run = async () => {
        // latest-wins: a newer call is already queued, skip this page entirely
        if (myId !== renderSeqRef.current) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        setRenderError(null);
        const pdf = doc as {
          getPage: (n: number) => Promise<{
            getViewport: (o: { scale: number }) => { width: number; height: number };
            render: (o: {
              canvasContext: CanvasRenderingContext2D;
              viewport: unknown;
            }) => { promise: Promise<unknown>; cancel: () => void };
            getViewportForPlacements?: never;
          }>;
          numPages: number;
        };
        try {
          const page = await pdf.getPage(index + 1);
          if (myId !== renderSeqRef.current) return;
          // fixed 2x internal resolution, clamped to a 4096px ceiling: many mobile
          // GPUs refuse canvases beyond that and would show nothing instead
          const unit = page.getViewport({ scale: 1 });
          const scale = Math.min(2, 4096 / Math.max(unit.width, unit.height));
          const viewport = page.getViewport({ scale });
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = "100%";
          canvas.style.height = "auto";
          const task = page.render({ canvasContext: ctx, viewport });
          renderTaskRef.current = task;
          await task.promise;
          if (myId === renderSeqRef.current) renderTaskRef.current = null;
        } catch (e) {
          if (myId === renderSeqRef.current) renderTaskRef.current = null;
          // a cancelled task is us making room for the next page — not an error
          if ((e as { name?: string })?.name === "RenderingCancelledException") return;
          if (myId !== renderSeqRef.current) return;
          const detail = String((e as { message?: string })?.message ?? e).slice(0, 90);
          setRenderError(
            "We opened this document but could not draw page " +
              (index + 1) +
              ". Try re-opening the file — and if it keeps failing, check your connection (some PDFs fetch extra font files on first open). — reported: " +
              detail,
          );
        }
      };
      renderChainRef.current = renderChainRef.current.then(run, run);
    },
    [],
  );

  const loadFile = useCallback(
    async (file: File) => {
      setError(null);
      setPhase("loading");
      setPlacements([]);
      // a new document is a clean slate: no signature from the previous one
      resetSignatureState();
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const loaded = { name: file.name, size: file.size, bytes };
        fileRef.current = loaded;
        setFile(loaded);
        const pdfjs = await import("pdfjs-dist");
        // Wait for the mount-time preload (worker blob included). Already resolved in
        // the normal case, so this costs one microtask; it only delays the case where
        // the user picked a file before the 1.2MB worker finished downloading.
        await preloadRef.current;
        // The worker runs from a blob URL (offline preload), so a path-absolute
        // asset URL like "/pdfjs/cmaps/" is unresolvable inside it — fetch throws
        // "Failed to parse URL" and every CJK glyph renders blank. The URLs must
        // be absolute; document.baseURI keeps this correct under any base path.
        const assetBase = new URL("/pdfjs/", document.baseURI).href;
        // pass a copy: pdf.js transfers the buffer to its worker
        const doc = await pdfjs.getDocument({
          data: bytes.slice(),
          // CJK PDFs use CID-keyed fonts decoded via Adobe CMaps; without these
          // the page renders as blank white paper (reproduced with a Chinese
          // CID sample 2026-11-13). All four asset dirs are static files in
          // /public/pdfjs/ — same-origin, no user data, refresh with
          // `npm run pdfjs:assets` when upgrading pdfjs-dist.
          cMapUrl: assetBase + "cmaps/",
          cMapPacked: true,
          standardFontDataUrl: assetBase + "standard_fonts/",
          wasmUrl: assetBase + "wasm/",
          iccUrl: assetBase + "iccs/",
          // main-thread font/CMap fetching: the classic pdf.js configuration —
          // not subject to blob-worker fetch quirks on older engines (XWeb)
          useWorkerFetch: false,
        }).promise;
        pdfDocRef.current = doc;
        const count = (doc as { numPages: number }).numPages;
        setPageCount(count);
        setPageIndex(0);
        setPhase("signing");
        // rendering happens in the effect below once the canvas is mounted
        // preload the pdf-lib chunk NOW (while online) so the download works offline
        void import("pdf-lib").catch(() => {
          // Offline or chunk unavailable: the download step will surface a clear
          // error instead. Swallow here so the console stays clean - this prefetch
          // is an optimisation, not a requirement.
        });
      } catch (e) {
        setPhase("idle");
        const name = (e as { name?: string })?.name ?? "";
        if (name === "PasswordException") {
          setError("This PDF is password-protected. Remove the password first, then sign it here.");
        } else {
          setError("This file could not be opened as a PDF. Make sure it is a valid PDF document.");
        }
      }
    },
    [renderPage, resetSignatureState],
  );

  // A file picked BEFORE React attached the onChange handler (slow connection,
  // fast user) used to be ignored without a word: nothing was listening, and
  // the page just sat on the drop zone. The native input keeps that selection
  // and survives hydration, so on mount we look at it and open what the user
  // already chose. Reproduced on 2026-12-19 by holding back the script chunks.
  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const picked = input.files?.[0];
    if (!picked) return;
    input.value = "";
    void loadFile(picked);
  }, [loadFile]);

  const goToPage = useCallback(
    (index: number) => {
      if (!pdfDocRef.current || index < 0 || index >= pageCount) return;
      setPageIndex(index);
    },
    [pageCount],
  );

  // render whenever the editor mounts or the page changes - the canvas element
  // only exists after React commits the "signing" phase, so rendering must run
  // as an effect, never inline in the state updater
  useEffect(() => {
    if (phase !== "signing" || !pdfDocRef.current) return;
    const t = setTimeout(() => {
      void renderPage(pdfDocRef.current, pageIndex);
    }, 30);
    return () => clearTimeout(t);
  }, [phase, pageIndex, renderPage]);

  // ---------------------------------------------------------------------------
  // Signature creation (draw on canvas, or type with a handwriting font)
  // ---------------------------------------------------------------------------
  const initDrawCanvas = useCallback(() => {
    const cv = drawCanvasRef.current;
    if (!cv) return;
    // A bare <canvas> is 300x150 by default, so the old `if (cv.width) return`
    // guard skipped initialisation entirely: strokes were hairline 1px lines
    // on a low-resolution, wrongly-proportioned pad. Size to the displayed
    // box (honouring DPR) and only skip when already sized — re-running must
    // never wipe ink the user has already drawn.
    const rect = cv.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    // Resizing the canvas wipes it. If ink exists (e.g. the window was
    // resized mid-signature) keep the existing bitmap instead.
    if (padHasInkRef.current) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (cv.width === w && cv.height === h) return;
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    if (ctx) {
      ctx.lineWidth = 6 * dpr;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#111827";
      ctx.fillStyle = "#111827";
    }
  }, []);

  const drawPoint = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const cv = drawCanvasRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    padHasInkRef.current = true;
    const rect = cv.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * cv.width;
    const y = ((e.clientY - rect.top) / rect.height) * cv.height;
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x, y);
  }, []);

  const clearDraw = useCallback(() => {
    const cv = drawCanvasRef.current;
    const ctx = cv?.getContext("2d");
    if (cv && ctx) ctx.clearRect(0, 0, cv.width, cv.height);
    padHasInkRef.current = false;
    disarmSignature();
  }, [disarmSignature]);

  const applySignature = useCallback((override?: string, scroll?: boolean) => {
    let dataUrl: string | null = null;
    let aspect = 0.3;
    if (sigMode === "draw") {
      // an empty pad must neither arm nor overwrite an already-armed signature
      if (!padHasInkRef.current) {
        disarmSignature();
        if (scroll) setSigMsg("Draw your signature in the box above first.");
        return;
      }
      const cv = drawCanvasRef.current;
      if (cv && cv.width > 0) {
        dataUrl = cv.toDataURL("image/png");
        aspect = cv.height / cv.width;
      }
    } else {
      const name = (override ?? typeName).trim();
      if (!name) {
        // typing back to empty must DISARM, not silently keep the old stamp
        disarmSignature();
        return;
      }
      const c = document.createElement("canvas");
      c.width = 1000;
      c.height = 300;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.font = 'italic 120px "Segoe Script", "Brush Script MT", "Comic Sans MS", cursive';
        ctx.fillStyle = "#111827";
        ctx.textBaseline = "middle";
        ctx.fillText(name, 30, 150);
        dataUrl = c.toDataURL("image/png");
        aspect = c.height / c.width;
      }
    }
    if (!dataUrl) return;
    sigDataUrlRef.current = dataUrl;
    // Synchronous: the canvas dimensions are known here. The old Image.onload
    // wrote this ref later, so an immediate tap could stamp a stretched image.
    sigAspectRef.current = aspect;
    setSigReady(true);
    setSigMsg("Signature ready — now tap the page to place it.");
    // the placement hint lives above the pad; on a phone it is scrolled away,
    // so the button click brings the page back into view (pointerup does not —
    // a multi-stroke signature would yank the view after every stroke)
    if (scroll) {
      canvasRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [sigMode, typeName, disarmSignature]);

  // ---------------------------------------------------------------------------
  // Placement: click on the rendered page stamps the active signature there
  // ---------------------------------------------------------------------------
  const placeAt = useCallback(
    async (e: React.MouseEvent<HTMLDivElement>) => {
      try {
        if (!sigReady || !sigDataUrlRef.current || !pdfDocRef.current) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        // The click arrives in CSS pixels, but the canvas is styled width:100%
        // over its internal (up to 2x) render resolution. Treating those CSS
        // pixels as pdf.js viewport pixels used to put the stamp in the wrong
        // place in the downloaded file while the percentage overlay looked
        // correct. Work in fractions of the displayed page instead.
        const fx = (e.clientX - rect.left) / rect.width;
        const fy = (e.clientY - rect.top) / rect.height;
        const page = await (pdfDocRef.current as {
          getPage: (n: number) => Promise<{
            getViewport: (o: { scale: number }) => {
              width: number;
              height: number;
              convertToPdfPoint: (x: number, y: number) => [number, number];
              convertToViewportPoint: (x: number, y: number) => [number, number];
            };
          }>;
        }).getPage(pageIndex + 1);
        const unit = page.getViewport({ scale: 1 });
        // must match the scale renderPage uses (4096px canvas ceiling)
        const scale = Math.min(2, 4096 / Math.max(unit.width, unit.height));
        const viewport = page.getViewport({ scale });
        const [xPt, yPt] = viewport.convertToPdfPoint(fx * viewport.width, fy * viewport.height);
        const aspect = sigAspectRef.current;
        const heightPt = SIGNATURE_WIDTH_PT * aspect;
        // Preview box and stamped box come from the same PDF rectangle, so
        // the overlay cannot disagree with the downloaded file.
        const tl = viewport.convertToViewportPoint(xPt - SIGNATURE_WIDTH_PT / 2, yPt + heightPt / 2);
        const br = viewport.convertToViewportPoint(xPt + SIGNATURE_WIDTH_PT / 2, yPt - heightPt / 2);
        const x0 = Math.min(tl[0], br[0]);
        const x1 = Math.max(tl[0], br[0]);
        const y0 = Math.min(tl[1], br[1]);
        const y1 = Math.max(tl[1], br[1]);
        idRef.current += 1;
        const placement: Placement = {
          id: idRef.current,
          pageIndex,
          xPt,
          yPt,
          widthPt: SIGNATURE_WIDTH_PT,
          dataUrl: sigDataUrlRef.current,
          aspect,
          leftPct: (x0 / viewport.width) * 100,
          topPct: (y0 / viewport.height) * 100,
          widthPct: ((x1 - x0) / viewport.width) * 100,
          heightPct: ((y1 - y0) / viewport.height) * 100,
        };
        setPlacements((prev) => [...prev, placement]);
      } catch (err) {
        console.error("placeAt failed:", err);
        setError("Placement failed: " + String((err as Error)?.message ?? err).slice(0, 120));
      }
    },
    [pageIndex, sigReady, setError],
  );

  // ---------------------------------------------------------------------------
  // Download: embed placements into the original bytes with pdf-lib
  // ---------------------------------------------------------------------------
  const download = useCallback(async () => {
    const f = fileRef.current;
    if (!f) return;
    // nothing placed yet: say so instead of a dead disabled button
    if (placementsRef.current.length === 0) {
      setDlMsg("First tap the page to place your signature — then download.");
      return;
    }
    setDlBusy(true);
    setDlMsg(null);
    try {
      const { PDFDocument } = await import("pdf-lib");
      // no ignoreEncryption: loading an encrypted doc would silently produce a
      // corrupt signed file — failing loudly with the message below is honest
      const pdfDoc = await PDFDocument.load(f.bytes);
      const embeddedCache = new Map<string, Awaited<ReturnType<typeof pdfDoc.embedPng>>>();
      for (const p of placementsRef.current) {
        let img = embeddedCache.get(p.dataUrl);
        if (!img) {
          img = await pdfDoc.embedPng(p.dataUrl);
          embeddedCache.set(p.dataUrl, img);
        }
        const page = pdfDoc.getPage(p.pageIndex);
        const height = p.widthPt * p.aspect;
        page.drawImage(img, {
          x: p.xPt - p.widthPt / 2,
          y: p.yPt - height / 2,
          width: p.widthPt,
          height,
        });
      }
      const out = await pdfDoc.save();
      const blob = new Blob([out as unknown as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = f.name.replace(/\.pdf$/i, "") + "-signed.pdf";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setDlMsg("Signed file built — check your downloads. Nothing was uploaded: the counter above stays at 0.");
    } catch (e) {
      const raw = String((e as { message?: string })?.message ?? e);
      // pdf-lib refuses encrypted documents outright (pdf.js renders them fine
      // with an empty user password, which is how they display but won't sign)
      if (/encrypt/i.test(raw)) {
        setDlMsg("This PDF is password-protected (encrypted), so the signed copy cannot be built. Remove the protection first, then sign it here.");
      } else {
        setDlMsg("Could not build the signed file — reported: " + raw.slice(0, 90));
      }
    } finally {
      setDlBusy(false);
    }
  }, []);

  // ---------------------------------------------------------------------------
  // File intake: drop zone + browse
  // ---------------------------------------------------------------------------
  const onDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      const file = e.dataTransfer.files?.[0];
      if (file) void loadFile(file);
    },
    [loadFile],
  );

  const undo = useCallback(() => setPlacements((prev) => prev.slice(0, -1)), []);
  const clearAll = useCallback(() => setPlacements([]), []);

  return (
    <div className="rounded-[2rem] border border-slate-200/80 bg-white p-4 shadow-[0_12px_32px_rgba(15,23,42,0.06)] sm:p-6">
      {/* live request counter - the client-side claim, verifiable in DevTools */}
      <div className="mb-4 flex items-center justify-between rounded-2xl bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900">
        <span className="font-medium">Document uploads this session:</span>
        <span className="rounded-full bg-emerald-600 px-3 py-0.5 font-semibold text-white" title="Open DevTools → Network and verify: no request carries your file.">
          {uploadCount}
        </span>
      </div>

      {phase === "idle" || phase === "loading" ? (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
          className="flex min-h-[240px] flex-col items-center justify-center rounded-3xl border-2 border-dashed border-slate-300 bg-slate-50 px-6 py-10 text-center"
        >
          {phase === "loading" ? (
            <p className="text-sm font-medium text-slate-700">Opening your PDF locally…</p>
          ) : (
            <>
              <p className="text-base font-medium text-slate-800">Drop your PDF here to sign it</p>
              <p className="mt-1 text-sm text-slate-500">It opens in your browser. Nothing is uploaded.</p>
              <label className="mt-4 inline-flex cursor-pointer items-center rounded-full bg-slate-900 px-6 py-2.5 text-sm font-semibold text-white hover:bg-slate-700">
                Select PDF file
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/pdf,.pdf"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void loadFile(file);
                    e.target.value = "";
                  }}
                />
              </label>
            </>
          )}
          {error ? <p className="mt-4 rounded-2xl bg-rose-50 px-4 py-3 text-sm text-rose-900">{error}</p> : null}
        </div>
      ) : (
        <div>
          {/* toolbar */}
          <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-slate-100 px-3 py-2">
            <span className="max-w-[180px] truncate text-xs font-medium text-slate-700">{file?.name}</span>
            <span className="text-xs text-slate-500">
              Page {pageIndex + 1} / {pageCount}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void goToPage(pageIndex - 1)}
                disabled={pageIndex === 0}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
              >
                ◀ Prev page
              </button>
              <button
                type="button"
                onClick={() => void goToPage(pageIndex + 1)}
                disabled={pageIndex >= pageCount - 1}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
              >
                Next page ▶
              </button>
              <button
                type="button"
                onClick={undo}
                disabled={placements.length === 0}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
              >
                Undo
              </button>
              <button
                type="button"
                onClick={clearAll}
                disabled={placements.length === 0}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 disabled:opacity-40"
              >
                Clear all
              </button>
            </div>
          </div>

          <p className="mt-2 text-xs text-slate-500">
            Click anywhere on the page to place your signature. Click again to place another copy.
          </p>

          {renderError ? (
            <p className="mt-2 rounded-2xl bg-rose-50 px-4 py-3 text-sm text-rose-900">{renderError}</p>
          ) : null}

          {/* document + placement overlay */}
          <div className="mt-3 flex justify-center overflow-auto rounded-2xl bg-slate-100 p-3">
            <div className="relative" onClick={placeAt} style={{ cursor: "crosshair" }}>
              <canvas ref={canvasRef} className="block rounded-lg shadow-[0_4px_16px_rgba(15,23,42,0.15)]" />
              {placements
                .filter((p) => p.pageIndex === pageIndex)
                .map((p) => (
                  <img
                    key={p.id}
                    src={p.dataUrl}
                    alt="Signature"
                    className="pointer-events-none absolute"
                    style={{
                      left: `${p.leftPct}%`,
                      top: `${p.topPct}%`,
                      width: `${p.widthPct}%`,
                      height: `${p.heightPct}%`,
                    }}
                  />
                ))}
            </div>
          </div>

          {/* signature panel */}
          <div className="mt-4 rounded-2xl border border-slate-200 p-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  disarmSignature();
                  setSigMode("draw");
                }}
                className={
                  "rounded-full px-4 py-1.5 text-sm font-medium " +
                  (sigMode === "draw" ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700")
                }
              >
                Draw
              </button>
              <button
                type="button"
                onClick={() => {
                  disarmSignature();
                  setSigMode("type");
                }}
                className={
                  "rounded-full px-4 py-1.5 text-sm font-medium " +
                  (sigMode === "type" ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-700")
                }
              >
                Type
              </button>
            </div>

            {sigMode === "draw" ? (
              <div className="mt-3">
                <canvas
                  ref={drawCanvasRef}
                  onMouseEnter={initDrawCanvas}
                  onPointerDown={(e) => {
                    initDrawCanvas();
                    drawingRef.current = true;
                    const cv = drawCanvasRef.current;
                    const ctx = cv?.getContext("2d");
                    if (cv && ctx) {
                      const rect = cv.getBoundingClientRect();
                      const x = ((e.clientX - rect.left) / rect.width) * cv.width;
                      const y = ((e.clientY - rect.top) / rect.height) * cv.height;
                      // A single tap (no pointermove) used to leave a blank
                      // pad. Leave a dot so a tap-to-sign still makes ink.
                      ctx.beginPath();
                      ctx.arc(x, y, 3 * (window.devicePixelRatio || 1), 0, Math.PI * 2);
                      ctx.fill();
                      padHasInkRef.current = true;
                      ctx.beginPath();
                      ctx.moveTo(x, y);
                    }
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    if (drawingRef.current) drawPoint(e);
                  }}
                  onPointerUp={() => {
                    drawingRef.current = false;
                    applySignature();
                  }}
                  className="h-[150px] w-full touch-none rounded-xl border-2 border-dashed border-slate-300 bg-white"
                />
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    onClick={clearDraw}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700"
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    onClick={() => applySignature(undefined, true)}
                    className={
                      "rounded-lg px-3 py-1.5 text-xs font-semibold text-white " +
                      (sigReady ? "bg-emerald-600" : "bg-slate-900")
                    }
                  >
                    {sigReady ? "✓ Signature ready" : "Use this signature"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-3">
                <label htmlFor="sign-pdf-type-name" className="text-xs font-medium text-slate-700">
                  Type your name
                </label>
                <input
                  id="sign-pdf-type-name"
                  type="text"
                  value={typeName}
                  onChange={(e) => {
                    setTypeName(e.target.value);
                    applySignature(e.target.value); // stale-closure fix: pass the fresh value
                  }}
                  placeholder="Your name"
                  className="mt-1 block w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
            )}

            <p className="mt-3 text-xs text-slate-500">
              {sigReady
                ? "Signature ready — click on the page to place it."
                : "Create a signature above, then click on the page to place it."}
            </p>
            {sigMsg ? (
              <p
                className={
                  "mt-2 rounded-xl px-3 py-2 text-xs font-medium " +
                  (sigReady ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-800")
                }
              >
                {sigMsg}
              </p>
            ) : null}
          </div>

          {/* download */}
          <button
            type="button"
            onClick={() => void download()}
            disabled={dlBusy}
            className="mt-4 w-full rounded-full bg-emerald-600 px-6 py-3 text-base font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
          >
            {dlBusy ? "Building your PDF…" : "Download signed PDF — free, no watermark"}
          </button>
          {dlMsg ? (
            <p
              className={
                "mt-2 rounded-2xl px-4 py-3 text-sm font-medium " +
                (dlMsg.startsWith("Signed file built")
                  ? "bg-emerald-50 text-emerald-800"
                  : "bg-amber-50 text-amber-800")
              }
            >
              {dlMsg}
            </p>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setPhase("idle");
              setFile(null);
              fileRef.current = null;
              setPlacements([]);
              pdfDocRef.current = null;
              resetSignatureState();
            }}
            className="mt-2 w-full rounded-full border border-slate-300 px-6 py-2 text-sm font-medium text-slate-700"
          >
            Sign another document
          </button>
        </div>
      )}
    </div>
  );
}
