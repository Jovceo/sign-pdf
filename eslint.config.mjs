import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Static runtime files copied from node_modules/pdfjs-dist by
    // `npm run pdfjs:assets`: a 1.2 MB minified worker plus binary assets.
    "public/**",
  ]),
]);

export default eslintConfig;
