import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  serverExternalPackages: ["pg-boss", "xlsx", "mammoth", "word-extractor"],
  turbopack: {
    // ~/package-lock.json sits above this repo. Without an explicit root,
    // Turbopack resolves loaders outside qa-lens and globals.css fails to compile.
    root: path.join(import.meta.dirname),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
