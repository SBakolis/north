#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
tmp=$(mktemp -d)
tmp=$(CDPATH= cd -- "$tmp" && pwd -P)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
cargo build --quiet --locked --manifest-path "$root/installer/Cargo.toml"
binary=${CARGO_TARGET_DIR:-"$root/installer/target"}/debug/north-installer
config_root="$tmp/config with spaces"
config=$config_root/opencode
run() {
    env XDG_CONFIG_HOME="$config_root" "$binary" --repo "$root" "$@"
}
fail() {
    if run "$@"; then
        printf 'Expected failure: %s\n' "$*" >&2
        exit 1
    fi
}
check_artifact_contracts() {
    for reference in plan-format.md okf-format.md; do
        cmp "$1/skills/north-sources/references/$reference" \
            "$root/assets/skills/north-sources/references/$reference"
    done
}

# The shell entry point works from another directory and forwards its arguments.
cd "$tmp"
env XDG_CONFIG_HOME="$config_root" sh "$root/install.sh" --all
run --all
[ ! -e "$config/plugins" ]
[ "$(readlink "$config/AGENTS.md")" = "$root/assets/opencode/instructions/core.md" ]
for source in "$root"/assets/opencode/agents/*.md; do
    [ "$(readlink "$config/agents/$(basename "$source")")" = "$source" ]
done
for source in "$root"/assets/opencode/commands/*.md; do
    [ "$(readlink "$config/commands/$(basename "$source")")" = "$source" ]
done
for source in "$root"/assets/skills/*; do
    if [ "$(basename "$source")" = commit ]; then
        [ ! -e "$config/skills/commit" ]
        continue
    fi
    [ "$(readlink "$config/skills/$(basename "$source")")" = "$source" ]
done

# Auto commit is one option: toggling it replaces the installed mode.
run --skills ''
[ "$(readlink "$config/skills/commit")" = "$root/assets/skills/commit" ]
[ ! -e "$config/skills/auto-commit" ]
run --skills auto-commit
[ "$(readlink "$config/skills/auto-commit")" = "$root/assets/skills/auto-commit" ]
[ ! -e "$config/skills/commit" ]
fail --skills commit,auto-commit
[ -L "$config/skills/auto-commit" ]
[ ! -e "$config/skills/commit" ]
run --skills commit
[ -L "$config/skills/commit" ]
[ ! -e "$config/skills/auto-commit" ]

# One pipeline selection controls all phase skills, memory invocation, and commands.
run --skills north-pipeline
check_artifact_contracts "$config"
for skill in north-plan north-explore north-execute north-save invoke-memory north-sources clarify-requirements research subagent-usage commit; do
    [ "$(readlink "$config/skills/$skill")" = "$root/assets/skills/$skill" ]
done
for command in north north-plan north-execute north-save; do
    [ "$(readlink "$config/commands/$command.md")" = "$root/assets/opencode/commands/$command.md" ]
done
for skill in explain-code auto-commit; do
    [ ! -e "$config/skills/$skill" ]
done
# Old CLI selections remain aliases for the complete pipeline.
for option in north-plan north-explore north-execute north-save invoke-memory; do
    run --skills "$option"
    for skill in north-plan north-explore north-execute north-save invoke-memory; do
        [ -L "$config/skills/$skill" ]
    done
    for command in north-plan north-execute north-save; do
        [ -L "$config/commands/$command.md" ]
    done
done
run --skills architecture-review,research
check_artifact_contracts "$config"
[ -L "$config/skills/architecture-review" ]
[ -L "$config/skills/research" ]
for skill in north-plan north-explore north-execute north-save invoke-memory; do
    [ ! -e "$config/skills/$skill" ]
done
for command in north-plan north-execute north-save; do
    [ ! -e "$config/commands/$command.md" ]
done
[ -L "$config/commands/north.md" ]
run --skills north-pipeline
[ -L "$config/skills/invoke-memory" ]
[ -L "$config/commands/north-execute.md" ]

# Reruns link and unlink exactly the requested skills.
run --skills explain-code
[ -L "$config/skills/explain-code" ]
[ ! -e "$config/skills/unity-ui" ]
run --skills ''
[ ! -e "$config/skills/explain-code" ]
[ -L "$config/commands/north.md" ]
for command in north-plan north-execute north-save; do
    [ ! -e "$config/commands/$command.md" ]
done
[ -L "$config/skills/commit" ]
run --skills retrospective
[ "$(readlink "$config/commands/retrospective.md")" = "$root/assets/opencode/commands/retrospective.md" ]
[ -L "$config/skills/north-sources" ]
run --skills unity-ui
[ -L "$config/skills/unity-ui" ]
[ ! -e "$config/commands/retrospective.md" ]
fail --skills unknown-skill
[ -L "$config/skills/unity-ui" ]
fail --all --uninstall
fail < /dev/null
run --uninstall
[ ! -e "$config/AGENTS.md" ]
for command in north north-plan north-execute north-save; do
    [ ! -e "$config/commands/$command.md" ]
done
[ ! -e "$config/.north-installation.json" ]
[ ! -e "$config/skills/commit" ]
[ ! -e "$config/skills/auto-commit" ]
run --uninstall

# Preserve the exact original instructions through repeated configuration changes.
printf 'original instructions\n' > "$config/AGENTS.md"
run --all
[ "$(cat "$config/AGENTS-backup.md")" = 'original instructions' ]
run --skills explain-code
[ "$(cat "$config/AGENTS-backup.md")" = 'original instructions' ]
mkdir -p "$config/skills/custom"
printf 'custom skill\n' > "$config/skills/custom/SKILL.md"
# A user replacement for an owned skill is never removed by uninstall.
rm "$config/skills/explain-code"
mkdir "$config/skills/explain-code"
printf 'replacement\n' > "$config/skills/explain-code/SKILL.md"
run --uninstall
[ "$(cat "$config/AGENTS.md")" = 'original instructions' ]
[ ! -e "$config/AGENTS-backup.md" ]
[ "$(cat "$config/skills/custom/SKILL.md")" = 'custom skill' ]
[ "$(cat "$config/skills/explain-code/SKILL.md")" = 'replacement' ]

# Preflight catches late conflicts before touching AGENTS.md or its backup.
rm -rf "$config"
mkdir -p "$config/skills/unity-ui"
printf 'original\n' > "$config/AGENTS.md"
printf 'custom\n' > "$config/skills/unity-ui/SKILL.md"
fail --all
[ "$(cat "$config/AGENTS.md")" = 'original' ]
[ ! -e "$config/AGENTS-backup.md" ]
[ ! -e "$config/agents" ]
# A disabled conflicting skill can be left in place.
run --skills explain-code
[ "$(cat "$config/skills/unity-ui/SKILL.md")" = 'custom' ]
run --uninstall

# An existing backup is never overwritten, including a dangling symlink.
ln -s "$tmp/missing-backup" "$config/AGENTS-backup.md"
fail --skills ''
[ "$(readlink "$config/AGENTS-backup.md")" = "$tmp/missing-backup" ]
rm "$config/AGENTS-backup.md"

# Original symlinks (even dangling ones) are restored as symlinks.
rm "$config/AGENTS.md"
ln -s ../missing-original "$config/AGENTS.md"
run --skills ''
[ "$(readlink "$config/AGENTS-backup.md")" = '../missing-original' ]
run --uninstall
[ "$(readlink "$config/AGENTS.md")" = '../missing-original' ]
rm "$config/AGENTS.md"

# Changed instructions or missing backups block restoration without partial removal.
printf 'original\n' > "$config/AGENTS.md"
run --skills explain-code
rm "$config/AGENTS.md"
printf 'new user instructions\n' > "$config/AGENTS.md"
fail --uninstall
[ -L "$config/agents/north-worker.md" ]
[ "$(cat "$config/AGENTS-backup.md")" = 'original' ]
rm "$config/AGENTS.md"
mv "$config/AGENTS-backup.md" "$tmp/saved-backup"
fail --uninstall
fail --skills ''
[ -L "$config/skills/explain-code" ]
mv "$tmp/saved-backup" "$config/AGENTS-backup.md"
run --uninstall
[ "$(cat "$config/AGENTS.md")" = 'original' ]

# Protect directory conflicts and prevent traversing skill-directory symlinks.
rm -rf "$config"
mkdir -p "$config/AGENTS.md"
fail --all
rmdir "$config/AGENTS.md"
mkdir "$tmp/foreign-skills"
ln -s "$tmp/foreign-skills" "$config/skills"
fail --all
[ ! -e "$tmp/foreign-skills/explain-code" ]
rm "$config/skills"
mkdir -p "$config/agents"
printf 'custom agent\n' > "$config/agents/north-worker.md"
fail --all
[ ! -e "$config/AGENTS.md" ]

# Command conflicts fail before changing instructions; unrelated commands survive.
rm -rf "$config"
mkdir -p "$config/commands"
printf 'original\n' > "$config/AGENTS.md"
printf 'custom north\n' > "$config/commands/north.md"
fail --all
[ "$(cat "$config/AGENTS.md")" = original ]
[ ! -e "$config/AGENTS-backup.md" ]
[ "$(cat "$config/commands/north.md")" = 'custom north' ]
mv "$config/commands/north.md" "$config/commands/custom.md"
ln -s "$tmp/missing-command" "$config/commands/north.md"
fail --all
rm "$config/commands/north.md"
run --all
# A user replacement of an installed command is preserved during uninstall.
rm "$config/commands/north.md"
printf 'replacement\n' > "$config/commands/north.md"
run --uninstall
[ "$(cat "$config/commands/north.md")" = replacement ]
[ "$(cat "$config/commands/custom.md")" = 'custom north' ]
mv "$config/commands" "$tmp/foreign-commands"
ln -s "$tmp/foreign-commands" "$config/commands"
fail --all
[ "$(cat "$config/AGENTS.md")" = original ]
[ ! -e "$config/AGENTS-backup.md" ]
rm "$config/commands"

# Reject relative XDG roots, and honor HOME when XDG is unset or empty.
if env XDG_CONFIG_HOME=relative "$binary" --repo "$root" --all; then exit 1; fi
[ ! -e relative ]
env -u XDG_CONFIG_HOME HOME="$tmp/home" "$binary" --repo "$root" --all
[ -L "$tmp/home/.config/opencode/AGENTS.md" ]
env XDG_CONFIG_HOME='' HOME="$tmp/home" "$binary" --repo "$root" --uninstall
[ ! -e "$tmp/home/.config/opencode/AGENTS.md" ]

# Source paths with spaces and relocation are supported using tracked old targets.
mkdir "$tmp/source with spaces"
cp -R "$root/assets" "$root/hooks" "$tmp/source with spaces/"
config_root="$tmp/relocation config"
config=$config_root/opencode
run --all --hooks
env XDG_CONFIG_HOME="$config_root" "$binary" --repo "$tmp/source with spaces" --skills explain-code
[ "$(readlink "$config/skills/explain-code")" = "$tmp/source with spaces/assets/skills/explain-code" ]
[ "$(readlink "$config/commands/north.md")" = "$tmp/source with spaces/assets/opencode/commands/north.md" ]
[ "$(readlink "$config/plugins/north-hooks.js")" = "$tmp/source with spaces/hooks/src/plugin.mjs" ]
env XDG_CONFIG_HOME="$config_root" "$binary" --repo "$tmp/source with spaces" --uninstall
[ ! -e "$config/AGENTS.md" ]
[ ! -L "$config/plugins/north-hooks.js" ]

# Links left by the original shell installer, which used the flat asset layout,
# can be managed without a state file and move to the OpenCode asset layout.
mkdir -p "$config/skills"
ln -s "$root/assets/instructions/core.md" "$config/AGENTS.md"
ln -s "$root/assets/skills/unity-ui" "$config/skills/unity-ui"
run --skills explain-code
[ ! -e "$config/skills/unity-ui" ]
[ "$(readlink "$config/AGENTS.md")" = "$root/assets/opencode/instructions/core.md" ]
run --uninstall
[ ! -e "$config/AGENTS.md" ]

# Merge opt-in and remembered mode use the same CLI path as the TUI.
config_root="$tmp/merge config"
config=$config_root/opencode
mkdir -p "$config"
printf 'my instructions\n' > "$config/AGENTS.md"
printf '{"model":"custom"}\n' > "$config/opencode.json"
printf '{\n// keep this comment\n"plugin":["my-plugin",],\n}\n' > "$config/opencode.jsonc"
cp "$config/opencode.json" "$tmp/original.json"
cp "$config/opencode.jsonc" "$tmp/original.jsonc"
run --skills explain-code
cmp "$config/opencode.json" "$tmp/original.json"
run --merge
[ "$(cat "$config/AGENTS.md")" = 'my instructions' ]
[ ! -L "$config/AGENTS.md" ]
[ ! -e "$config/AGENTS-backup.md" ]
[ -L "$config/skills/explain-code" ]
[ ! -e "$config/skills/unity-ui" ]
grep -q 'assets/opencode/instructions/core.md' "$config/opencode.json"
grep -q 'assets/opencode/instructions/core.md' "$config/opencode.jsonc"
grep -q '// keep this comment' "$config/opencode.jsonc"
cp "$config/opencode.jsonc" "$tmp/merged.jsonc"
# Hooks apply globally without enabling skills or creating per-project settings.
loader="$config/plugins/north-hooks.js"
fail --hooks --uninstall
fail --hooks --hooks
[ ! -L "$loader" ]
run --hooks
run --tool opencode --hooks
[ "$(readlink "$loader")" = "$root/hooks/src/plugin.mjs" ]
[ ! -e "$config_root/north/hooks" ]
[ -L "$config/skills/explain-code" ]
[ ! -e "$config/skills/unity-ui" ]
[ ! -L "$config/AGENTS.md" ]
run --skills explain-code
[ -L "$loader" ]
cmp "$config/opencode.jsonc" "$tmp/merged.jsonc"
fail --merge --uninstall
run --uninstall
[ ! -L "$loader" ]
cmp "$config/opencode.json" "$tmp/original.json"
cmp "$config/opencode.jsonc" "$tmp/original.jsonc"
[ "$(cat "$config/AGENTS.md")" = 'my instructions' ]

# Claude Code installs into its own configuration directory with its own assets.
claude_root="$tmp/claude config/.claude"
claude() {
    env CLAUDE_CONFIG_DIR="$claude_root" XDG_CONFIG_HOME="$config_root" "$binary" --repo "$root" --tool claude "$@"
}
claude_fail() {
    if claude "$@"; then
        printf 'Expected Claude Code failure: %s\n' "$*" >&2
        exit 1
    fi
}
if run --tool cursor --all; then exit 1; fi
if run --tool; then exit 1; fi
claude_fail --hooks
[ ! -e "$claude_root" ]
mkdir -p "$claude_root"
printf '# My rules\n' > "$claude_root/CLAUDE.md"
claude --all
check_artifact_contracts "$claude_root"
[ "$(readlink "$claude_root/CLAUDE.md")" = "$root/assets/claude/instructions/core.md" ]
[ "$(cat "$claude_root/CLAUDE-backup.md")" = '# My rules' ]
[ ! -e "$claude_root/AGENTS.md" ]
for source in "$root"/assets/claude/agents/*.md; do
    [ "$(readlink "$claude_root/agents/$(basename "$source")")" = "$source" ]
done
grep -q '^name: north-worker$' "$claude_root/agents/north-worker.md"
[ "$(readlink "$claude_root/commands/north.md")" = "$root/assets/claude/commands/north.md" ]
# Pipeline skills are Claude Code slash commands themselves; no wrappers are linked.
for command in north-plan north-execute north-save; do
    [ ! -e "$claude_root/commands/$command.md" ]
    [ "$(readlink "$claude_root/skills/$command")" = "$root/assets/skills/$command" ]
done
for source in "$root"/assets/skills/*; do
    [ "$(basename "$source")" = commit ] && continue
    [ "$(readlink "$claude_root/skills/$(basename "$source")")" = "$source" ]
done
grep -q '"tool": "claude"' "$claude_root/.north-installation.json"
# The OpenCode installation is separate and untouched.
[ ! -e "$config/CLAUDE.md" ]
[ "$(cat "$config/AGENTS.md")" = 'my instructions' ]
claude --skills architecture-review
check_artifact_contracts "$claude_root"
[ -L "$claude_root/skills/architecture-review" ]
[ ! -e "$claude_root/skills/north-plan" ]
claude --skills explain-code
[ -L "$claude_root/skills/explain-code" ]
[ ! -e "$claude_root/skills/unity-ui" ]
[ ! -e "$claude_root/skills/north-plan" ]
# Merge mode keeps CLAUDE.md and imports North's instructions instead of linking.
claude --merge
[ ! -L "$claude_root/CLAUDE.md" ]
[ ! -e "$claude_root/CLAUDE-backup.md" ]
printf '# My rules\n@%s/assets/claude/instructions/core.md\n' "$root" > "$tmp/expected-claude.md"
cmp "$claude_root/CLAUDE.md" "$tmp/expected-claude.md"
[ -L "$claude_root/skills/explain-code" ]
claude --skills explain-code
cmp "$claude_root/CLAUDE.md" "$tmp/expected-claude.md"
printf 'Later edit\n' >> "$claude_root/CLAUDE.md"
claude_fail --merge --uninstall
claude --uninstall
printf '# My rules\nLater edit\n' > "$tmp/expected-claude.md"
cmp "$claude_root/CLAUDE.md" "$tmp/expected-claude.md"
[ ! -e "$claude_root/.north-installation.json" ]
[ ! -e "$claude_root/agents" ]
[ ! -e "$claude_root/skills" ]
# Without CLAUDE.md, merge mode creates it and uninstall removes it again.
rm "$claude_root/CLAUDE.md"
claude --merge
printf '@%s/assets/claude/instructions/core.md\n' "$root" > "$tmp/expected-claude.md"
cmp "$claude_root/CLAUDE.md" "$tmp/expected-claude.md"
claude --uninstall
[ ! -e "$claude_root/CLAUDE.md" ]
# A state file from the other tool is refused, and HOME supplies the default directory.
env -u CLAUDE_CONFIG_DIR HOME="$tmp/home" "$binary" --repo "$root" --tool claude --skills ''
[ "$(readlink "$tmp/home/.claude/CLAUDE.md")" = "$root/assets/claude/instructions/core.md" ]
cp "$tmp/home/.claude/.north-installation.json" "$tmp/claude-state.json"
mkdir -p "$tmp/mixed/opencode"
cp "$tmp/claude-state.json" "$tmp/mixed/opencode/.north-installation.json"
if env XDG_CONFIG_HOME="$tmp/mixed" "$binary" --repo "$root" --skills ''; then exit 1; fi
[ ! -e "$tmp/mixed/opencode/AGENTS.md" ]
env CLAUDE_CONFIG_DIR='' HOME="$tmp/home" "$binary" --repo "$root" --tool claude --uninstall
[ ! -e "$tmp/home/.claude/CLAUDE.md" ]
if env CLAUDE_CONFIG_DIR=relative "$binary" --repo "$root" --tool claude --all; then exit 1; fi
[ ! -e relative ]

# OpenSpec uses isolated command stubs: tests never install global packages.
mock_bin="$tmp/mock bin"
mkdir "$mock_bin"
cat > "$tmp/openspec-template" <<'EOF'
#!/bin/sh
[ "$*" = '--version' ] || exit 90
printf '1.0.0\n'
EOF
cat > "$mock_bin/node" <<'EOF'
#!/bin/sh
[ "$*" = '--version' ] || exit 90
printf '%s\n' "${MOCK_NODE_VERSION:-v20.19.0}"
EOF
cat > "$mock_bin/npm" <<'EOF'
#!/bin/sh
[ "$*" = 'install -g @fission-ai/openspec@latest' ] || exit 90
printf 'install\n' >> "$MOCK_ROOT/npm-calls"
[ "${MOCK_NPM_FAIL:-0}" = 0 ] || exit 1
[ "${MOCK_SKIP_BINARY:-0}" = 0 ] || exit 0
/bin/cp "$MOCK_ROOT/openspec-template" "$MOCK_ROOT/mock bin/openspec"
/bin/chmod +x "$MOCK_ROOT/mock bin/openspec"
EOF
chmod +x "$mock_bin/node" "$mock_bin/npm"
openspec_run() {
    env PATH="$mock_bin" MOCK_ROOT="$tmp" XDG_CONFIG_HOME="$tmp/openspec-config" \
        "$binary" --repo "$root" "$@"
}
openspec_fail() {
    if openspec_run "$@" > "$tmp/openspec-error" 2>&1; then
        printf 'Expected OpenSpec failure: %s\n' "$*" >&2
        exit 1
    fi
}
# No implicit package install; conflicting flags fail before invoking npm.
openspec_run --skills explain-code
[ ! -e "$tmp/npm-calls" ]
openspec_fail --all --openspec --uninstall
openspec_fail --uninstall --openspec
[ ! -e "$tmp/npm-calls" ]
# Missing and outdated Node never invoke npm.
mv "$mock_bin/node" "$tmp/node-stub"
openspec_fail --openspec
mv "$tmp/node-stub" "$mock_bin/node"
(MOCK_NODE_VERSION=v20.18.9 openspec_fail --openspec)
[ ! -e "$tmp/npm-calls" ]
# npm errors and a missing executable after success are reported, not swallowed.
(MOCK_NPM_FAIL=1 openspec_fail --openspec)
grep -q 'North was saved, but OpenSpec setup failed' "$tmp/openspec-error"
(MOCK_SKIP_BINARY=1 openspec_fail --openspec)
grep -q 'openspec is not on PATH' "$tmp/openspec-error"
rm "$tmp/npm-calls"
# Standalone opt-in preserves current skills; repeat invocation skips npm.
openspec_run --openspec
[ "$(cat "$tmp/npm-calls")" = install ]
[ -L "$tmp/openspec-config/opencode/skills/explain-code" ]
[ ! -e "$tmp/openspec-config/opencode/skills/unity-ui" ]
rm "$tmp/npm-calls" "$mock_bin/node" "$mock_bin/npm"
openspec_run --all --openspec
[ ! -e "$tmp/npm-calls" ]
# A broken existing CLI is not treated as absent and overwritten.
printf '#!/bin/sh\nexit 1\n' > "$mock_bin/openspec"
openspec_fail --skills '' --openspec
grep -q 'Existing openspec --version failed' "$tmp/openspec-error"
openspec_run --uninstall
[ -x "$mock_bin/openspec" ]
printf 'Installer checks passed\n'
