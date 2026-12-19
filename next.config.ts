import type { NextConfig } from "next";

// Static export: the demo builds to plain static files in out/, with no
// server-side code at all. Serve out/ from the ROOT of any static host - the
// tool loads its pdf.js worker and assets from root-relative paths
// (/pdf.worker.min.mjs, /pdfjs/).
const nextConfig: NextConfig = {
  output: "export",
};

export default nextConfig;
