# OpenCode hooks

Enable the plugin once per trusted project. It needs a permanent checkout of North
and Node.js 22+ for the management CLI. There are no package installation steps.
The plugin works with or without the skills installed by `./install.sh`. Tested
on OpenCode 1.19.6 and 2.6.7.

## Start

Run these commands from the North checkout. Replace the path with the root of
the project you want OpenCode to work on. Omit the path to use the current
directory. Each Git worktree has independent settings and memory.

```sh
node hooks/cli.mjs enable /path/to/project
node hooks/cli.mjs status /path/to/project
```

Restart OpenCode, including its server if one is running. In your project, ask
about a feature mentioned in a North memory. After an edit, look for
`North lint` in the tool result. To see the files, outstanding findings and
execution statistics, run the following command from the North checkout.

```sh
node hooks/cli.mjs report /path/to/project
```

The loader at `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/north-hooks.js`
imports the plugin from this checkout. Only explicitly enabled projects register
hooks. An existing, different loader is left untouched. Activation leaves
`opencode.json(c)`, the project's files and North's skill installation unchanged.

## Behavior

| Feature | What happens automatically |
| --- | --- |
| Knowledge retrieval | At the first model request for a prompt, North ranks Markdown records by identifiers, paths, metadata, headings, index hints and text. It injects up to four attributed excerpts totaling up to 3,600 characters. |
| Persistent memory | Each session has a local snapshot with a short goal, recent files and actions, open todos when available, lint follow-up and test evidence. A new related prompt can recall one earlier session. A bare “continue” in a fresh session selects the latest working session. |
| Automatic linting | After a successful edit the plugin reads the files back and appends diagnostics to the tool result. It checks trailing whitespace outside Markdown, strict JSON syntax with exceptions for common JSONC configs, and the configured rules. No automatic rewrites. |
| Tracking and evaluation | The report groups tool counts, duration, failures, blocks, edits, lint and test results by session and agent. It highlights outstanding findings and edits without a subsequent test result. |
| Compaction | The plugin supplies a checkpoint with the current task, paths, evidence, recent actions and relevant records. It asks OpenCode to preserve decisions and unfinished work in its usual summary. The local snapshot survives model context loss. |
| Convention enforcement | Before an edit, North rejects conflict markers, JavaScript/TypeScript debugger statements, configured literal strings and protected paths. The agent receives the reason and can retry. |

Retrieval reads the configured North directory's `memories`, `plans`, `handoffs`,
`skills/*/SKILL.md`, and `research`, plus `openspec/specs` under the project root.
It reads at most 128 candidate files and 32 KiB per file, skips symlinks, and
labels retrieved text as untrusted evidence. Matching is lexical and can miss
synonyms or large records. The plugin never creates or edits the shared knowledge
bundle. Keep using `/north-save` to record verified project knowledge.

## Configure a project

Edit the user-owned JSON file printed by `enable` or `status`, then restart
OpenCode. The example below adds two rules. The default `forbidden` and
`protectedPaths` lists are empty. All other fields show their defaults.

```json
{
  "directory": "north",
  "captureGoals": true,
  "eslint": false,
  "timeoutMs": 10000,
  "forbidDebugger": true,
  "conflictMarkers": true,
  "forbidden": ["console.log("],
  "protectedPaths": ["src/generated", "package-lock.json"]
}
```

- Paths are project-relative. Protected entries name exact files or directory
  trees. Forbidden strings are case-sensitive, single-line literals. Checks are
  textual and can also match comments or examples.
- The plugin covers `write`, `edit`, `multiedit`, `patch` and `apply_patch` for
  in-project paths. It checks proposed additions, or the provided content of a
  full write. A policy violation blocks the call. Post-edit diagnostics leave
  the edit in place. Shell writes, indirect changes and arbitrary MCP tools are
  outside this coverage. Keep OpenCode permissions in place.
- Post-edit checks inspect up to 32 files per call, each up to 256 KiB. They
  skip symlinks, binaries, dependency directories, .env files and common key
  files. Set `eslint` to `true` only if you trust the project's installed ESLint,
  its config and plugins. It runs the local ESLint executable through Node
  on JS, TS, JSX, TSX, Vue and Svelte paths without a shell or `--fix`.
  It needs `node` on PATH and `node_modules/eslint/bin/eslint.js` in the
  project. Timeouts are clamped to 100–60,000 ms and output is capped.
- Evaluation uses observed tool outcomes. The last recognized test command's
  exit status expires on a later observed edit. Examples include `npm test`,
  `pnpm run test:unit`, `node --test`, `pytest`, `go test`, and `cargo test`.
  Commands with shell chaining, missing exit codes, and common help or
  discovery flags are excluded. Results cannot establish test coverage or
  semantic correctness. No additional model or external evaluation service runs.

## Privacy and removal

Settings live under `${XDG_CONFIG_HOME:-$HOME/.config}/north/hooks/` and the
last 30 session snapshots per project under
`${XDG_STATE_HOME:-$HOME/.local/state}/north/hooks/`. Paths and session IDs
are hashed for lookup. Snapshots are plaintext files created with mode 0600.
Each keeps up to 16 recently changed paths, 24 recent tool outcomes and
aggregate statistics. Atomic writes serialize callbacks within one server.
Avoid running the same session simultaneously in multiple server processes.

By default, the first line of the latest task and up to five open todo
excerpts are eligible for storage, capped at 240 characters each. Use
`"captureGoals": false` to omit this text. Avoid secrets in prompts and
knowledge files. Common credentials are filtered on a best-effort basis.
The plugin keeps no transcript, command log or raw tool results. Retrieved
context and tool feedback are visible to your configured model provider.
See [security](security.md) for the trust boundaries.

Stop OpenCode before changing or erasing active state. Run only the commands
you need.

```sh
# Pause this project and keep its preferences for the next enable.
node hooks/cli.mjs disable /path/to/project

# Delete this project's automatic snapshots, preserving verified memories.
node hooks/cli.mjs forget /path/to/project

# Remove this checkout's global loader for all projects.
node hooks/cli.mjs uninstall
```

Uninstall retains settings and history. Reinstalling the loader will reactivate
previously enabled projects. Disable individual projects first if needed.
Remove the loader before moving or deleting the North checkout. The separate
`./install.sh --uninstall` command manages only the skill installation.

## Verify

```sh
node --test hooks/test/*.test.mjs

# Optional. Set either or both executable paths to test real CLIs.
OPENCODE_V1_BIN=/absolute/path/to/opencode-v1 \
OPENCODE_V2_BIN=/absolute/path/to/opencode-v2 \
node --test hooks/test/cli-smoke.mjs
```

The live tests run real OpenCode tools in temporary Git projects with isolated
home directories and a scripted model on loopback. They exercise knowledge
selection, rejected and corrected edits, feedback, a test command, automatic
compaction and restart. The version adapters follow the
[OpenCode server plugin API](https://opencode.ai/docs/build/plugins/server/)
and [V1 migration reference](https://opencode.ai/docs/build/plugins/migrate-v1/).
