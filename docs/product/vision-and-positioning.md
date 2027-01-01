# Local-first infrastructure for AI agents

An agent can lose the thread of a task when an app closes. A conversation transcript may explain what the agent intended to do, but the app also needs the file it created, the record it changed and a reliable place to resume.

Locus gives applications a local home for that state. The app can keep searchable memories, structured records and references to encrypted files together. It chooses when to checkpoint a session and how to resume it. The same state can outlive a change of model or framework.

## Design goals

- **Run inside the app.** A desktop app should be able to open a vault without asking the user to start a service. Studio and the CLI are optional developer tools.
- **Make data movement explicit.** Developers choose local or hosted models. The app decides what context to share with a provider. A local vault alone cannot make remote inference private.
- **Make recovery inspectable.** Developers should be able to reopen a vault, inspect an audit trail and understand which records a checkpoint references. Applications remain responsible for reconciling external actions such as purchases before retrying them.

See the [working example](../../examples/quickstart-node/index.mjs) and [roadmap](../roadmap.md).
