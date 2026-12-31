import type { StorybookConfig } from "@storybook/react-vite";
import { fileURLToPath } from "node:url";

const config: StorybookConfig = {
  framework: "@storybook/react-vite",
  stories: ["../stories/*.stories.tsx"],
  core: { disableTelemetry: true },
  viteFinal(config) {
    // Never forward a story to the Studio development proxy or build into the CLI.
    if (config.server) delete config.server.proxy;
    if (config.build) delete config.build.outDir;
    const fixture = fileURLToPath(new URL("../stories/fixtures.ts", import.meta.url));
    config.plugins = [...(config.plugins ?? []), {
      name: "synthetic-studio-api",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "../api" && importer?.includes("/src/views/")) return fixture;
      },
    }];
    return config;
  },
};
export default config;
