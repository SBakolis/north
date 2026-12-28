import { randomUUID } from 'node:crypto'
import { constants, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, ensureDirectory, inspect } from './config.mjs'
import { redact } from './privacy.mjs'

const keep = 30
const knowledgeFile = 'knowledge.json'
const groupLimit = 96
const pathLimit = 6
const sessionFile = /^[a-f0-9]{64}\.json$/
const queues = new Map()

function emptySession(key) {
  return { key, goal: '', files: [], agents: [], recent: [], issues: [], compactions: 0 }
}

async function readSession(path) {
  const stat = await inspect(path)
  if (!stat?.isFile() || stat.size > 256 * 1024) return
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (!data || !path.endsWith(data.key + '.json') || !sessionFile.test(data.key + '.json')) return
  if (typeof data.goal !== 'string' || !Number.isFinite(new Date(data.updated).valueOf())) return
  if (['files', 'agents', 'recent', 'issues'].every(k => Array.isArray(data[k]) && data[k].every(Boolean))) return data
}

async function listFiles(history) {
  if (!(await inspect(history))?.isDirectory()) return []
  const names = await readdir(history)
  return names.filter(name => sessionFile.test(name)).map(name => join(history, name))
}

export async function listSessions(history) {
  const files = await listFiles(history)
  const data = await Promise.all(files.map(path => readSession(path).catch(() => undefined)))
  return data.filter(Boolean).sort((a, b) => b.updated - a.updated)
}

export async function forgetSessions(history) {
  if (!(await inspect(history))?.isDirectory()) return
  for (const path of [...await listFiles(history), join(history, knowledgeFile)]) {
    if ((await inspect(path))?.isFile()) await unlink(path)
  }
}

