import { defineConfig } from "vite";

// The build lands inside the Python package, which serves it. In development
// the Vite server proxies the API and the feed to a workbench service running
// on its default port.
const service = process.env.OPENLAPS_WORKBENCH_URL ?? "http://127.0.0.1:8091";

export default defineConfig({
  resolve: {
    // dockview-core 8 publishes its stylesheet only inside this bundle, which
    // injects it; the ES module build carries none.
    alias: { "dockview-core": "dockview-core/dist/dockview-core.js" },
  },
  build: {
    outDir: "../src/pit/workbench/static",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": service,
      "/ws": { target: service, ws: true },
    },
  },
});
