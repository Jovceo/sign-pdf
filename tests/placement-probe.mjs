// Placement probe: a real Chromium end-to-end run of the tool.
//
//   node tests/placement-probe.mjs <url> <desktop|mobile> <tag>
//   SIG_MODE=draw node tests/placement-probe.mjs <url> desktop draw
//   PAGE_W=2100 PAGE_H=300 node tests/placement-probe.mjs <url> desktop wide
//
// It records where the user clicked, where the PREVIEW puts the signature, and
// where the DOWNLOADED PDF actually draws it (composed `cm` matrix). The PDF
// is built in-browser; the probe also reads the on-page upload counter and
// lists every origin the page talked to.
//
// Needs `playwright-core` and a Chromium binary (see TESTING.md), or point
// PLAYWRIGHT_CORE / CHROME_PATH at a local copy. pdf-lib comes with the repo.
// Fixture, signed PDF, screenshot and report go to tests/.out/ (gitignored).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const PAGE_URL = process.argv[2];
if (!PAGE_URL || !/^https?:\/\//.test(PAGE_URL)) {
  console.error("usage: node tests/placement-probe.mjs <url> <desktop|mobile> <tag>");
  process.exit(1);
}
const VIEW = process.argv[3] || "desktop";
const TAG = process.argv[4] || "run";
const CHROME = process.env.CHROME_PATH || undefined;
const OUT_DIR = path.join(ROOT, "tests", ".out");
fs.mkdirSync(OUT_DIR, { recursive: true });
const FIXTURE = path.join(OUT_DIR, ".placement-fixture.pdf");
const OUT_PDF = path.join(OUT_DIR, `placement-${TAG}-${VIEW}.pdf`);
const OUT_JSON = path.join(OUT_DIR, `placement-${TAG}-${VIEW}.json`);

const W = Number(process.env.PAGE_W || 612);
const H = Number(process.env.PAGE_H || 792);

async function makeFixture() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let x = 0; x <= W; x += 100) {
    page.drawLine({ start: { x, y: 0 }, end: { x, y: H }, thickness: 0.5, color: rgb(0.85, 0.85, 0.85) });
    page.drawText(String(x), { x: x + 2, y: H - 14, size: 8, font, color: rgb(0.4, 0.4, 0.4) });
  }
  for (let y = 0; y <= H; y += 100) {
    page.drawLine({ start: { x: 0, y }, end: { x: W, y }, thickness: 0.5, color: rgb(0.85, 0.85, 0.85) });
    page.drawText(String(y), { x: 2, y: y + 2, size: 8, font, color: rgb(0.4, 0.4, 0.4) });
  }
  page.drawText(`placement probe fixture - ${W}x${H} pt`, { x: 40, y: H - 40, size: 12, font });
  fs.writeFileSync(FIXTURE, await doc.save());
}

// PDF `cm` concatenates by PRE-multiplying the CTM (CTM = M_new x CTM).
// pdf-lib emits translate -> identity -> scale -> identity -> /Im Do, so the
// composed CTM is [width, 0, 0, height, x, y].
function premultiply(n, old) {
  const [a2, b2, c2, d2, e2, f2] = n;
  const [a1, b1, c1, d1, e1, f1] = old;
  return [
    a2 * a1 + b2 * c1,
    a2 * b1 + b2 * d1,
    c2 * a1 + d2 * c1,
    c2 * b1 + d2 * d1,
    e2 * a1 + f2 * c1 + e1,
    e2 * b1 + f2 * d1 + f1,
  ];
}

function imageTransforms(buf) {
  const raw = buf.toString("latin1");
  const found = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = re.exec(raw))) {
    let text;
    try {
      text = zlib.inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
    } catch {
      text = m[1];
    }
    if (!/\/Image[^\s]*\s+Do/.test(text)) continue;
    const head = text.slice(0, text.search(/\/Image[^\s]*\s+Do/));
    const cmRe = /(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+cm/g;
    let ctm = [1, 0, 0, 1, 0, 0];
    const parts = [];
    let c;
    while ((c = cmRe.exec(head))) {
      const n = c.slice(1, 7).map(Number);
      parts.push(n);
      ctm = premultiply(n, ctm);
    }
    found.push({ ctm, parts, context: head.slice(-200) });
  }
  return found;
}

