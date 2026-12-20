# Testing

There are no unit tests. The evidence for this tool is end-to-end runs in a real Chromium, plus by-hand tests on one Android phone. Raw reports are in [`tests/evidence/`](tests/evidence/). Every number below comes from one of those files.

## By hand, on a phone (2026-11-13 to 2026-11-14)

Tested by the maintainer on an Android phone, in WeChat's built-in browser.

| Step | Result |
|---|---|
| Open a PDF | works |
| Display, including a document with Chinese text | works, after a fix (see below) |
| Draw a signature on the pad | works, after a fix (see below) |
| Download | not repeated on the phone after the fix. Placement and download are covered by the automated runs below. |

Defects found on the phone, each reproduced on desktop, fixed, and re-checked:

- A PDF with Chinese text rendered as a blank white page, with no error. Two separate causes: missing CMap files, and a JavaScript method that the WebView's engine lacks. The second one took three rounds to pin down.
- "Use this signature" gave no visible response when the pad was empty.
- The download button gave no response when the signed file could not be built.

## Offline (2026-11-09, production build)

- With a document open, the server was stopped. Typing, placing and downloading still worked. The signed file (21,776 bytes) contained the signature image. This run exposed a real defect: the signing library was only loaded when Download was clicked, so the download failed offline. It is now loaded up front.
- Harder sequence: page loaded, server stopped, and only then a file selected. Rendering, signing and the download all worked, with the counter at 0.
- A race found in review (a file opened before the worker script had finished loading) was fixed and the harder sequence re-run: passed.

## Placement: where the signature lands in the downloaded file (2026-11-14)

The preview can look right while the downloaded file is wrong, so the probe reads the image's transformation matrix out of the downloaded PDF. The click is at 75% of the page width and 70% of its height.

Before the fix, on the hosted build:

| Scenario | Expected centre (pt) | Actual centre in the file (pt) | Offset |
|---|---|---|---|
| Desktop, 1440×950 | (459, 237.6) | (290, 441.5) | 27.6% of the page width, 25.7% of its height |
| Mobile viewport, 390×844 | (459, 237.6) | (112.5, 656.5) | 56.6%, 52.9% |
| Wide page, 2100×300 pt | (1575, 90) | (290, 261.5) | 61.2%, 57.2% |

After the fix, on the hosted build (2026-11-14) and on this repository's demo build (2026-12-19):

| Scenario | Expected centre (pt) | Actual centre (pt) | Offset (pt) | Drift |
|---|---|---|---|---|
| Desktop, typed | (459, 237.6) | (458.6, 237.7) | −0.4 / +0.1 | ≤ 0.1% |
| Desktop, drawn | (459, 237.6) | (458.6, 237.7) | −0.4 / +0.1 | ≤ 0.1% |
| Mobile viewport, typed | (459, 237.6) | (459, 239.2) | 0 / +1.6 | ≤ 0.2% |
| Wide page, typed | (1575, 90) | (1573.6, 91.0) | −1.4 / +1.0 | ≤ 0.3% |

The remaining fraction of a percent comes from integer rounding of mouse and canvas pixels.

On the demo build (2026-12-19, Chromium 151.0.7922.34), all four runs also recorded: upload counter 0, no console errors, no request other than GET, and every request going to the page's own origin. Reports: `evidence/2026-12-19-demo-placement/`. The same four runs were repeated on the hosted copy on 2026-12-20, right after version 1.0.1 went live: same offsets, counter 0, no console errors; the only requests that were not GET were the two analytics beacons. Reports: `evidence/2026-12-20-hosted-v1.0.1/`. The hosted runs, including the "before" ones: `evidence/2026-11-14-hosted-placement-raw.json`.

## Size (2026-11-15 hosted, 2026-12-19 demo)

Each document was opened, signed on the first page and downloaded.

| Document | Signed output, hosted build | Signed output, demo build | Upload counter |
|---|---|---|---|
| 1.26 MB, 2 pages, image-heavy | 1,319,484 bytes | 1,320,593 bytes | 0 |
| about 12.5 MB, 8 pages, image-heavy | 13,164,917 bytes | 13,167,542 bytes | 0 |
| about 62.8 MB, 40 pages, image-heavy | 65,811,828 bytes | 65,816,670 bytes | 0 |
| 0.15 MB, 200 pages, text only | 114,639 bytes | 112,635 bytes | 0 |

The fixtures are regenerated for each run, which is why the two columns differ slightly. So there is no size wall up to 62.8 MB and no page-count wall up to 200 pages, in these runs. Larger files were not tried. The timings in these reports are not comparable between documents and should not be quoted; the result rests on the output files.

