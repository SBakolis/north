// Optional live CLI test. Set OPENCODE_V1_BIN and/or OPENCODE_V2_BIN to executable
// paths, then run node --test hooks/test/cli-smoke.mjs. Requires Git and Node.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const model = 'local/coder'
const checkpoint = 'Preserve the active goal, decisions, open issues, paths, verification results and remaining work in the summary. Distinguish current work from historical evidence.'

// Only local fixture credentials and configuration reach the child processes.
function environment(home) {
  const offline = 'http://127.0.0.1:1'
  return {
    HOME: home, TMPDIR: home, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'),
    LANG: 'C.UTF-8', TERM: 'dumb', SHELL: '/bin/sh', CI: 'true', GIT_CONFIG_NOSYSTEM: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_DISABLE_AUTO_INSTALL: '1', OPENCODE_DISABLE_SHARE: '1',
    npm_config_offline: 'true', npm_config_registry: offline, BUN_CONFIG_REGISTRY: offline,
    HTTP_PROXY: offline, HTTPS_PROXY: offline, NO_PROXY: '127.0.0.1,localhost',
  }
}

function provider(v2, baseURL) {
  const limit = { context: 65536, output: 8192 }
  if (v2) {
    const capabilities = { tools: true, input: ['text'], output: ['text'] }
    const local = {
      name: 'Smoke', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL },
      models: { coder: { modelID: 'coder', capabilities, limit } },
    }
    return { model, providers: { local } }
  }
  const local = {
    name: 'Smoke', npm: '@ai-sdk/openai-compatible', options: { baseURL, apiKey: 'fixture' },
    models: { coder: { name: 'coder', tool_call: true, limit } },
  }
  return { model, small_model: model, enabled_providers: ['local'], provider: { local } }
}

// OpenCode validates the summary's headings before it will resume the session.
function summary(v2) {
  return [
    '## Objective', '- Update the orchard configuration.',
    ...(v2 ? ['## Requirements', '- (none)', '## Decisions', '- (none)'] : ['## Important Details', '- (none)']),
    '## Work State', '### Completed', '- Edited the settings.', '### Active', '- (none)', '### Blocked', '- (none)',
    '## Next Move', '1. Verify the settings.', '## Relevant Files', '- citrus.json contains the settings.',
    ...(v2 ? ['## Important Context', '- (none)'] : []),
  ].join('\n')
}

