import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [
    nodePolyfills({
      include: ["crypto", "stream", "buffer", "process", "util", "events"],
      globals: { Buffer: true, process: true },
    }),
  ],
  define: {
    global: "globalThis",
  },
  resolve: {
    preserveSymlinks: true,
    dedupe: ["@meshsdk/core"],
  },
  optimizeDeps: {
    exclude: ["@meshsdk/core"],
  },
  server: {
    port: 5173,
  },
});
