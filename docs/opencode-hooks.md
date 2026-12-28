# OpenCode hooks

## Install once for all projects

From a permanent North checkout, run the following command or select
**OpenCode hooks (all projects)** under **Installation** in the OpenCode
checklist. Restart OpenCode and any running server.

```sh
./install.sh --hooks
```

This installs North and links `hooks/src/plugin.mjs` to
`${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/north-hooks.js`.
OpenCode discovers the plugin automatically. No npm package, project activation
or `/north` command is required. Existing and future projects use the hooks
unless explicitly disabled. Every Git worktree has its own private knowledge
and settings. A session launched in a subdirectory uses the worktree root
reported by OpenCode. Outside a worktree, the session directory is the root.

The option starts unchecked, including on an initial `--all` installation.
Using `--hooks` alone keeps the existing skill selection or installs all skills
on first use. Later unattended runs preserve the choice. The plugin link
doesn't change `opencode.json(c)`. The normal installer rules for instructions,
skills and `--merge` still apply. Claude Code has no hooks option.

### Check the installation

The optional management commands require Node.js 22+. Run them from the North
checkout with the project's root directory. Omitting the path uses the current
directory. After installation, `status` shows `"global": true` and
`"enabled": true` for a new project. After an edit, look for `North lint`
in the tool result and check the report for files and test results.

```sh
node hooks/cli.mjs status /path/to/project
node hooks/cli.mjs report /path/to/project
```

### Upgrade a standalone installation

Older installations created with `node hooks/cli.mjs enable` use a regular
loader file and remain opt-in for each project. The installer refuses to
overwrite that file. Stop OpenCode, run `node hooks/cli.mjs uninstall` from
the original checkout, then run `./install.sh --hooks` from the checkout you
want to keep. Existing settings, explicit opt-outs and history survive.
Unrelated plugins and loaders from other checkouts are left untouched.

## Behavior

| Feature | What happens automatically |
| --- | --- |
| Knowledge retrieval | At the first model request for a prompt, North ranks Markdown records by identifiers, paths, metadata, headings, index hints and text. It injects up to four attributed excerpts totaling up to 3,600 characters. |
| Project knowledge | Successful edits build a private index of files edited in the same session. A relevant prompt can recall one related group, even after the session snapshot expires. These associations are unverified hints. |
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

Global hooks work without a project settings file. To customize one worktree,
run `node hooks/cli.mjs enable /path/to/project` to create the file or restore
its previous settings. Edit the user-owned JSON file printed by the command,
then restart OpenCode and any server. The example below adds two rules. The default `forbidden` and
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

User settings live under `${XDG_CONFIG_HOME:-$HOME/.config}/north/hooks/`.
North hashes the canonical project root to select a private directory under
`${XDG_STATE_HOME:-$HOME/.local/state}/north/hooks/`. The `history` field
of `status` gives its exact path. Using a different directory starts a separate
history. Reusing the same path for a different repository can reuse old records.

- `knowledge.json` holds up to 96 groups of six project-relative paths learned
  from edits. Each group has a hashed session ID. This index stores no prompts,
  code or tool output. It is created when an eligible edit is recorded.
- The latest 30 session snapshots each keep up to 16 changed paths, 24 recent
  tool outcomes and aggregate statistics. The files are plaintext with mode
  0600. Writes are atomic and serialized within one server. Avoid concurrent
  servers writing the same worktree's history.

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

# Resume this project without changing any others.
node hooks/cli.mjs enable /path/to/project

# Clear this project's private snapshots and learned paths, preserving shared memories.
node hooks/cli.mjs forget /path/to/project
```

To remove the global plugin alone, uncheck **OpenCode hooks (all projects)**
in `./install.sh` and press Enter. To remove North and its managed plugin,
run `./install.sh --uninstall`. Both preserve private knowledge and project
settings. Restart OpenCode and any running server. After moving the checkout,
rerun its installer to update the link.

## Verify

```sh
node --test hooks/test/*.test.mjs

# Optional. Set either or both executable paths to test real CLIs.
cargo build --locked --manifest-path installer/Cargo.toml
NORTH_INSTALLER_BIN="$PWD/installer/target/debug/north-installer" \
OPENCODE_V1_BIN=/absolute/path/to/opencode-v1 \
OPENCODE_V2_BIN=/absolute/path/to/opencode-v2 \
node --test hooks/test/cli-smoke.mjs
```

The live tests run real OpenCode tools in temporary Git projects with isolated
home directories and a scripted model on loopback. They exercise knowledge
selection, rejected and corrected edits, feedback, a test command, automatic
compaction and restart. With `NORTH_INSTALLER_BIN` they also check installation,
automatic activation and preservation of knowledge on uninstall. Omit that
variable to test the standalone loader. The version adapters follow the
[OpenCode server plugin API](https://opencode.ai/docs/build/plugins/server/)
and [V1 migration reference](https://opencode.ai/docs/build/plugins/migrate-v1/).