async function run() {
  await makeFixture();
  const viewport = VIEW === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 950 };
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport,
    deviceScaleFactor: 1,
    locale: "en-US",
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const outbound = [];
  const requestOrigins = {};
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push("console: " + m.text().slice(0, 200)); });
  page.on("request", (r) => {
    let origin = "(unparsable url)";
    try { origin = new URL(r.url()).origin; } catch { /* keep the label */ }
    requestOrigins[origin] = (requestOrigins[origin] || 0) + 1;
    if (r.method() !== "GET" && r.method() !== "HEAD") {
      outbound.push({ method: r.method(), url: r.url().slice(0, 160), postSize: (r.postData() || "").length });
    }
  });

  const report = { url: PAGE_URL, view: VIEW, tag: TAG, viewport, consoleErrors, outbound, requestOrigins };
  try {
    const resp = await page.goto(PAGE_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    report.http = resp.status();
    await page.getByText("Drop your PDF here to sign it").waitFor({ timeout: 30000 });
    // That text is server-rendered, so it is visible BEFORE React has attached
    // the file input's handler - a file set too early is silently ignored (seen
    // once on a cold cache). The mount effect fetches the worker, so "no network
    // activity" is a reliable hydration signal for this page.
    await page.waitForLoadState("networkidle");

    await page.locator('input[type="file"]').setInputFiles(FIXTURE);
    await page.getByText(/Page 1 \/ 1/).waitFor({ timeout: 30000 });
    await page.waitForFunction(
      () => [...document.querySelectorAll("canvas")].some((c) => c.width > 500),
      null,
      { timeout: 30000 },
    );
    // wait for actual ink (grid lines) so we know rendering finished
    await page.waitForFunction(
      () => {
        const c = document.querySelector("canvas");
        if (!c || !c.width) return false;
        const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let dark = 0;
        for (let i = 0; i < d.length; i += 4000) if (d[i] < 210) dark++;
        return dark > 0;
      },
      null,
      { timeout: 30000 },
    );

    // signature: typed by default, or a drawn stroke when SIG_MODE=draw
    report.sigMode = process.env.SIG_MODE || "type";
    if (report.sigMode === "draw") {
      const pad = page.locator("canvas").nth(1);
      await pad.scrollIntoViewIfNeeded();
      const bb = await pad.boundingBox();
      await page.mouse.move(bb.x + 50, bb.y + bb.height / 2);
      await page.mouse.down();
      await page.mouse.move(bb.x + bb.width - 60, bb.y + bb.height / 2 + 25, { steps: 14 });
      await page.mouse.up();
    } else {
      await page.getByRole("button", { name: "Type", exact: true }).click();
      await page.locator("#sign-pdf-type-name").fill("Test Signature");
    }
    report.sigReadyText = await page.locator("text=Signature ready").first().innerText().catch(() => null);

    const canvas = page.locator("canvas").first();
    await canvas.scrollIntoViewIfNeeded();
    const box = await canvas.boundingBox();
    const geom = await page.evaluate(() => {
      const c = document.querySelector("canvas");
      const r = c.getBoundingClientRect();
      return { canvasWidth: c.width, canvasHeight: c.height, rectWidth: r.width, rectHeight: r.height, rectLeft: r.left, rectTop: r.top };
    });
    report.geometry = geom;
    const fx = 0.75;
    const fy = 0.70;
    const clickX = geom.rectLeft + geom.rectWidth * fx;
    const clickY = geom.rectTop + geom.rectHeight * fy;
    report.click = { fx, fy, clickX, clickY };

    let clickMode = "real mouse";
    if (VIEW === "desktop" && box && clickX >= 0 && clickY >= 0 && clickX < viewport.width && clickY < viewport.height) {
      await page.mouse.click(clickX, clickY);
      // boundingBox y is viewport-relative and matches clientY; geometry rect is too
    } else {
      clickMode = "DOM MouseEvent (off-viewport point)";
      await page.evaluate(({ x, y }) => {
        const c = document.querySelector("canvas");
        c.parentElement.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }));
      }, { x: clickX, y: clickY });
    }
    report.clickMode = clickMode;
    await page.waitForTimeout(400);

    report.previewImages = await page.evaluate(() =>
      [...document.querySelectorAll('img[alt="Signature"]')].map((i) => ({
        left: i.style.left, top: i.style.top, width: i.style.width,
        naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight,
      })),
    );
    report.badge = await page.getByText("Document uploads this session:").locator("..").innerText();

    const [dl] = await Promise.all([
      page.waitForEvent("download", { timeout: 30000 }),
      page.getByRole("button", { name: /Download signed PDF/ }).click(),
    ]);
    await dl.saveAs(OUT_PDF);
    report.downloadName = dl.suggestedFilename();
    report.downloadBytes = fs.statSync(OUT_PDF).size;
    report.dlMessage = await page.getByText(/Signed file built|Could not build|First tap/).first().innerText().catch(() => null);
    const shot = path.join(OUT_DIR, `placement-${TAG}-${VIEW}.png`);
    report.screenshot = path.relative(ROOT, shot).split(path.sep).join("/");
    await page.screenshot({ path: shot, fullPage: false }).catch(() => {});

    const out = fs.readFileSync(OUT_PDF);
    report.imageTransforms = imageTransforms(out);
    const doc = await PDFDocument.load(out);
    const size = doc.getPage(0).getSize();
    report.outputPageSize = size;
    const expected = { x: fx * size.width, y: (1 - fy) * size.height, widthPt: 150 };
    const cm = report.imageTransforms.map((t) => t.ctm).filter((m) => m[0] > 1 && m[3] > 1);
    report.expectedCenterPt = expected;
    report.actualCentersPt = cm.map(([a, , , d, e, f]) => ({ x: e + a / 2, y: f + d / 2, widthPt: a, heightPt: d }));
    if (report.actualCentersPt.length) {
      const a = report.actualCentersPt[0];
      report.offsetPt = { dx: +(a.x - expected.x).toFixed(1), dy: +(a.y - expected.y).toFixed(1) };
      report.driftPctOfPage = {
        x: +((a.x - expected.x) / size.width * 100).toFixed(1),
        y: +((a.y - expected.y) / size.height * 100).toFixed(1),
      };
    }
    report.displayScale = +(geom.rectWidth / geom.canvasWidth).toFixed(4);
    if (report.previewImages.length) {
      report.previewWidthPct = parseFloat(report.previewImages[0].width);
      report.correctWidthPct = +((150 / size.width) * 100).toFixed(4);
    }
  } catch (e) {
    report.error = String(e && e.stack ? e.stack : e).slice(0, 1200);
    report.bodyText = await page.locator("body").innerText().then((t) => t.slice(0, 1500)).catch(() => null);
    report.canvasInfo = await page.evaluate(() => [...document.querySelectorAll("canvas")].map((c) => ({ w: c.width, h: c.height }))).catch(() => null);
    await page.screenshot({ path: path.join(OUT_DIR, `placement-${TAG}-${VIEW}-error.png`) }).catch(() => {});
  } finally {
    fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    await browser.close();
  }
}

run();