async function writeRecord(path, data) {
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

// Keep file associations beyond the short-lived session history. No goals,
// tasks, tool input or test claims belong in this longer-lived index.
function indexable(file) {
  return typeof file === 'string' && file.length > 0 && file.length <= 200 &&
    !/(?:^|\/)(?:\.\.|\.git|node_modules|\.env(?:\..*)?|[^/]+\.(?:pem|key))(?:\/|$)|^\/|\[redacted\]|[\x00-\x1f]/i.test(file)
}

async function readGroups(history) {
  if (!(await inspect(history))?.isDirectory()) return []
  const path = join(history, knowledgeFile)
  const stat = await inspect(path)
  if (!stat) return []
  if (!stat.isFile() || stat.size > 512 * 1024) return null
  const flag = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const raw = await readFile(path, { encoding: 'utf8', flag })
  let groups
  try { groups = JSON.parse(raw) } catch { return null }
  if (!Array.isArray(groups) || groups.length > groupLimit || !groups.every(g =>
    typeof g?.key === 'string' && sessionFile.test(g.key + '.json') && Array.isArray(g.files) &&
    g.files.length <= pathLimit && g.files.every(indexable))) return null
  return groups.map(({ key, files }) => ({ key, files }))
}

export async function relatedFiles(history, query, current, previous) {
  // Never pick an unrelated group just because it is the most recent.
  const terms = [query, current?.files.slice(0, 3).join(' ')].filter(Boolean).join(' ')
  if (!terms || continuation.test(terms)) return
  const shown = new Set([...(current?.files || []), ...(previous?.files || [])])
  const groups = await readGroups(history)
  const candidates = groups?.filter(g => g.key !== current?.key && g.key !== previous?.key &&
    g.files.some(file => !shown.has(file))) || []
  return recall(candidates, terms, false)?.files
}

async function save(history, sessionID, mutate) {
  await ensureDirectory(history)
  const key = digest(sessionID)
  const path = join(history, key + '.json')
  const existing = await readSession(path)
  const data = existing || emptySession(key)
  const before = data.files
  mutate(data)
  data.updated = Date.now()
  await writeRecord(path, data)
  if (!existing) {
    for (const old of (await listSessions(history)).slice(keep)) {
      if (sessionFile.test(old.key + '.json')) {
        await unlink(join(history, old.key + '.json')).catch(() => {})
      }
    }
  }
  // Only edits replace the array in record(). Serialize index changes on
  // the same queue as the snapshots so adjacent tools cannot lose edits.
  if (before !== data.files && data.files.length) {
    const files = data.files.filter(indexable).slice(0, pathLimit)
    const groups = await readGroups(history)
    if (files.length && groups) {
      const next = [{ key, files }, ...groups.filter(g => g.key !== key)]
      await writeRecord(join(history, knowledgeFile), next.slice(0, groupLimit))
    }
  }
  return data
}

// Parallel tool callbacks share one read-modify-write queue per project in the
// server. Atomic rename also keeps readers in other processes from seeing tears.
export function update(history, sessionID, mutate) {
  const prev = queues.get(history) || Promise.resolve()
  const next = prev.catch(() => {}).then(() => save(history, sessionID, mutate))
  queues.set(history, next)
  return next.finally(() => {
    if (queues.get(history) === next) queues.delete(history)
  })
}

export function record(session, { agent, tool, status, ms, files = [], report, check, tasks }) {
  const name = redact(agent || 'unknown').slice(0, 64)
  let stats = session.agents.find(row => row.agent === name)
  if (!stats) {
    if (session.agents.length >= 32) session.agents.shift()
    stats = { agent: name, calls: 0, failed: 0, blocked: 0, lintFailures: 0, ms: 0 }
    session.agents.push(stats)
  }
  stats.calls++
  stats.ms += ms
  if (status === 'failed') stats.failed++
  if (status === 'blocked') stats.blocked++
  const event = { agent: name, tool: redact(tool).slice(0, 80), status, ms }
  if (tasks) session.tasks = tasks
  if (files.length) {
    const paths = items => items.slice(0, 32).map(file => redact(file).slice(0, 200))
    const changed = paths(files)
    session.files = [...new Set([...changed, ...session.files])].slice(0, 16)
    // An earlier check no longer covers the working copy after a fresh edit.
    delete session.check
    stats.edits = (stats.edits || 0) + 1
    event.lint = report.status
    if (['failed', 'error'].includes(report.status)) stats.lintFailures++
    const cleared = new Set(paths(report.cleared))
    const outstanding = session.issues.filter(file => !cleared.has(file))
    session.issues = [...new Set([...paths(report.issues), ...outstanding])].slice(0, 32)
  }
  if (check) {
    session.check = event.check = check
    stats.tests = (stats.tests || 0) + 1
    if (check === 'failed') stats.testFailures = (stats.testFailures || 0) + 1
  }
  session.recent.push(event)
  session.recent = session.recent.slice(-24)
}

export function evaluate(session) {
  if (session.issues.length) return 'Review lint findings'
  if (session.check === 'failed') return 'Last observed test failed'
  if (session.check === 'passed') return 'Last observed test passed'
  if (session.files.length) return 'Edits without a subsequent test result'
  return 'No test result observed'
}

export function summary(data, goals = true) {
  return {
    updated: new Date(data.updated).toISOString(),
    goal: goals ? data.goal : undefined,
    openTasks: goals ? data.tasks : undefined,
    files: data.files.slice(0, 8),
    evaluation: evaluate(data),
    lintFollowUp: data.issues.slice(0, 5),
    recent: data.recent.slice(-5).map(({ agent, tool, status, lint }) => ({ agent, tool, status, lint })),
  }
}

export const continuation = /^(?:please\s+)?(?:resume|continue|pick up|where (?:were we|did we leave off)|(?:resume|continue|pick up) (?:where we left off|the previous session))[.!? ]*$/i

// Only an unqualified continuation in a fresh session can pick the most
// recent record regardless of subject.
export function recall(sessions, query, goals, active) {
  if (continuation.test(query)) {
    if (active) return
    return sessions.find(s => s.files.length || (goals && s.goal && !continuation.test(s.goal)))
  }
  const terms = value => new Set(value.toLowerCase().match(/[\p{L}\d]{4,}/gu))
  const words = [...terms(query)].filter(w => !/^(?:continue|resume|this|that|with|change|update|please|make|from|into|file|test|tests|need|want|have|code|implement|project|feature|build|create|work|what|some|should|would|could|review|using|fixes|index|json|html|typescript)$/.test(w))
  let best
  let score = 0
  for (const item of sessions) {
    const names = terms(item.files.join(' '))
    const goal = terms(goals ? item.goal : '')
    let hits = 0
    for (const word of words) {
      if (names.has(word)) hits += 2
      else if (goal.has(word)) hits += word.length >= 7 ? 2 : 1
    }
    if (hits > score && hits >= 2) {
      best = item
      score = hits
    }
  }
  return best
}
