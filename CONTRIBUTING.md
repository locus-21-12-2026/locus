# Contributing to Locus

Start with the [quickstart](README.md#run-the-example). Describe the problem in a GitHub issue or link an existing one. External contributors can work entirely on GitHub. For vulnerabilities, follow [security reporting](SECURITY.md).

## Make a focused change

Fork the repository if you lack push access. Start one branch per change from the latest upstream main. In this example, `upstream` points to the Locus repository and `origin` points to your fork. Use `origin` for both if you work directly in the repository.

```sh
git fetch upstream main
git switch --no-track -c fix/restore-session upstream/main
```

Add a regression test for changed behavior. Use synthetic fixtures. Keep real vaults, tokens, private paths and model files out of commits and reports. Update the [guides](docs/INDEX.md) for API changes.

## Commit and open a pull request

Stage only related files with `git add -p` and explicitly add new files. Use a short imperative subject and reference the relevant public issue in the body. Replace the example issue number with yours.

```sh
git diff --cached --check
git commit -m "Restore the last saved session after reopening" -m "Refs #123"
```

Fetch upstream again and integrate relevant changes before testing the final commit. Run `pnpm check:docs` for documentation and `pnpm build && pnpm test` for runtime changes. See [Testing Locus](docs/engineering/testing.md) for focused suites.

Push with `git push -u origin HEAD`. Open a pull request against `locus-21-12-2026/locus` on `main` and fill out the [template](.github/pull_request_template.md). Include local results and any skipped checks. GitHub Checks tracks hosted results.

## Follow up

Reply to each review thread, including automated findings. Explain the fix or why you kept the existing behavior. Verify and push changes before resolving addressed threads. Leave unresolved questions open and check CI on the latest commit.
