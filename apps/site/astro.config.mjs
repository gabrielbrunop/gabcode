import { defineConfig } from "astro/config";

// Under `vp run`, Vite+'s loadEnv reports every variable to the task cache, so any env difference
// would rerun the build. Without the runner client, loadEnv reads process.env directly.
delete process.env.VP_RUN_NODE_CLIENT_PATH;

export default defineConfig({
  site: "https://gabcode.dev",
  // Pages are served as /privacy, not /privacy/, and the docs build is mounted at /docs.
  trailingSlash: "never",
  build: { format: "file" },
  server: { port: Number(process.env.PORT ?? 4190) },
});
