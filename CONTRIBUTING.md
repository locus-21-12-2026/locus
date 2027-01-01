# Contributing to Locus

Start with the [quickstart](README.md#run-the-example). Search existing issues and PRs first. Use the [issue forms](https://github.com/locus-21-12-2026/locus/issues/new/choose) to report a bug or discuss a substantial proposal before implementing it. Small fixes can go straight to a PR. External contributors can work entirely on GitHub. For vulnerabilities, follow [security reporting](SECURITY.md).

## Make a focused change

Fork the repository if you lack push access. Start one branch per change from the latest upstream main. In this example, `upstream` points to the Locus repository and `origin` points to your fork. Use `origin` for both if you work directly in the repository.

```sh
git fetch upstream main
git switch --no-track -c fix/restore-session upstream/main
```

Use `type/short-description` for your branch. Maintainers may include a public-safe ticket ID after the slash. Use the same concise format for commit subjects and PR titles, with an optional scope.

| Branch | Example subject |
| --- | --- |
| `fix/restore-session` | `fix(core): restore the last saved session` |
| `feat/export-preview` | `feat(cli): preview an export` |
| `docs/sdk-examples` | `docs: show how to reopen a vault` |

Other common types include `test`, `ci`, `refactor` and `chore`. Keep the title understandable without access to a tracker. GitHub uses the PR title for the squash commit.

Add a regression test for changed behavior. Use synthetic fixtures. Keep real vaults, tokens, private paths and model files out of commits and reports. Update the [guides](docs/INDEX.md) for API changes.

## Commit and open a pull request

Stage only related files with `git add -p` and explicitly add new files. Use a short imperative subject and reference the relevant public issue in the body. Replace the example issue number with yours.

```sh
git diff --cached --check
git commit -m "fix(core): restore the last saved session" -m "Refs #123"
```

Fetch upstream again and integrate relevant changes before testing the final commit. Run `pnpm check:docs` for documentation and `pnpm build && pnpm test` for runtime changes. See [Testing Locus](docs/engineering/testing.md) for focused suites.

Push with `git push -u origin HEAD`. Open a pull request against `locus-21-12-2026/locus` on `main` and fill out the [template](.github/pull_request_template.md). Keep blocked work in draft. Describe the problem and solution, include repeatable test steps, and list local results and skipped checks. Link a relevant public issue with `Refs #123` or use `Closes #123` if merging completes it. GitHub Checks tracks hosted results.

## Follow up

Reply to each review thread, including automated findings. Explain the fix or why you kept the existing behavior. Verify and push changes before resolving addressed threads. Leave unresolved questions open and check CI on the latest commit.

## Merge requirements

Changes to main go through a pull request. Resolve all review conversations and wait for **PR checks**, which aggregates the Linux, macOS and Windows jobs. The iOS link check is advisory. Maintainers squash merge each PR after checking the final title and diff.