Each demo run logs one empty "Uncaught" page error per document. It comes from the probe's synthetic pointer events, not from the tool: the placement probe, which uses real mouse input, logs none.

Reports: `evidence/2026-11-15-hosted-size-results.json`, `evidence/2026-12-19-demo-size-results.json`.

## Other checks on the demo build (2026-12-19)

| Check | Result |
|---|---|
| Network switched off after the page loaded, before choosing a file | open, sign, download all work. Signed file 22,874 bytes with the signature image in it. Counter 0. |
| PDF that needs a password to open | not opened. Message: "This PDF is password-protected. Remove the password first, then sign it here." |
| PDF that opens without a password but is encrypted (permissions password only) | opens; Download says "This PDF is password-protected (encrypted), so the signed copy cannot be built. Remove the protection first, then sign it here." |
| PDF with Chinese text (CID-keyed font) | renders. Screenshot: `evidence/2026-12-19-demo-chinese-text-canvas.png` |
| 200-page document, Next twice | "Page 3 / 200" is drawn, Prev is enabled |
| Download before placing anything | "First tap the page to place your signature — then download." |
| File selected before the page's script has loaded | **ignored, with no message.** Found here and fixed on 2026-12-20, see the next section. |

Report: `evidence/2026-12-19-demo-extra-checks.json`.

## Files picked before the page's script has loaded (2026-12-20)

The drop zone is server-rendered, so the file picker can be used before React has attached the input's handler. Until 2026-12-20 such a file was ignored without any message. The native input keeps the selection and survives hydration, so the component now looks at it when it mounts and opens what the user already chose.

`tests/early-pick-probe.mjs` holds back the script chunks, selects a file meanwhile, lets the scripts through and waits up to 45 s for the editor. A control run selects the file after the page has loaded.

| Build | File picked while the scripts were held back | Control run | Second document afterwards |
|---|---|---|---|
| Without the fix | editor never appeared (45 s), drop zone still shown | opens in 167 ms | not run |
| With the fix | opens 479 ms after the scripts were released | opens in 141 ms | opens |

Same probe, same Chromium 151.0.7922.34, one run each. Reports: `evidence/2026-12-20-early-pick/`. The four placement scenarios are unchanged by the fix.

Re-checked on the hosted copy right after version 1.0.1 went live there (2026-12-20): the early pick opened 3,025 ms after the scripts were released (the chunks and the worker come over a real network), the control run in 128 ms, and a second document opened normally. During each run the hosted page made two requests that are not GET: one to Google Analytics and one to the Cloudflare beacon described in the README. Reports: `evidence/2026-12-20-hosted-v1.0.1/`.

Not covered: a file dropped onto the page before the script has loaded. Nothing stops the browser's default behaviour there, which is to open the PDF and leave the page.

## Known gaps

- No iOS/Safari and no Firefox testing.
- The automated mobile runs use a 390×844 viewport and DOM events, not a real touch screen.
- The on-device check covered opening, display, drawing and arming the signature, not the download.
- A file dropped onto the page before the page's script has loaded is not handled: the browser opens the PDF and leaves the page. The file-picker path has been handled since 2026-12-20.
- No independent security audit.

## Re-running

```sh
npm install
npm run build
python -m http.server 4173 --bind 127.0.0.1 --directory out
```

The probes need `playwright-core` and a Chromium binary. Either let Playwright download Chromium, or point `CHROME_PATH` at a browser that is already installed.

```sh
npm i --no-save playwright-core
npx playwright install chromium
```

Placement:

```sh
node tests/placement-probe.mjs http://127.0.0.1:4173/ desktop my-run
SIG_MODE=draw node tests/placement-probe.mjs http://127.0.0.1:4173/ desktop my-run-draw
node tests/placement-probe.mjs http://127.0.0.1:4173/ mobile my-run
PAGE_W=2100 PAGE_H=300 node tests/placement-probe.mjs http://127.0.0.1:4173/ desktop my-run-wide
```

File picked before the page's script has loaded (exits non-zero if the editor does not appear):

```sh
node tests/early-pick-probe.mjs http://127.0.0.1:4173/ my-run
```

Size (opens a visible browser window; fixtures need Python 3 with `reportlab` and `pillow`):

```sh
python tests/mkfixtures.py tests/.fixtures
node tests/size-probe.mjs http://127.0.0.1:4173/ my-run
```

Output goes to `tests/.out/`, which is not committed. The placement probe against the hosted copy works the same way: pass `https://ainosignup.com/tools/sign-pdf` as the URL.
