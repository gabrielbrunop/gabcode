import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { defineConfig } from "astro/config";

// Under `vp run`, Vite+'s loadEnv reports every variable to the task cache, so any env difference
// would rerun the build. Without the runner client, loadEnv reads process.env directly.
delete process.env.VP_RUN_NODE_CLIENT_PATH;

// The docs are their own Blume app, built with base /docs; the site serves its output at /docs.
const DOCS_DIST = NodePath.resolve(import.meta.dirname, "../docs/dist");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
};

// Resolves /docs/x the way the static host does: x, then x.html, then x/index.html.
function docsFile(urlPath) {
  const relative = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/+/, "");
  const base = NodePath.resolve(DOCS_DIST, relative);
  if (base !== DOCS_DIST && !base.startsWith(DOCS_DIST + NodePath.sep)) return null;
  for (const candidate of [base, `${base}.html`, NodePath.join(base, "index.html")]) {
    if (NodeFS.existsSync(candidate) && NodeFS.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const docs = {
  name: "gabcode-docs",
  hooks: {
    "astro:server:setup": ({ server, logger }) => {
      if (!NodeFS.existsSync(DOCS_DIST)) {
        logger.warn("No docs build at apps/docs/dist; run the docs build to serve /docs.");
      }
      server.middlewares.use("/docs", (req, res, next) => {
        const file = docsFile(req.url ?? "/");
        if (!file) return next();
        const type = CONTENT_TYPES[NodePath.extname(file)];
        if (type) res.setHeader("Content-Type", type);
        NodeFS.createReadStream(file).pipe(res);
      });
    },
    "astro:build:done": ({ dir }) => {
      if (!NodeFS.existsSync(DOCS_DIST)) {
        throw new Error("apps/docs/dist is missing: build the docs before the site.");
      }
      const out = NodeURL.fileURLToPath(dir);
      NodeFS.cpSync(DOCS_DIST, NodePath.join(out, "docs"), { recursive: true });
      // The host reads _headers only at the root; the docs' rules already name /docs paths.
      const docsHeaders = NodePath.join(out, "docs", "_headers");
      if (NodeFS.existsSync(docsHeaders)) {
        NodeFS.appendFileSync(NodePath.join(out, "_headers"), NodeFS.readFileSync(docsHeaders));
        NodeFS.rmSync(docsHeaders);
      }
    },
  },
};

export default defineConfig({
  site: "https://gabcode.dev",
  // Pages are served as /privacy, not /privacy/, matching the docs' own links.
  trailingSlash: "never",
  build: { format: "file" },
  server: { port: Number(process.env.PORT ?? 4190) },
  integrations: [docs],
});
