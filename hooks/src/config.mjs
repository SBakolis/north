import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative } from 'node:path'

export const defaults = {
  directory: 'north',
  captureGoals: true,
  eslint: false,
  timeoutMs: 10000,
  forbidDebugger: true,
  conflictMarkers: true,
  forbidden: [],
  protectedPaths: [],
}

export const digest = value => createHash('sha256').update(value).digest('hex')

function xdg(variable, fallback) {
  const path = process.env[variable] || join(homedir(), fallback)
  if (!isAbsolute(path)) throw new Error(variable + ' must be absolute')
  return path
}

export function locations(root) {
  const config = xdg('XDG_CONFIG_HOME', '.config')
  const state = xdg('XDG_STATE_HOME', '.local/state')
  const key = digest(root)
  return {
    entry: join(config, 'opencode/plugins/north-hooks.js'),
    settings: join(config, 'north/hooks', key + '.json'),
    history: join(state, 'north/hooks', key),
  }
}

export async function inspect(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

export async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Error('Expected a directory at ' + path)
}

// A repository cannot authorize its own code to run. Read settings only from
// the user's config directory, keyed by the exact canonical worktree path.
export async function readSettings(path) {
  const info = await inspect(path)
  if (!info) return null
  if (!info.isFile() || info.size > 32768) throw new Error('Invalid settings file at ' + path)
  const raw = JSON.parse(await readFile(path, 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected a settings object')
  for (const [k, value] of Object.entries(raw)) {
    const standard = defaults[k]
    if (!Object.hasOwn(defaults, k) || (Array.isArray(standard)
      ? !Array.isArray(value) || value.some(v => typeof v !== 'string' || !v)
      : typeof value !== typeof standard)) throw new Error('Invalid North setting: ' + k)
  }
  const options = { ...defaults, ...raw }
  for (const path of [options.directory, ...options.protectedPaths]) {
    if (!path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
      throw new Error('North paths must be project-relative')
    }
  }
  return options
}

export async function activeProject(directory, worktree) {
  if (!directory || !isAbsolute(directory)) return
  const cwd = await realpath(directory)
  let root = cwd
  if (worktree && isAbsolute(worktree) && worktree !== parse(worktree).root) {
    const candidate = await realpath(worktree)
    const rel = relative(candidate, cwd)
    if (!isAbsolute(rel) && !/^\.\.(?:[/\\]|$)/.test(rel)) root = candidate
  }
  const { settings, history } = locations(root)
  const options = await readSettings(settings)
  if (options) return { root, history, options: { ...options, cwd } }
}
