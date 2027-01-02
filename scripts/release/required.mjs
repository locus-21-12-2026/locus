// All host suites and the promotion gate share this exact ordered list.
export const required = [
  "check:docs", "check:coverage", "test:scripts", "test:rust", "build", "check:size",
  "test:sdk", "--filter @locus/cli test", "test:studio", "--filter @locus/studio test:browser",
  "--filter @locus/studio test:stories", "test:acceptance", "test:stress release", "test:consumer", "test:electron",
];
