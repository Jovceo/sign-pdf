#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate the four size-probe fixtures for size-probe.mjs.

Requires python3 + reportlab + pillow (pip install reportlab pillow).

    python tests/mkfixtures.py <output-dir>

Writes: size-probe-1mb.pdf (about 1.3 MB / 2 pages),
        size-probe-10mb.pdf (about 12.5 MB / 8 pages),
        size-probe-50mb.pdf (about 63 MB / 40 pages),
        size-probe-200p.pdf (about 0.15 MB / 200 pages).

Image-heavy tiers embed a DIFFERENT incompressible noise JPEG per page —
reportlab dedupes identical ImageReaders, so one shared image would collapse
the file to a single embedded copy (first attempt: "50MB" fixture = 1.4MB).
The 200-page tier is text-only on purpose: it isolates the page-count
variable from file size.
"""
import io, os, sys
from PIL import Image
from reportlab.pdfgen import canvas
from reportlab.lib.utils import ImageReader

# calibrate bytes-per-pixel for noise JPEG q92 once
_w = 800
_img = Image.frombytes("RGB", (_w, _w), os.urandom(_w * _w * 3))
_b = io.BytesIO(); _img.save(_b, "JPEG", quality=92)
BPP = _b.tell() / (_w * _w)

def noise_jpeg(target_kb):
    w = max(120, int(((target_kb * 1024) / BPP) ** 0.5))
    img = Image.frombytes("RGB", (w, w), os.urandom(w * w * 3))
    b = io.BytesIO(); img.save(b, "JPEG", quality=92)
    sz = b.tell()
    assert abs(sz - target_kb * 1024) <= target_kb * 1024 * 0.25, f"jpeg {sz} vs {target_kb*1024}"
    return b.getvalue()

def build_mb_pdf(path, mb, pages):
    per_page_kb = mb * 1024 / pages
    c = canvas.Canvas(path, pagesize=(612, 792))
    for p in range(pages):
        jpg = noise_jpeg(int(per_page_kb))  # distinct per page -> no dedup
        c.drawImage(ImageReader(io.BytesIO(jpg)), 60, 120, width=492, height=560)
        c.setFont("Helvetica", 14)
        c.drawString(60, 760, f"Size probe {mb}MB fixture - page {p+1}/{pages}")
        c.drawString(60, 100, "If you can read this, the PDF is intact.")
        c.showPage()
    c.save()

def build_200p(path):
    c = canvas.Canvas(path, pagesize=(612, 792))
    for p in range(200):
        c.setFont("Helvetica-Bold", 18)
        c.drawString(60, 750, f"Page-count probe - page {p+1} of 200")
        c.setFont("Helvetica", 10)
        for line in range(28):
            c.drawString(60, 720 - line * 18, f"Line {line+1}: page-count stress fixture, filler text for the rendering load.")
        c.showPage()
    c.save()

def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "."
    os.makedirs(out, exist_ok=True)
    build_mb_pdf(os.path.join(out, "size-probe-1mb.pdf"), 1, 2)
    build_mb_pdf(os.path.join(out, "size-probe-10mb.pdf"), 10, 8)
    build_mb_pdf(os.path.join(out, "size-probe-50mb.pdf"), 50, 40)
    build_200p(os.path.join(out, "size-probe-200p.pdf"))
    for f in ["size-probe-1mb.pdf", "size-probe-10mb.pdf", "size-probe-50mb.pdf", "size-probe-200p.pdf"]:
        print(f, round(os.path.getsize(os.path.join(out, f)) / 1048576, 2), "MB")

if __name__ == "__main__":
    main()
