import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  reactStrictMode: true,
  allowedDevOrigins: ["192.168.1.106", "*.168.1.106"],

  // Pin the workspace root. Without this, Next infers it from the nearest lockfile and picks
  // F:\bharath  Cycle\package-lock.json — the PARENT folder, which holds six sibling projects
  // (bch-service, bch-service-app, bch-store-analytics, bike-inventory, Buildline, personal)
  // and four node_modules trees. Turbopack then resolves and watches all of it on every
  // compile. Pinning it to this directory is the single biggest dev-speed win here.
  turbopack: {
    root: __dirname,
  },
  compress: true,
  experimental: {
    optimizePackageImports: ["lucide-react", "date-fns"],
  },

  // Categories became a child of Stock Management and moved /more/categories -> /categories
  // so its URL matches its place in the tree (beside /product-types). Nothing in src/ linked
  // to the old path, but it was reachable from the More menu for months, so bookmarks exist.
  //
  // A config redirect rather than a page that calls redirect(): this answers 308 at the edge
  // with no route entry, no React bundle and no flash of a loading shell.
  async redirects() {
    return [
      { source: "/more/categories", destination: "/categories", permanent: true },
    ];
  },
};

export default nextConfig;
