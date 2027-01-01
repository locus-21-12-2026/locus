# Documentation

Start at the [engineering index](INDEX.md). Give new guides unnumbered lowercase kebab-case filenames. Update the index when adding, moving, renaming or retiring a guide.

## Review guidelines

- Explain design constraints in [architecture](architecture/storage-and-memory.md). Keep exact schema, binary layouts and API signatures in the relevant engineering specification. Link to the authoritative definition wherever it is used.
- Update the specification alongside a changed contract. Check examples against exported types, command help and tests. Update the affected [directory guide](../AGENTS.md) when its instructions change.
- Use repository-relative links and synthetic examples. Check that a contributor can follow the steps from a fresh checkout.

Run `pnpm check:docs` from the repository root. It checks relative paths and numbered filenames. Check heading anchors manually and verify changed commands against the [testing guide](engineering/testing.md).
