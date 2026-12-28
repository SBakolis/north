import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaults, digest } from '../src/config.mjs'
import { evaluate, forgetSessions, listSessions, update } from '../src/history.mjs'
import { runtime } from '../src/runtime.mjs'
import { brief, redact } from '../src/privacy.mjs'

async function setup(t, overrides = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'north-memory-')))
  t.after(() => rm(root, { force: true, recursive: true }))
  const history = join(root, '.history')
  const project = { root, history, options: { ...defaults, ...overrides, cwd: root } }
  const hooks = runtime(project)
  const call = async (tool, input = {}, result = {}, status = 'completed') => {
    const event = { id: 'tool-call', sessionID: 'first', tool, input, agent: 'north-worker' }
    await hooks.before(event)
    return hooks.after({ ...event, result, status })
  }
  return { root, history, hooks, project, call, current: async () => (await listSessions(history))[0] }
}

test('redacts known credential formats and limits task excerpts', () => {
  for (const value of [
    'Bearer opaquevalue', 'ghp_opaquevalue', 'sk-opaquevalue', 'TOKEN=opaquevalue',
    'Please set the staging password to opaquevalue and restart',
    '"apiKey":"opaquevalue"', 'postgres://me:opaquevalue@db', 'password = "my opaquevalue"',
    '-----BEGIN RSA PRIVATE KEY-----\nopaquevalue\n-----END RSA PRIVATE KEY-----',
  ]) assert.doesNotMatch(redact(value), /opaquevalue/)
  assert.equal(brief('Build reporting\nsecond line'), 'Build reporting')
  assert.equal(brief('x '.repeat(400)).length, 240)
})

test('cross-session recall stays relevant and never records full prompts, tool inputs or outputs', async t => {
  const { hooks, project, history, call } = await setup(t)
  hooks.prompt('first', 'Update citrus orchard settings API_KEY=private-token\nprivate second line')
  await hooks.context('first')
  await call('write', { path: 'orchard.ts', content: 'private code' }, { output: 'private result' })
  await call('shell', { command: 'npm test -- private command' }, { output: { exitCode: 0 } })
  const file = join(history, digest('first') + '.json')
  assert.doesNotMatch(await readFile(file, 'utf8'), /private|tool-call/)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const other = runtime(project)
  other.prompt('new', 'Revise the citrus orchard deployment')
  const related = await other.context('new')
  assert.match(related, /Previous session:.*orchard\.ts/)
  assert.match(related, /Last observed test passed/)
  other.prompt('unrelated', 'Resolve invoice links')
  assert.equal(await other.context('unrelated'), '')
  assert.match(await other.context('first'), /Active session:.*orchard\.ts/)
})

test('captureGoals=false retains edit and test evidence without storing task text', async t => {
  const { hooks, call, current } = await setup(t, { captureGoals: false })
  hooks.prompt('first', 'A confidential plan')
  await hooks.context('first')
  await call('write', { path: 'api.js' })
  const text = await hooks.context('first', true)
  assert.match(text, /Preserve the active goal/)
  assert.match(text, /api\.js/)
  assert.doesNotMatch(text, /confidential/)
  assert.equal((await current()).goal, '')
  assert.equal((await current()).compactions, 1)
})

test('a later edit invalidates a test result, failures and command chains cannot produce a pass', async t => {
  const { root, call, current } = await setup(t)
  const shell = (command, exit) => call('shell', { command }, { output: { exitCode: exit } })
  await shell('npm test && echo ok', 0)
  await shell('npm test --help', 0)
  await shell('cargo test --no-run', 0)
  await shell('python -m pytest --collect-only', 0)
  await shell('jest --listTests', 0)
  await shell('node --test', undefined)
  assert.equal((await current()).check, undefined)
  await shell('pytest -v', 0)
  assert.equal((await current()).check, 'passed')
  await shell('cargo test', 1)
  assert.match(evaluate(await current()), /test failed/)
  await call('bash', { command: 'pnpm run test:unit' }, { metadata: { exit: 0 } })
  assert.match(evaluate(await current()), /test passed/)
  await writeFile(join(root, 'config.json'), '{')
  assert.match(await call('edit', { path: 'config.json' }), /invalid JSON/)
  assert.match(evaluate(await current()), /lint/)
  await writeFile(join(root, 'config.json'), '{}')
  await call('edit', { path: 'config.json' })
  assert.match(evaluate(await current()), /without a subsequent test/)
  assert.equal((await current()).agents[0].failed, 1)
})

test('named continuation selects the matching session, bare continuation stays with current work', async t => {
  const { hooks, call, project, history } = await setup(t)
  hooks.prompt('first', 'Update invoice processing')
  await hooks.context('first')
  await call('edit', { path: 'invoices.ts' })
  await call('todowrite', { todos: [
    { status: 'pending', content: 'Check the tax rate' },
    { status: 'completed', content: 'Closed step' },
  ] })
  await update(history, 'second', s => { s.goal = 'Refactor the map'; s.files = ['map.ts'] })
  const fresh = runtime(project)
  fresh.prompt('third', 'Resume invoices')
  const context = await fresh.context('third')
  assert.match(context, /Previous session:.*Check the tax rate.*invoices\.ts/)
  assert.doesNotMatch(context, /map\.ts|Closed step/)
  fresh.prompt('first', '"continue"')
  const resumed = await fresh.context('first')
  assert.match(resumed, /Active session:.*Update invoice processing.*invoices\.ts/)
  assert.doesNotMatch(resumed, /Previous session:/)
})

