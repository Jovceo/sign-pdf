// Probe for files picked BEFORE the page's script has loaded.
//
//   node tests/early-pick-probe.mjs <url> <tag>
//
// The drop zone is server-rendered, so it can be used before React has attached
// the file input's handler. This probe holds back the script chunks, selects a
// file meanwhile, lets the scripts through and waits for the editor. The control
// run selects the file after the page has finished loading. It also checks that
// a second document can be opened afterwards, i.e. the early pick is not
// loaded twice.
//
// Needs the same setup as placement-probe.mjs (playwright-core and a Chromium
// binary). Report: tests/.out/early-pick-<tag>.json (gitignored).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { PDFDocument, StandardFonts } = require("pdf-lib");

const PAGE_URL = process.argv[2];
const TAG = process.argv[3] || "run";
if (!PAGE_URL || !/^https?:\/\//.test(PAGE_URL)) {
  console.error("usage: node tests/early-pick-probe.mjs <url> <tag>");
  process.exit(1);
}
const OUT_DIR = path.join(ROOT, "tests", ".out");
fs.mkdirSync(OUT_DIR, { recursive: true });
const FIXTURE = path.join(OUT_DIR, ".early-pick-fixture.pdf");
const OUT_JSON = path.join(OUT_DIR, `early-pick-${TAG}.json`);
const WAIT_FOR_EDITOR_MS = 45000;

async function makeFixture() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawText("early pick fixture", { x: 72, y: 720, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
  fs.writeFileSync(FIXTURE, await doc.save());
}

const editorIsOpen = () => /Page 1 \/ \d+/.test(document.body.innerText);

async function run(browser, mode) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 }, acceptDownloads: true });
  const page = await context.newPage();
  const nonGet = [];
  const pageErrors = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.method() !== "HEAD") nonGet.push(r.method() + " " + r.url().slice(0, 120));
  });
  page.on("pageerror", (e) => pageErrors.push(String(e.message).slice(0, 160)));

  let release = () => {};
  if (mode === "early") {
    const gate = new Promise((resolve) => (release = resolve));
    await page.route("**/_next/static/chunks/**", async (route) => {
      await gate;
      await route.continue();
    });
  }
  // with the chunks held back, DOMContentLoaded itself is delayed: stop at "commit"
  await page.goto(PAGE_URL, { waitUntil: mode === "early" ? "commit" : "domcontentloaded" });
  await page.getByText("Drop your PDF here to sign it").waitFor({ timeout: 30000 });
  if (mode !== "early") await page.waitForLoadState("networkidle");
  await page.locator('input[type="file"]').setInputFiles(FIXTURE);
  release();

  const started = Date.now();
  let editorAppeared = true;
  try {
    await page.waitForFunction(editorIsOpen, null, { timeout: WAIT_FOR_EDITOR_MS });
  } catch {
    editorAppeared = false;
  }
  const msUntilEditor = Date.now() - started;
  await page.waitForLoadState("networkidle");
  const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
  const result = {
    mode,
    editorAppeared,
    msUntilEditor,
    pageLabel: (body.match(/Page \d+ \/ \d+/) || [null])[0],
    dropZoneStillShown: body.includes("Drop your PDF here to sign it"),
    uploadCounter: Number((body.match(/uploads this session:\s*(\d+)/) || [])[1]),
    nonGetRequests: nonGet.length,
    pageErrors,
  };

  if (editorAppeared) {
    await page.getByRole("button", { name: "Sign another document" }).click();
    await page.waitForLoadState("networkidle");
    await page.locator('input[type="file"]').setInputFiles(FIXTURE);
    try {
      await page.waitForFunction(editorIsOpen, null, { timeout: 30000 });
      result.secondDocumentOpens = true;
    } catch {
      result.secondDocumentOpens = false;
    }
  }
  await context.close();
  return result;
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const report = { url: PAGE_URL, tag: TAG, at: new Date().toISOString(), browser: browser.version(), waitForEditorMs: WAIT_FOR_EDITOR_MS };
try {
  await makeFixture();
  report.earlyPick = await run(browser, "early");
  report.afterLoad = await run(browser, "late");
} catch (e) {
  report.error = String(e && e.stack ? e.stack : e).slice(0, 1200);
} finally {
  await browser.close();
}
report.verdict =
  report.earlyPick?.editorAppeared && report.earlyPick?.secondDocumentOpens && report.afterLoad?.editorAppeared
    ? "PASS"
    : "FAIL";
fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.verdict === "PASS" ? 0 : 1);
