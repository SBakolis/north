mod config;
mod install;
mod openspec;
mod tool;
mod ui;

use anyhow::{Context, Result, bail};
use install::Installation;
use std::{collections::BTreeSet, env, io::IsTerminal, path::PathBuf};
use tool::Tool;

const HELP: &str = "North installer

Usage: ./install.sh [--tool opencode|claude] [--all | --skills NAME,NAME] [--openspec] [--merge] [--hooks]
       ./install.sh [--tool opencode|claude] --uninstall

With no options, choose a tool, then open its categorized installer checklist.
  --tool NAME    Install for opencode (${XDG_CONFIG_HOME:-$HOME/.config}/opencode)
                 or claude, meaning Claude Code (${CLAUDE_CONFIG_DIR:-$HOME/.claude})
                 Unattended options default to opencode
  --all          Enable all skills, Auto commit, and North pipeline
  --skills LIST  Select skills and workflows; include auto-commit for Auto commit
                 Otherwise commit is linked (use '' for only commit)
                 Include north-pipeline for its commands, skills, and memory
                 Required skill dependencies are included automatically
  --openspec     Install OpenSpec globally with npm if missing (Node.js 20.19.0+)
                 Alone, keeps the current skill selection (all on first install)
  --hooks        Install OpenCode hooks globally for all projects, with separate
                 knowledge per worktree. Optional even with --all.
                 Alone, keeps the current skill selection (all on first install)
  --merge        OpenCode: merge North into opencode.json/jsonc; keep AGENTS.md
                 Claude Code: keep CLAUDE.md and add an @import of North's rules
                 Alone, keeps the current skill selection (all on first install)
  --uninstall    Remove North's links/config additions and restore saved instructions
  --help         Show this help

Interactive: Up/Down or j/k to move, Space to toggle, Enter to apply,
u to uninstall, Esc to choose another tool, q to quit without changes.";

fn main() {
    if let Err(error) = run() {
        eprintln!("North: {error:#}");
        std::process::exit(1);
    }
}

fn load(repo: &std::path::Path, tool: Tool) -> Result<Installation> {
    Installation::load(repo, tool, &tool.config_dir()?)
}

fn run() -> Result<()> {
    let mut args = env::args().skip(1);
    let mut repo = None;
    let mut tool = None;
    let mut all = false;
    let mut skills = None;
    let mut uninstall = false;
    let mut openspec = false;
    let mut hooks = false;
    let mut merge = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!("{HELP}");
                return Ok(());
            }
            "--repo" if repo.is_none() => {
                repo = Some(PathBuf::from(args.next().context("--repo needs a path")?));
            }
            "--tool" if tool.is_none() => {
                let name = args.next().context("--tool needs opencode or claude")?;
                tool = Some(
                    Tool::parse(&name)
                        .with_context(|| format!("Unknown tool {name}; use opencode or claude"))?,
                );
            }
            "--openspec" if !openspec => openspec = true,
            "--hooks" if !hooks => hooks = true,
            "--merge" if !merge => merge = true,
            "--uninstall" if !uninstall => uninstall = true,
            "--all" if !all && skills.is_none() => all = true,
            "--skills" if !all && skills.is_none() => {
                let list = args
                    .next()
                    .context("--skills needs a comma-separated list")?;
                skills = Some(if list.is_empty() {
                    BTreeSet::new()
                } else {
                    list.split(',').map(str::to_owned).collect()
                });
            }
            _ => bail!("Unknown or conflicting option: {arg}\n{HELP}"),
        }
    }

    let applying = openspec || merge || hooks || all || skills.is_some();
    if applying && uninstall {
        bail!("--uninstall cannot be combined with installation options");
    }
    if hooks && tool == Some(Tool::Claude) {
        bail!("--hooks is only available for OpenCode");
    }

    let repo = repo.context("Run this installer through install.sh")?;
    let (installation, action) = if applying || uninstall {
        let installation = load(&repo, tool.unwrap_or_default())?;
        let action = if uninstall {
            ui::Action::Uninstall
        } else {
            ui::Action::Apply {
                skills: if all {
                    installation.skill_names()
                } else {
                    skills.unwrap_or_else(|| installation.selected_skills())
                },
                openspec,
                hooks: hooks || installation.hooks_selected(),
                merge: merge || installation.merging(),
            }
        };
        (installation, action)
    } else {
        if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
            bail!(
                "The interactive installer needs a terminal. Use --all, --skills LIST, --openspec, --hooks, --merge, or --uninstall for unattended use."
            );
        }
        let tools: Vec<Tool> = match tool {
            Some(tool) => vec![tool],
            None => Tool::ALL.to_vec(),
        };
        let mut candidates: Vec<_> = tools
            .into_iter()
            .map(|tool| ui::Candidate {
                tool,
                installation: load(&repo, tool).map_err(|error| format!("{error:#}")),
            })
            .collect();
        if let [single] = candidates.as_slice()
            && let Err(error) = &single.installation
        {
            bail!("{error}");
        }
        if candidates
            .iter()
            .all(|candidate| candidate.installation.is_err())
        {
            let problems: Vec<_> = candidates
                .iter()
                .filter_map(|candidate| {
                    candidate
                        .installation
                        .as_ref()
                        .err()
                        .map(|error| format!("{}: {error}", candidate.tool.label()))
                })
                .collect();
            bail!("No tool can be managed:\n{}", problems.join("\n"));
        }
        let (index, action) = ratatui::run(|terminal| ui::run(terminal, &candidates))?;
        let candidate = candidates.swap_remove(index);
        match candidate.installation {
            Ok(installation) => (installation, action),
            Err(_) => return finish_cancelled(),
        }
    };
    match action {
        ui::Action::Apply {
            skills: selected,
            openspec,
            hooks,
            merge,
        } => {
            let resolved = installation.resolved_skills(&selected)?;
            installation.apply_options(&selected, merge, hooks)?;
            println!(
                "North installed for {} in {} with {} enabled skills. Rerun ./install.sh to manage or uninstall it.",
                installation.tool.label(),
                installation.config.display(),
                resolved.len()
            );
            let included: Vec<_> = resolved.difference(&selected).cloned().collect();
            if !included.is_empty() {
                println!("Automatically included: {}.", included.join(", "));
            }
            if hooks {
                println!(
                    "OpenCode hooks installed for all projects. Each worktree keeps its own local knowledge. Restart OpenCode and any running server."
                );
            } else if installation.hooks_selected() {
                println!(
                    "OpenCode hooks removed. Restart OpenCode and any running server. Project knowledge is preserved."
                );
            }
            if openspec {
                openspec::ensure_installed()
                    .context("North was saved, but OpenSpec setup failed")?;
            }
        }
        ui::Action::Uninstall => {
            installation.uninstall()?;
            if installation.hooks_selected() {
                println!(
                    "Restart OpenCode and any running server. Project knowledge is preserved."
                );
            }
            println!(
                "North removed from {}, including its merged config additions. Any saved {} has been restored to {}.",
                installation.tool.label(),
                installation.tool.backup(),
                installation.tool.instructions()
            );
        }
        ui::Action::Cancel => return finish_cancelled(),
    }
    Ok(())
}

fn finish_cancelled() -> Result<()> {
    println!("No changes made.");
    Ok(())
}