// Script just the model. OpenCode itself loads North and executes the tools.
async function fixture(t, cwd, v2) {
  const path = v2 ? 'path' : 'filePath'
  const settings = join(cwd, 'citrus.json')
  const actions = [
    ['write', { [path]: settings, content: '{"value":}\n' }],
    ['write', { [path]: join(cwd, 'blocked.js'), content: 'debugger;\n' }],
    ['edit', { [path]: settings, oldString: '{"value":}', newString: '{"value":42}' }],
    [v2 ? 'shell' : 'bash', { command: 'node --test' }],
  ]
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    const { messages, tools } = JSON.parse(body)
    const compact = JSON.stringify(messages.at(-1)).includes('<template>')
    const id = requests.push({ messages, compact })
    const action = !compact && tools?.some(tool => tool.function?.name === 'write') && actions.shift()
    const delta = action ? {
      tool_calls: [{
        index: 0, id: 'call_' + id, type: 'function',
        function: { name: action[0], arguments: JSON.stringify(action[1]) },
      }],
    } : { content: compact ? summary(v2) : 'Done' }

    // Trigger automatic compaction after the test without sending a large prompt.
    const tokens = action && !actions.length ? 64300 : 172
    const usage = { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 }
    const header = { id: 'chatcmpl-' + id, object: 'chat.completion.chunk', model: 'coder', created: 1 }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    function send(delta, finish_reason = null) {
      const choices = [{ index: 0, delta, finish_reason }]
      res.write('data: ' + JSON.stringify({ ...header, choices, usage: finish_reason ? usage : undefined }) + '\n\n')
    }
    send({ role: 'assistant' })
    send(delta)
    send({}, action ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { requests, baseURL: 'http://127.0.0.1:' + server.address().port + '/v1' }
}

function system(request) {
  return request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
}

for (const version of ['V1', 'V2']) {
  const bin = process.env['OPENCODE_' + version + '_BIN']
  test('North in OpenCode ' + version, { skip: !bin }, async t => {
    const base = await mkdtemp(join(await realpath(tmpdir()), 'north-cli-'))
    t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
    const cwd = join(base, 'project')
    const env = environment(join(base, 'home'))
    const v2 = version === 'V2'
    const run = async (file, args) => {
      const task = exec(file, args, { cwd, env, timeout: 45000, killSignal: 'SIGKILL' })
      task.child.stdin.end()
      return (await task).stdout
    }
    const north = command => run(process.execPath, [cli, command, cwd])
    const opencode = (...args) => run(resolve(bin), [
      'run', ...(v2 ? ['--standalone'] : []), '--format', 'json', '--title', 'Smoke', '--model', model, ...args,
    ])

    const memories = join(cwd, 'north/memories')
    await mkdir(memories, { recursive: true })
    await mkdir(env.HOME)
    await run('git', ['init', '-q'])
    await writeFile(join(memories, 'citrus.md'), '# Citrus orchard\nThe citrus orchard uses NORTH-CITRUS-43 saplings.\n')
    await writeFile(join(memories, 'tundra.md'), '# Tundra hostel\nUnrelated TUNDRA-UNMATCHED property.\n')
    await writeFile(join(cwd, 'citrus.test.cjs'), `
      const { test } = require('node:test')
      test('orchard smoke', () => require('node:assert').strictEqual(require('./citrus.json').value, 42))
    `)
    const { baseURL, requests } = await fixture(t, cwd, v2)
    const install = (...args) => run(resolve(process.env.NORTH_INSTALLER_BIN), [
      '--repo', dirname(dirname(cli)), ...args,
    ])
    if (process.env.NORTH_INSTALLER_BIN) {
      await install('--skills', '', '--hooks')
      const { global, enabled, settings } = JSON.parse(await north('status'))
      assert.ok(global && enabled)
      await assert.rejects(readFile(settings), { code: 'ENOENT' })
    } else {
      await north('enable')
    }
    await writeFile(join(env.XDG_CONFIG_HOME, 'opencode/opencode.json'), JSON.stringify(provider(v2, baseURL)))
    const output = await opencode('Update the citrus orchard settings in citrus.json.')
    const session = output.match(/"sessionID":"(ses_[^"]+)"/)?.[1]
    assert.ok(session, 'missing session ID in OpenCode JSON events')
    assert.match(system(requests[0]), /NORTH-CITRUS-43/)
    assert.doesNotMatch(JSON.stringify(requests), /TUNDRA-UNMATCHED/)
    const feedback = requests.flatMap(r => r.messages.filter(m => m.role === 'tool').map(m => m.content)).join('\n')
    assert.match(feedback, /citrus.json: invalid JSON/)
    assert.match(feedback, /North blocked debugger statement/)
    assert.match(feedback, /North lint \[passed\]/)
    await assert.rejects(readFile(join(cwd, 'blocked.js')), { code: 'ENOENT' })
    assert.deepEqual(JSON.parse(await readFile(join(cwd, 'citrus.json'), 'utf8')), { value: 42 })

    const compact = requests.find(r => r.compact)
    assert.ok(compact, 'expected a compaction request')
    const prompt = v2 ? system(compact) : compact.messages.at(-1).content
    assert.ok(prompt.includes(checkpoint), 'missing North compaction instructions')
    assert.match(prompt, /Active session: .*citrus\.json.*Last observed test passed/)
    const report = await north('report')
    assert.match(report, /Compactions: 1/)
    assert.match(report, /4 calls, 0 failed, 1 blocked, 1 lint failure/)
    assert.match(report, /Last observed test passed/)

    const count = requests.length
    await opencode('--session', session, 'Verify the citrus orchard settings.')
    assert.ok(requests.length > count, 'expected a new model request after restart')
    assert.match(system(requests.at(-1)), /Active session: .*citrus\.json.*Last observed test passed/)
    if (process.env.NORTH_INSTALLER_BIN) {
      const { history } = JSON.parse(await north('status'))
      const index = join(history, 'knowledge.json')
      const knowledge = await readFile(index, 'utf8')
      assert.deepEqual(JSON.parse(knowledge)[0].files, ['citrus.json'])
      await install('--uninstall')
      assert.equal(JSON.parse(await north('status')).enabled, false)
      assert.equal(await readFile(index, 'utf8'), knowledge)
      assert.match(await north('report'), /Last observed test passed/)
    }
  })
}
