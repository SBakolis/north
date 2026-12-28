import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { defaults, locations } from '../src/config.mjs'
import plugin from '../src/plugin.mjs'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const source = fileURLToPath(new URL('../src/plugin.mjs', import.meta.url))

async function project(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'north plugin-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  for (const [k, dir] of Object.entries({ XDG_CONFIG_HOME: 'config', XDG_STATE_HOME: 'state' })) {
    const original = process.env[k]
    process.env[k] = join(temp, dir)
    t.after(() => {
      if (original === undefined) delete process.env[k]
      else process.env[k] = original
    })
  }
  const root = join(temp, 'my project')
  const other = join(temp, 'unrelated')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(other)
  const cli = async (command, directory = root) => (await run(process.execPath, [script, command, directory])).stdout
  return { root, other, cli, ...locations(root) }
}

async function setupV2(root, directory = root) {
  const hooks = {}
  const api = { hook: async (name, fn) => { hooks[name] = fn } }
  await plugin.setup({ location: { directory, project: { directory: root } }, tool: api, session: api })
  return hooks
}

test('installer link activates fresh projects with separate knowledge and history, including from subdirectories', async t => {
  const { root, other, entry, settings, history, cli } = await project(t)
  await mkdir(dirname(entry), { recursive: true })
  await symlink(source, entry)
  assert.equal((await import(pathToFileURL(entry))).default, plugin)
  const status = JSON.parse(await cli('status'))
  assert.deepEqual(status, { root, global: true, enabled: true, entry, settings, history, config: defaults })
  assert.equal(JSON.parse(await cli('status', other)).enabled, true)
  for (const [dir, fruit] of [[root, 'apples'], [other, 'lemons']]) {
    await mkdir(join(dir, 'north/memories'), { recursive: true })
    await writeFile(join(dir, 'north/memories/harvest.md'), 'Our harvest is ' + fruit)
  }
  const hooks = await setupV2(root, join(root, 'src'))
  const sessionID = 'same-id'
  await hooks.prompt({ sessionID, prompt: { text: 'Harvest apples' } })
  const ctx = { sessionID, system: [] }
  await hooks.context(ctx)
  assert.match(ctx.system[0].text, /Our harvest is apples/)
  assert.doesNotMatch(ctx.system[0].text, /lemons/)
  assert.match(await cli('report'), /Harvest apples/)
  assert.match(await cli('report', other), /No recorded sessions/)

  // OpenCode can use the filesystem root as a sentinel outside Git.
  const v1 = await plugin.server({ directory: other, worktree: '/' })
  await v1['chat.message']({ sessionID }, { parts: [{ type: 'text', text: 'Harvest lemons' }] })
  const result = { system: [] }
  await v1['experimental.chat.system.transform']({ sessionID }, result)
  assert.match(result.system[0], /Our harvest is lemons/)
  assert.doesNotMatch(result.system[0], /apples/)
  assert.match(await cli('report', other), /Harvest lemons/)
  assert.match(await cli('report'), /Harvest apples/)
  await assert.rejects(readFile(settings), { code: 'ENOENT' })
  await assert.rejects(readFile(locations(other).settings), { code: 'ENOENT' })
})

test('global hooks support worktree overrides and opt-outs without replacing the installer link', async t => {
  const { root, other, entry, settings, cli } = await project(t)
  await mkdir(dirname(entry), { recursive: true })
  await symlink(source, entry)
  await cli('disable')
  await cli('disable')
  assert.equal(JSON.parse(await cli('status')).enabled, false)
  assert.deepEqual(await setupV2(root), {})
  assert.deepEqual(await plugin.server({ directory: join(root, 'src'), worktree: root }), {})
  assert.ok((await setupV2(other)).context)
  await cli('enable')
  await writeFile(settings, '{"captureGoals":false,"protectedPaths":["local.js"]}')
  await cli('disable')
  await cli('enable')
  const status = JSON.parse(await cli('status'))
  assert.equal(status.enabled, true)
  assert.equal(status.config.captureGoals, false)
  assert.equal(JSON.parse(await cli('status', other)).config.captureGoals, true)
  const write = { sessionID: 'x', id: 'one', tool: 'write', input: { path: 'local.js', content: 'ok' } }
  await assert.rejects((await setupV2(root))['execute.before'](write), /protected path/)
  await (await setupV2(other))['execute.before'](write)
  await assert.rejects(cli('uninstall'), /install\.sh/)
  assert.equal(await readlink(entry), source)
})

