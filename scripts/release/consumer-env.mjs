import { posix } from "node:path";

export function consumerEnvironment(cwd, hostOnly, platform = process.platform, source = process.env) {
  const env = { HOME: cwd, USERPROFILE: cwd, CI: "true" };
  for (const [key, value] of Object.entries(source)) {
    if (/^(path|pathext|systemroot|comspec|windir|tmp|temp|tmpdir|lang)$/i.test(key)) env[key] = value;
  }
  if (platform !== "darwin" || hostOnly) return { env };

  const { HOME, LOCUS_TEST_KEYCHAIN, RUNNER_ENVIRONMENT } = source;
  if (RUNNER_ENVIRONMENT !== "github-hosted" || !posix.isAbsolute(HOME ?? "") ||
      !posix.isAbsolute(LOCUS_TEST_KEYCHAIN ?? "")) {
    throw new Error("macOS qualification requires the isolated CI keychain and runner home");
  }
  // Only the vault worker needs the user preferences that select the disposable Keychain.
  return { env, vault: { LOCUS_TEST_KEYCHAIN, LOCUS_TEST_KEYCHAIN_HOME: HOME } };
}
