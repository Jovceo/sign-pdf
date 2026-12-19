// Copy the pdf.js runtime assets into public/. Runs automatically with
// `npm run dev` and `npm run build`, or on its own via `npm run pdfjs:assets`.
//
// src/components/sign-pdf-tool.tsx loads the worker from /pdf.worker.min.mjs
// and points pdf.js at /pdfjs/ for the four asset directories it needs:
// cmaps (CJK/CID text), standard_fonts (non-embedded standard 14),
// wasm (JBIG2/JPX images) and iccs (color profiles).
//
// The worker comes from the same package and build (modern) as the main pdf.js
// module the component imports, so the two always match. Nothing in public/ is
// committed: the files come from the pinned pdfjs-dist version.
import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("public/pdfjs", { recursive: true, force: true });
for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
  mkdirSync(`public/pdfjs/${dir}`, { recursive: true });
  cpSync(`node_modules/pdfjs-dist/${dir}`, `public/pdfjs/${dir}`, { recursive: true });
  console.log(`copied ${dir}/`);
}
copyFileSync("node_modules/pdfjs-dist/build/pdf.worker.min.mjs", "public/pdf.worker.min.mjs");
console.log("copied pdf.worker.min.mjs");
