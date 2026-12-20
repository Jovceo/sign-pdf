# sign-pdf

Sign a PDF in the browser: draw or type a signature, place it on the page, download the signed file. The PDF is processed on your device and is not uploaded.

- **Hosted copy:** <https://ainosignup.com/tools/sign-pdf>
- **Source:** one React component, [`src/components/sign-pdf-tool.tsx`](src/components/sign-pdf-tool.tsx). This repository and the hosted page share that file (identical at the time of this release).
- **Licence:** [MIT](LICENSE)

## What it does

- Opens a PDF you drag onto the page or pick from your device.
- Signature: draw it with a mouse, finger or stylus, or type your name.
- Click anywhere on any page to place it. Place as many as you like, undo the last one, or clear all.
- Move between pages with Prev / Next.
- Download: the signature images are embedded into your original PDF. The file is named `<original name>-signed.pdf`.
- Text in Chinese renders correctly (tested with a document whose font data has to be fetched at run time). The font data for Japanese and Korean is shipped as well, but those were not tested.
- Once the page has loaded, it keeps working if the connection drops.

## What it does not do

- **It is an electronic signature, not a certified digital one.** There is no certificate, no cryptographic signature, no timestamp and no audit trail. The output shows that an image of a signature was placed on a document, not who placed it. Whether that is enough depends on the document and on where you are. A signed file can be edited afterwards like any other PDF.
- The signature has a fixed width (150 pt). It cannot be resized or rotated.
- Password-protected (encrypted) PDFs cannot be signed. If a file needs a password to open, the tool says so. If it opens without one because only a permissions password is set, the download step explains why it cannot be signed.
- No form filling, no text editing, no page reordering. It places signatures and nothing else.
- Large documents are slow, and the limit is the device's memory. See [TESTING.md](TESTING.md) for the sizes that were actually run.
- A file **dropped** onto the page before the page's script has loaded is not caught: the browser simply opens the PDF and leaves the page. A file picked with the file picker at that moment opens as soon as the script has loaded.
- Browser coverage is narrow: Chromium on desktop, a mobile-sized viewport, and one Android phone. It has not been tested on iOS/Safari or Firefox.

## Privacy: what leaves the device

Nothing about your document. The file is read into browser memory, rendered there, and the signed copy is built there. The component makes exactly one network request of its own: it fetches the pdf.js worker script from the same server the page came from. pdf.js may also fetch font and image-decoder data from that same server when a document needs it. Neither carries any part of your file.

The tool itself stores nothing: no cookies, no local storage. Closing the tab discards the file.

Two things worth knowing:

- **The on-page counter is a tripwire, not a proof.** "Document uploads this session" counts requests, made through `fetch`, `XMLHttpRequest` or `sendBeacon`, whose body appears to contain the opened file (a form entry with the same name and size, a string containing `%PDF`, or a blob or buffer of exactly the same size). Requests that do not go through those APIs, or that carry the document re-encoded to a different size, would not be counted.
- **The hosted page is not tracker-free.** ainosignup.com runs Google Analytics and a Cloudflare analytics beacon on its pages; both show up as outbound requests in the 2026-11-14 reports under `tests/evidence/`. They report page statistics, and the component has no code path that hands your document to either. This repository's demo page loads nothing from third parties, so it is the cleaner place to check the tool's behaviour.

### Check it yourself

1. Open the page, then switch your browser's developer tools to offline mode (Network tab → Offline). Open a PDF, sign it, download it. Everything works with the network off, so nothing needs to be sent for it to work.
2. Or keep the network on, open the Network tab, and sign a document. Click through the requests and look at their payloads: none contains your file.

## Run it locally

Requires Node.js 20.9 or newer.

```sh
npm install
npm run dev        # http://localhost:3000
```

Production build. The output is a folder of static files, with no server-side code:

```sh
npm run build      # writes out/
python -m http.server 4173 --bind 127.0.0.1 --directory out
```

Serve `out/` from the root of a host, not from a sub-path: the worker and the pdf.js assets are requested from root-relative paths (`/pdf.worker.min.mjs`, `/pdfjs/`).

The pdf.js runtime files are not committed. `npm run dev` and `npm run build` copy them from the pinned `pdfjs-dist` package first (`npm run pdfjs:assets` does it on its own).

### Use the component in another app

Copy `src/components/sign-pdf-tool.tsx`. It needs React, `pdfjs-dist` and `pdf-lib`, the Tailwind utilities it uses, and the pdf.js files served at the root paths above. Keep the worker from the same `pdfjs-dist` build as the main module.

## How it works

- **Rendering:** pdf.js draws the selected page to a canvas. Rendering is queued so that two renders never share one canvas, and a large page is capped at 4096 px because many mobile GPUs refuse bigger canvases.
- **Placement:** a click is converted to fractions of the displayed page and then to PDF points through pdf.js's viewport. The preview box and the stamp in the downloaded file are computed from the same rectangle, which is why they cannot disagree.
- **Signing:** pdf-lib loads the original bytes, embeds the signature PNGs and saves a new file. It refuses encrypted documents instead of writing a broken copy.
- **Offline:** the worker script is fetched once at start-up and turned into a blob URL, and both libraries are loaded up front, so the tool works after the page has loaded even if the server goes away.
- **Old engines:** the current pdf.js build calls `Map.prototype.getOrInsert` and related methods that some WebViews lack, so the component installs small polyfills on the main thread and inside the worker.

## Testing

There are no unit tests. The evidence is end-to-end runs in a real Chromium, plus by-hand tests on an Android phone. Raw reports and re-run instructions are in [TESTING.md](TESTING.md).

```sh
npm run check      # build + type check + lint
```

## Who makes this

The maintainer is Jovceo. The tool is part of [ainosignup.com](https://ainosignup.com), a site that records, from signed-out sessions, where AI tools ask you to sign up. This signer is the site's first own tool and has been live there since 14 November 2026.

- **Funding:** none for this repository. The code is MIT and free to use. The hosted copy is free today; if that changes, the hosted page will say so.
- **AI use:** most of the code was written with AI coding agents under the maintainer's direction. It was then exercised end-to-end in a real browser and by hand on an Android phone, and the defects found that way were reproduced and fixed before release (see TESTING.md). There has been no independent security audit.

## Contributing

Bug reports and pull requests are welcome. For anything security-related, please use the private route described in [SECURITY.md](SECURITY.md) instead of a public issue.

## Licence

MIT, see [LICENSE](LICENSE). The runtime dependencies are installed from npm and are not redistributed here: [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0), [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT), [Next.js](https://github.com/vercel/next.js) (MIT), [React](https://github.com/facebook/react) (MIT) and [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) (MIT).
