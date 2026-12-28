import { link, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { defaults, ensureDirectory, globalLoader, inspect, locations, projectSettings, readSettings } from './src/config.mjs'
import { evaluate, forgetSessions, listSessions } from './src/history.mjs'

const usage = 'node hooks/cli.mjs enable|status|report|disable|forget|uninstall [project-root]'
const entryText = '// North OpenCode hooks. Managed by hooks/cli.mjs\nexport { default } from ' +
  JSON.stringify(new URL('./src/plugin.mjs', import.meta.url).href) + '\n'

async function owned(path) {
  const info = await inspect(path)
  if (!info) return false
  if (!info.isFile() || info.size > 8192 || (await readFile(path, 'utf8')) !== entryText) {
    throw new Error('Different plugin or checkout at ' + path + '. Leaving it untouched.')
  }
  return true
}

// Do not discard custom rules on disable or replace a conflicting file.
async function moveSettings(from, to) {
  const file = await inspect(from)
  if (!file) return
  if (!file.isFile()) throw new Error('Expected regular file at ' + from)
  await link(from, to)
  await unlink(from)
}

async function createSettings(path) {
  await ensureDirectory(dirname(path))
  await writeFile(path, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}

async function main([command, directory = '.', ...rest]) {
  if (!command || ['-h', '--help'].includes(command)) return console.log(usage)
  if (rest.length) throw new Error(usage)
  const root = await realpath(directory)
  if (!(await stat(root)).isDirectory()) throw new Error('Expected a project directory')
  const { entry, settings, history } = locations(root)
  const disabled = settings + '.disabled'
  const global = await globalLoader(entry)
  switch (command) {
    case 'enable': {
      const active = await readSettings(settings)
      if (active && await inspect(disabled)) throw new Error('Conflicting settings at ' + settings + ' and ' + disabled)
      const saved = !active && await readSettings(disabled)
      if (!global && !await owned(entry)) {
        await ensureDirectory(dirname(entry))
        await writeFile(entry, entryText, { flag: 'wx', mode: 0o600 })
      }
      if (saved) await moveSettings(disabled, settings)
      else if (!active) await createSettings(settings)
      console.log('North hooks enabled for ' + root + '. Restart OpenCode.')
      console.log('Settings: ' + settings)
      break
    }
    case 'status': {
      const config = await projectSettings(settings, global)
      console.log(JSON.stringify({ root, global, enabled: (global || await owned(entry)) && !!config,
        entry, settings, history, config }, null, 2))
      break
    }
    case 'report': {
      const config = await projectSettings(settings, global)
      const sessions = await listSessions(history)
      if (!sessions.length) console.log('No recorded sessions for ' + root)
      for (const data of sessions) {
        console.log(new Date(data.updated).toISOString(), data.key.slice(0, 10), evaluate(data))
        if (config?.captureGoals && data.goal) console.log('  Goal:', data.goal)
        if (config?.captureGoals && data.tasks?.length) console.log('  Open tasks:', data.tasks.join(' | '))
        if (data.files.length) console.log('  Files:', data.files.join(', '))
        if (data.issues.length) console.log('  Review:', data.issues.join(', '))
        console.log('  Compactions:', data.compactions)
        for (const a of data.agents) {
          console.log(' ', a.agent, '—', a.calls, 'calls,', a.failed, 'failed,', a.blocked,
            'blocked,', a.lintFailures, 'lint failures,', a.edits || 0, 'edits,',
            a.tests || 0, 'test commands,', a.testFailures || 0, 'test failures,', a.ms, 'ms in tools')
        }
      }
      break
    }
    case 'disable':
      if (global && !await inspect(settings) && !await inspect(disabled)) await createSettings(disabled)
      else await moveSettings(settings, disabled)
      console.log('Disabled for ' + root + '. Restart OpenCode. History and settings retained.')
      break
    case 'forget':
      await forgetSessions(history)
      console.log('Cleared local North hook history for ' + root)
      break
    case 'uninstall':
      if (global) throw new Error('Managed by the North installer. Run ./install.sh and uncheck OpenCode hooks.')
      if (await owned(entry)) await unlink(entry)
      console.log('Removed the global North hook loader. Restart OpenCode. Settings and history retained.')
      break
    default: throw new Error(usage)
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error('North hooks:', error.message)
  process.exitCode = 1
})
