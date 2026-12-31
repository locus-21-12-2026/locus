import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: "../cli/dist/studio", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    cors: false,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4321",
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (outgoing, req) => {
            // Only translate a same-origin Studio POST. Preserve foreign origins for rejection.
            if (req.headers.origin === `http://${req.headers.host}` &&
                /^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? "")) {
              outgoing.setHeader("origin", "http://127.0.0.1:4321");
            }
          });
        },
      },
    },
  },
});