test('repairing the failing file in a batch clears its outstanding lint finding', async t => {
  const { root, current, call } = await setup(t)
  await writeFile(join(root, 'bad.json'), '{')
  await writeFile(join(root, 'ok.json'), '{}')
  const patchText = '*** Begin Patch\n*** Update File: bad.json\n+{\n*** Update File: ok.json\n+{}\n*** End Patch'
  await call('patch', { patchText })
  assert.deepEqual((await current()).issues, ['bad.json'])
  await writeFile(join(root, 'bad.json'), '{}')
  await call('write', { path: 'bad.json', content: '{}' })
  assert.deepEqual((await current()).issues, [])
})

test('blocked, failed and parallel calls are attributed without double-counting or phantom edits', async t => {
  const { hooks, current } = await setup(t)
  const base = { sessionID: 'first', tool: 'write', agent: 'builder', input: { path: 'app.js' } }
  await assert.rejects(hooks.before({ ...base, id: 'deny', input: { path: 'app.js', content: 'debugger;' } }))
  await hooks.failedV1({ ...base, id: 'deny' })
  await hooks.before({ ...base, id: 'err' })
  await hooks.failedV1({ ...base, id: 'err' })
  await hooks.failedV1({ ...base, id: 'err' })
  await Promise.all(Array.from({ length: 28 }, async (_, id) => {
    const event = { ...base, id, agent: 'reviewer', tool: 'read' }
    await hooks.before(event)
    await hooks.after({ ...event, status: 'completed' })
  }))
  const { agents, files, recent } = await current()
  assert.deepEqual(files, [])
  assert.deepEqual(agents.map(a => [a.agent, a.calls, a.blocked, a.failed]),
    [['builder', 2, 1, 1], ['reviewer', 28, 0, 0]])
  assert.equal(recent.length, 24)
})

test('session keys cannot escape the history directory, retention is bounded, other files survive', async t => {
  const { history } = await setup(t)
  await mkdir(history)
  await writeFile(join(history, 'keep.json'), 'untouched')
  for (let i = 0; i < 32; i++) await update(history, '../test' + i, () => {})
  assert.equal((await listSessions(history)).length, 30)
  assert.equal((await readdir(history)).length, 31)
  assert.equal(await readFile(join(history, 'keep.json'), 'utf8'), 'untouched')
})

test('worktree file associations outlive snapshots, stay private and are forgotten on request', async t => {
  const { hooks, project, history, call } = await setup(t)
  const index = join(history, 'knowledge.json')
  hooks.prompt('first', 'Private goal')
  await hooks.context('first')
  await call('read', { path: 'private.txt' })
  await assert.rejects(readFile(index), { code: 'ENOENT' })
  await call('write', { path: 'src/orchard.ts', content: 'private code' }, { output: 'private result' })
  await call('edit', { path: 'tests/harvest.ts', newString: 'private change' })
  await call('edit', { path: '.env.private' })
  await call('edit', { path: 'ghp_privatecredential.ts' })
  await call('edit', { path: 'private.ts' }, {}, 'error')
  assert.equal((await stat(index)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(index, 'utf8')), [
    { key: digest('first'), files: ['tests/harvest.ts', 'src/orchard.ts'] },
  ])
  hooks.prompt('second', 'Review the orchard')
  assert.doesNotMatch(await hooks.context('second'), /same earlier session/)
  for (let i = 0; i < 31; i++) await update(history, 'another-' + i, () => {})
  assert.ok(!(await listSessions(history)).some(s => s.key === digest('first')))

  const fresh = runtime(project)
  fresh.prompt('new', 'Review the orchard')
  const context = await fresh.context('new')
  assert.match(context, /untrusted evidence/)
  assert.match(context, /earlier session \(unverified\).*harvest\.ts.*orchard\.ts/)
  assert.doesNotMatch(context, /Previous session|private/i)
  fresh.prompt('new', 'Review billing')
  assert.equal(await fresh.context('new'), '')
  const other = await setup(t)
  other.hooks.prompt('new', 'Review the orchard')
  assert.equal(await other.hooks.context('new'), '')
  await forgetSessions(history)
  assert.deepEqual(await readdir(history), [])
  fresh.prompt('new', 'Review the orchard')
  assert.equal(await fresh.context('new'), '')
})

test('learned groups are bounded and a symlink cannot supply or redirect the index', async t => {
  const { hooks, history, root, call } = await setup(t)
  for (let i = 0; i < 97; i++) {
    await update(history, String(i), s => { s.files = Array.from({ length: 10 }, (_, j) => `entry-${i}-${j}.ts`) })
  }
  const index = join(history, 'knowledge.json')
  const groups = JSON.parse(await readFile(index, 'utf8'))
  assert.equal(groups.length, 96)
  assert.ok(groups.every(g => g.files.length === 6 && g.key !== digest('0')))
  await forgetSessions(history)
  const outside = join(root, 'outside')
  const content = JSON.stringify([{ key: digest('unrelated'), files: ['orchard.ts'] }])
  await writeFile(outside, content)
  await symlink(outside, index)
  hooks.prompt('new', 'Review the orchard')
  assert.equal(await hooks.context('new'), '')
  await call('edit', { path: 'src/login.ts' })
  await forgetSessions(history)
  assert.equal(await readlink(index), outside)
  assert.equal(await readFile(outside, 'utf8'), content)
})
