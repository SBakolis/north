import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import pathLib from 'node:path'
import { redact } from './privacy.mjs'

const scriptFile = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i
const maxFiles = 32
const maxBytes = 256 * 1024

function projectPath(root, file, cwd = '.') {
  if (typeof file !== 'string' || !file || /[\x00-\x1f\x7f]/.test(file)) return ''
  const rel = pathLib.relative(root, pathLib.resolve(root, cwd, file))
  if (!rel || rel === '..' || rel.startsWith('..' + pathLib.sep) || pathLib.isAbsolute(rel)) return ''
  return rel.split(pathLib.sep).join('/')
}

// An edit may include unchanged context. Ignore existing occurrences but reject
// a second copy, even when it is identical to one of the original lines.
function addedLines(text, oldText) {
  const lines = text.split(/\r?\n/)
  if (typeof oldText !== 'string' || !oldText) return lines
  const existing = new Map()
  for (const line of oldText.split(/\r?\n/)) existing.set(line, (existing.get(line) ?? 0) + 1)
  return lines.filter(line => {
    const count = existing.get(line)
    if (!count) return true
    existing.set(line, count - 1)
    return false
  })
}

// Capture paths for both sides of a move, but check new lines against the destination.
// Patch context and removals are evidence of existing code, not proposed additions.
function changesFor(root, tool, input, cwd, checkContent) {
  const changes = []
  const add = (file, text, oldText) => {
    const path = projectPath(root, file, cwd)
    if (!path) return
    const lines = checkContent && typeof text === 'string' ? addedLines(text, oldText) : []
    const change = { path, lines }
    changes.push(change)
    return change
  }
  const file = input?.path ?? input?.filePath
  if (tool === 'write') add(file, input?.content)
  if (tool === 'edit') add(file, input?.newString, input?.oldString)
  if (tool === 'multiedit' && Array.isArray(input?.edits)) {
    for (const edit of input.edits) add(file ?? edit?.path ?? edit?.filePath, edit?.newString, edit?.oldString)
  }
  if ((tool === 'patch' || tool === 'apply_patch') && typeof input?.patchText === 'string') {
    let current
    for (const line of input.patchText.split(/\r?\n/)) {
      const header = /^\*\*\* (?:(?:Add|Delete|Update) File|Move to):\s*(.+)$/.exec(line)
      if (header) current = add(header[1].trim())
      else if (checkContent && line.startsWith('+')) current?.lines.push(line.slice(1))
    }
  }
  return changes
}

export function editPaths(root, tool, input, cwd = '.') {
  return [...new Set(changesFor(root, tool, input, cwd, false).map(change => change.path))]
}

function violation(path, line, options) {
  if (options.conflictMarkers !== false && /^\s*(?:<{7,}|>{7,}|\|{7,})(?:\s|$)/.test(line)) {
    return 'merge conflict marker'
  }
  if (options.forbidDebugger !== false && scriptFile.test(path) &&
      /(?:^|[;{}])\s*debugger\s*(?:[;}]|\/\/|$)/.test(line)) return 'debugger statement'
  if (options.forbidden?.some(value => value && line.includes(value))) return 'forbidden literal'
}

export function enforce(root, tool, input, options = {}) {
  const protectedPaths = (options.protectedPaths ?? []).map(path =>
    pathLib.resolve(root, path) === pathLib.resolve(root) ? '.' : projectPath(root, path),
  ).filter(Boolean)
  for (const { path, lines } of changesFor(root, tool, input, options.cwd, true)) {
    if (protectedPaths.some(p => p === '.' || path === p || path.startsWith(p + '/'))) {
      throw new Error('North blocked edit to protected path ' + redact(path))
    }
    for (const line of lines) {
      const problem = violation(path, line, options)
      if (problem) throw new Error('North blocked ' + problem + ' in ' + redact(path))
    }
  }
}

async function readText(root, path) {
  // Reject symlinks at every level, including aliases for directories outside the project.
  let directory = root
  for (const part of path.split('/').slice(0, -1)) {
    directory = pathLib.join(directory, part)
    if (!(await fs.lstat(directory)).isDirectory()) return
  }
  const target = pathLib.join(root, path)
  if (!(await fs.lstat(target)).isFile()) return
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const file = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) return
    const data = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(data, 0, data.length, 0)
    if (bytesRead !== stat.size) return
    const text = data.toString('utf8', 0, bytesRead)
    if (!text.includes('\0') && !text.includes('\uFFFD')) return text
  } finally {
    await file.close()
  }
}