test('loader is project-specific and idempotent, keeps customized rules across disable and removes only itself', async t => {
  const { root, other, entry, settings, cli } = await project(t)
  assert.deepEqual(await setupV2(root), {})
  await cli('enable')
  await writeFile(settings, '{"protectedPaths":["src/generated"]}')
  await cli('enable')
  assert.deepEqual(await setupV2(other), {})
  assert.deepEqual(await plugin.server({ directory: other, worktree: other }), {})
  assert.match(await readFile(entry, 'utf8'), /plugin\.mjs/)
  assert.equal(JSON.parse(await cli('status')).enabled, true)
  await cli('disable')
  assert.deepEqual(await setupV2(root), {})
  await cli('enable')
  assert.deepEqual(JSON.parse(await cli('status')).config.protectedPaths, ['src/generated'])
  const v1 = await plugin.server({ directory: join(root, 'src'), worktree: root })
  await assert.rejects(v1['tool.execute.before']({ tool: 'write', sessionID: 'x', callID: '1' },
    { args: { filePath: 'generated/index.ts', content: 'changed' } }), /protected path/)
  assert.match(await cli('report'), /1 blocked/)
  await cli('forget')
  assert.match(await cli('report'), /No recorded sessions/)
  await cli('uninstall')
  await assert.rejects(readFile(entry), { code: 'ENOENT' })
})

test('foreign and linked plugin files survive enable and uninstall', async t => {
  const { root, cli, entry } = await project(t)
  await mkdir(dirname(entry), { recursive: true })
  const file = join(root, 'other.js')
  await writeFile(file, 'user code')
  await symlink(file, entry)
  assert.deepEqual(await setupV2(root), {})
  for (const command of ['enable', 'uninstall']) await assert.rejects(cli(command), /untouched/)
  assert.equal(await readFile(entry, 'utf8'), 'user code')
  await rm(entry)
  await writeFile(entry, 'unrelated plugin')
  for (const command of ['enable', 'uninstall']) await assert.rejects(cli(command), /untouched/)
  assert.equal(await readFile(entry, 'utf8'), 'unrelated plugin')
})

test('invalid settings fail validation without preventing recovery or deleting preferences', async t => {
  const { root, settings, cli } = await project(t)
  await cli('enable')
  for (const bad of ['{"directory":"../secret"}', '{"forbidden":[1]}', '{"eslint":"yes"}', '{"other":true}', '{']) {
    await writeFile(settings, bad)
    await assert.rejects(setupV2(root))
  }
  await cli('forget')
  await cli('disable')
  assert.deepEqual(await setupV2(root), {})
  assert.equal(await readFile(settings + '.disabled', 'utf8'), '{')
  await cli('uninstall')
})

test('V2 adds bounded evidence only to the outgoing request and preserves structured tool output', async t => {
  const { root, cli } = await project(t)
  await cli('enable')
  await mkdir(join(root, 'north/memories'), { recursive: true })
  await writeFile(join(root, 'north/memories/citrus.md'), 'A citrus recommendation')
  const hooks = await setupV2(root)
  const sessionID = 'session-A'
  const event = { sessionID, prompt: { text: 'Find citrus' } }
  await hooks.prompt(event)
  const ctx = { sessionID, system: [{ type: 'text', text: 'existing' }] }
  await hooks.context(ctx)
  await hooks.context(ctx)
  assert.equal(ctx.system.length, 2)
  assert.match(ctx.system[1].text, /A citrus recommendation/)
  assert.deepEqual(event.prompt, { text: 'Find citrus' })
  const call = { id: 'one', sessionID, agent: 'north-worker', tool: 'write', input: { path: 'a.json', content: '{' } }
  await hooks['execute.before'](call)
  await writeFile(join(root, 'a.json'), '{')
  const completed = { ...call, status: 'completed', result: { content: [{ type: 'file', name: 'test' }], output: 'ok' } }
  await hooks['execute.after'](completed)
  assert.equal(completed.result.output, 'ok')
  assert.equal(completed.result.content[0].name, 'test')
  assert.match(completed.result.content[1].text, /invalid JSON/)
  const compact = { sessionID, system: [] }
  await hooks.compaction(compact)
  assert.equal(compact.result, undefined)
  assert.match(compact.system[0].text, /a\.json.*Review lint findings/)
  assert.match(await cli('report'), /north-worker/)
})
