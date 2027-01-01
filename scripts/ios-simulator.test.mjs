import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("Simulator checks each executable and cleans up on empty or failed suites", {
  skip: process.platform !== "darwin",
}, () => {
  const fixture = `
    cargo() {
      for name in locus_core database extension_hooks vault_lifecycle; do
        if [[ $mode == missing && $name == database ]]; then continue; fi
        printf '{"reason":"compiler-artifact","profile":{"test":true},"target":{"name":"%s"},"executable":"/fake/%s"}\\n' "$name" "$name"
      done
    }
    xcrun() {
      case "$1 $2" in
        "simctl list") echo '{"runtimes":[{"isAvailable":true,"version":"26","identifier":"test.iOS-26","supportedDeviceTypes":[{"identifier":"test.iPhone-17"}]}]}' ;;
        "simctl create") echo TEMP ;;
        "simctl bootstatus"|"simctl shutdown") test "$3" = TEMP ;;
        "simctl delete") echo "deleted $3" ;;
        "lipo /fake/"*) return 0 ;;
        "vtool -show-build") echo " platform IOSSIMULATOR" ;;
        "simctl spawn")
          echo "$*"
          case "$4" in
            /fake/locus_core)
              echo "test tests::test_encrypted_db_fts5_and_vec0_smoke ... ok"
              echo "test locus::tests::full_encrypted_vault_lifecycle ... ok" ;;
            /fake/extension_hooks)
              if [[ $mode == failed ]]; then return 17; fi
              if [[ $mode == empty ]]; then echo "test result: ok. 0 passed; 0 failed;"; return 0; fi ;;
          esac
          echo "test result: ok. 2 passed; 0 failed;" ;;
        *) return 2 ;;
      esac
    }
    source scripts/test-ios-simulator.sh
  `;
  for (const [mode, status] of [["pass", 0], ["empty", 1], ["failed", 17], ["missing", null]]) {
    const run = spawnSync("bash", ["-c", fixture], { encoding: "utf8", env: { PATH: process.env.PATH, mode } });
    if (mode === "missing") {
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /Expected one executable for database/);
    } else {
      assert.equal(run.status, status, mode + run.stderr);
    }
    assert.match(run.stdout, /deleted TEMP\n$/);
    if (mode === "pass") {
      assert.deepEqual(run.stdout.split("\n").filter(line => line.startsWith("simctl spawn")), [
        "simctl spawn TEMP /fake/locus_core --test-threads=1 --skip interrupted_publication_recovery",
        "simctl spawn TEMP /fake/database --test-threads=1",
        "simctl spawn TEMP /fake/extension_hooks --test-threads=1",
        "simctl spawn TEMP /fake/vault_lifecycle --test-threads=1",
      ]);
    }
  }
});
