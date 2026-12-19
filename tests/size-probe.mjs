// Size probe: four-tier end-to-end run (about 1 MB, 10 MB and 60 MB of image-
// heavy pages, plus a 200-page text-only document).
//
//   node tests/size-probe.mjs <url> <tag> [--fixtures <dir>]
//
// Fixtures are not committed. Generate them first (needs Python 3 with
// reportlab and pillow):
//   python tests/mkfixtures.py tests/.fixtures
//
// Per tier it measures: time until the editor appears and until the first page
// has ink (uniform full-canvas dark-pixel sampling - do not vary the region
// between tiers, a first run made the ink timing incomparable by changing
// regions), signed output bytes, upload counter, console errors. Requires
// `playwright-core` and a Chromium binary (same setup as placement-probe.mjs)
// and opens a visible browser window. Results go to tests/.out/ (gitignored).
//
// Fixtures are served to the page from a tiny local HTTP server started here
// (CORS open) - passing 60MB through evaluate() serialization would explode.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const url = process.argv[2];
const tag = process.argv[3] || "run";
if (!url || !url.startsWith("http")) {
  console.error("usage: node tests/size-probe.mjs <url> <tag> [--fixtures <dir>]");
  process.exit(1);
}
const fixturesDir = (() => {
  const i = process.argv.indexOf("--fixtures");
  return i > -1 && process.argv[i + 1]
    ? path.resolve(process.argv[i + 1])
    : path.resolve(__dirname, ".fixtures");
})();
if (!fs.existsSync(path.join(fixturesDir, "size-probe-1mb.pdf"))) {
  console.error(`fixtures not found in ${fixturesDir} - run: python tests/mkfixtures.py ${fixturesDir}`);
  process.exit(1);
}

// tiny CORS file server for the fixture dir (page fetches fixtures from here)
const server = http.createServer((req, res) => {
  const f = path.join(fixturesDir, path.basename(decodeURIComponent(req.url)));
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    "Content-Type": "application/pdf",
    "Access-Control-Allow-Origin": "*",
  });
  fs.createReadStream(f).pipe(res);
});
await new Promise((res) => server.listen(0, "127.0.0.1", res));
const fixtureBase = `http://127.0.0.1:${server.address().port}`;

const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const exe = process.env.CHROME_PATH || undefined;
const browser = await chromium.launch({ executablePath: exe, headless: false });
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });

const TIERS = [
  { name: "1.26MB/2p", file: "size-probe-1mb.pdf" },
  { name: "12.55MB/8p", file: "size-probe-10mb.pdf" },
  { name: "62.77MB/40p", file: "size-probe-50mb.pdf" },
  { name: "200p/0.15MB", file: "size-probe-200p.pdf" },
];

const report = { url, tag, at: new Date().toISOString(), fixtureBase, tiers: [] };

for (const tier of TIERS) {
  const fp = path.join(fixturesDir, tier.file);
  const fixtureBytes = fs.statSync(fp).size;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(7000); // chunk preload
  // hydration guard: the file input ignores selections made before React
  // attached its handler (see the note in placement-probe.mjs)
  await page.waitForLoadState("networkidle");
  // hooks: console/error capture + signed-blob size capture
  await page.evaluate(() => {
    window.__probe = { t0: null, editor: null, ink: null, blob: null, console: [] };
    const push = (...a) => window.__probe.console.push(a.map((x) => String(x).slice(0, 200)).join(" "));
    console.error = push;
    window.addEventListener("error", (e) => window.__probe.console.push("PAGEERR " + String(e.message || e.error || "empty").slice(0, 200)));
    const origCOU = URL.createObjectURL;
    URL.createObjectURL = function (b) {
      try { window.__probe.blob = b.size; } catch {}
      return origCOU.call(this, b);
    };
  });
  // inject: fetch fixture from the local server, dispatch change, start clock
  const tierResult = await page.evaluate(async (args) => {
    const { base, fname } = args;
    const resp = await fetch(base + "/" + fname);
    if (!resp.ok) return { fail: "fixture fetch " + resp.status };
    const buf = await resp.arrayBuffer();
    const input = document.querySelector('input[type="file"]');
    const dt = new DataTransfer();
    dt.items.add(new File([buf], fname, { type: "application/pdf" }));
    input.files = dt.files;
    window.__probe.t0 = performance.now();
    input.dispatchEvent(new Event("change", { bubbles: true }));
    // UNIFORM milestone: full-canvas dark-pixel count, threshold 1000 — same
    // region and threshold for every tier (2026-11-15 first run made ink_ms
    // incomparable by varying the sampled region per tier)
    await new Promise((resolve) => {
      const iv = setInterval(() => {
        const txt = document.body.innerText;
        const el = performance.now() - window.__probe.t0;
        if (!window.__probe.editor && txt.includes("Page 1 /")) window.__probe.editor = Math.round(el);
        const c = Array.from(document.querySelectorAll("canvas")).find((cc) => cc.width > 600 && cc.width !== 900);
        if (c && !window.__probe.ink) {
          const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
          let dark = 0;
          for (let j = 0; j < d.length; j += 4) if (d[j] < 128 && d[j + 1] < 128 && d[j + 2] < 128) dark++;
          if (dark > 1000) window.__probe.ink = Math.round(el);
        }
        if ((window.__probe.ink && el > 10000) || el > 60000) { clearInterval(iv); resolve(); }
      }, 250);
    });
    // draw -> arm -> place -> download
    const pad = document.querySelectorAll("canvas")[1];
    const r = pad.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const ev = (type, x, y) => pad.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: "mouse", isPrimary: true, clientX: x, clientY: y, buttons: type === "pointerup" ? 0 : 1 }));
    ev("pointerdown", cx - 60, cy);
    for (let i = 1; i <= 8; i++) ev("pointermove", cx - 60 + i * 15, cy + (i % 2 ? 18 : -18));
    ev("pointerup", cx + 60, cy);
    await new Promise((res) => setTimeout(res, 300));
    const btns = Array.from(document.querySelectorAll("button"));
    btns.find((b) => /Use this signature|Signature ready/.test(b.textContent))?.click();
    await new Promise((res) => setTimeout(res, 900));
    const doc = Array.from(document.querySelectorAll("canvas")).filter((c) => c.width > 600 && c.width !== 900)[0];
    const dr = doc.getBoundingClientRect();
    doc.parentElement.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: dr.left + dr.width / 2, clientY: dr.top + dr.height / 2 }));
    await new Promise((res) => setTimeout(res, 400));
    btns.find((b) => /Download signed PDF/.test(b.textContent))?.click();
    await new Promise((res) => setTimeout(res, 5000));
    const txt = document.body.innerText;
    return {
      blob: window.__probe.blob,
      editor: window.__probe.editor,
      ink: window.__probe.ink,
      built: (txt.split("\n").find((l) => l.includes("Signed file built")) || null),
      error: (txt.split("\n").find((l) => l.includes("Could not build")) || null),
      counter: Number((txt.match(/uploads this session:?\s*(\d+)/) || [])[1]),
      console: window.__probe.console.slice(0, 5),
    };
  }, { base: fixtureBase, fname: tier.file });
  report.tiers.push({ tier: tier.name, fixture: tier.file, fixtureBytes, ...tierResult });
  console.log(tier.name, JSON.stringify(tierResult));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(7000);
}

await browser.close();
server.close();
const outDir = path.resolve(__dirname, ".out");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `size-${tag}.json`);
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log("written:", out);
console.log(JSON.stringify(report.tiers.map((t) => ({ tier: t.tier, editor: t.editor, ink: t.ink, blob: t.blob, counter: t.counter })), null, 1));
