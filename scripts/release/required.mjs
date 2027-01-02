// All host suites and the promotion gate share this exact ordered list.
export const batches = [
  ["check:docs", "check:coverage", "test:scripts"], "test:rust", "build", "check:size",
  ["test:sdk", "--filter @locus/cli test", "test:studio"], "--filter @locus/studio test:browser",
  "--filter @locus/studio test:stories", "test:acceptance", "test:stress release", "test:consumer", "test:electron",
].map(batch => Array.isArray(batch) ? batch : [batch]);
export const required = batches.flat();

// Source checks and release packaging share native targets and compatibility runtimes.
export const hosts = {
  "macos-latest": { target: "darwin-arm64", keychain: true },
  "macos-26-intel": { target: "darwin-x64", keychain: true },
  "ubuntu-latest": { target: "linux-x64-gnu", msrv: true, visual: true },
  "windows-latest": { target: "win32-x64-msvc" },
};
export const fullNode = 24;
export const packagedNodes = [20, 22, 26];
export const electronMajors = [43, 44, 45];