function checkText(path, text, options, report) {
  const jsonc = /(?:^|\/)(?:\.vscode\/.*|(?:tsconfig|jsconfig|opencode|deno|biome)(?:\..*)?)\.json$/i
  if (/\.json$/i.test(path) && !jsonc.test(path)) {
    try { JSON.parse(text.replace(/^\uFEFF/, '')) }
    catch { report(path + ': invalid JSON') }
  }
  const markdown = /\.(?:md|mdx|markdown)$/i.test(path)
  let number = 0
  for (const line of text.split(/\r?\n/)) {
    number++
    const reason = violation(path, line, options) ??
      (!markdown && /[ \t]$/.test(line) ? 'trailing whitespace' : null)
    if (reason) report(path + ':' + number + ': ' + reason)
  }
}

async function runEslint(root, scripts, timeoutMs) {
  const base = await fs.realpath(root)
  const cli = await fs.realpath(pathLib.join(base, 'node_modules/eslint/bin/eslint.js')).catch(() => '')
  if (!projectPath(base, cli)) return { status: 'error', message: 'ESLint missing or outside this project.' }
  const timeout = Number.isFinite(timeoutMs) ? Math.min(60_000, Math.max(100, timeoutMs)) : 10_000
  const targets = scripts.map(path => pathLib.resolve(root, path))
  return new Promise(resolve => {
    execFile('node', [cli, '--no-color', '--', ...targets], {
      cwd: root, timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, shell: false,
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ status: 'passed', message: 'ESLint passed.' })
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return resolve({ status: 'error', message: 'ESLint output exceeded 64 KiB.' })
      }
      if (error.killed) return resolve({ status: 'error', message: 'ESLint timed out.' })
      // The default formatter prints exact absolute paths as headings. Only
      // accept headings from this run, never invent a path from CLI output.
      const headings = new Set(stdout.split(/\r?\n/))
      const affected = scripts.filter((_, i) => headings.has(targets[i]))
      resolve({
        status: error.code === 1 ? 'failed' : 'error',
        issues: error.code === 1 && affected.length ? affected : scripts,
        message: 'ESLint (' + (error.code ?? 'interrupted') + '): ' + (stdout || stderr).trim().slice(0, 1600),
      })
    })
  })
}

export async function lint(root, paths, options = {}) {
  const files = [...new Set(paths.map(file => projectPath(root, file)).filter(Boolean))]
  const problems = []
  const scripts = []
  const reviewed = new Set()
  const issues = new Set()
  let checked = 0
  let errors = 0
  for (const path of files.slice(0, maxFiles)) {
    if (/(?:^|\/)(?:\.git|node_modules|\.env(?:\..*)?|[^/]+\.(?:pem|key))(?:\/|$)/i.test(path)) continue
    let text
    try { text = await readText(root, path) }
    catch (error) {
      if (error.code === 'ENOENT') reviewed.add(path) // Deleted or renamed.
      else {
        issues.add(path)
        errors++
      }
      continue
    }
    if (text === undefined) continue
    reviewed.add(path)
    checked++
    checkText(path, text, options, problem => {
      issues.add(path)
      if (problems.length < 8) problems.push(problem)
    })
    if (scriptFile.test(path)) scripts.push(path)
  }
  let status = checked ? 'passed' : 'skipped'
  if (problems.length) status = 'failed'
  if (options.eslint === true && scripts.length) {
    const result = await runEslint(root, scripts, options.timeoutMs)
      .catch(() => ({ status: 'error', message: 'Could not run ESLint.' }))
    if (result.status !== 'passed') {
      status = result.status
      for (const path of result.issues ?? scripts) issues.add(path)
    }
    problems.push(result.message)
  }
  if (errors) {
    status = 'error'
    problems.push('Unable to read ' + errors + ' file(s).')
  }
  const summary = 'Checked ' + checked + ' file(s), skipped ' + (files.length - checked) + '.'
  return {
    status,
    message: redact([summary, ...problems].join('\n')).slice(0, 2048),
    issues: files.filter(path => issues.has(path)),
    cleared: [...reviewed].filter(path => !issues.has(path)),
  }
}
