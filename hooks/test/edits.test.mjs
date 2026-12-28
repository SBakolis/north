import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editPaths, enforce, lint } from '../src/edits.mjs'

async function project(t) {
  const temp = await mkdtemp(join(tmpdir(), 'north edits-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  await mkdir(root)
  return root
}

async function fakeEslint(root, body) {
  const dir = join(root, 'node_modules/eslint/bin')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'eslint.js'), body)
}

const patchText = [
  '*** Begin Patch',
  '*** Update File: src/old.ts',
  '*** Move to: src/new.ts',
  '@@',
  ' unchanged',
  '-debugger;',
  '+const value = 2',
  '*** Add File: lib/file a.md',
  '+debugger;',
  '*** Delete File: delete.txt',
  '*** End Patch',
].join('\r\n')

test('edit paths handle both tool APIs, nested cwd, deduplication and malformed inputs', async t => {
  const root = await project(t)
  assert.deepEqual(editPaths(root, 'write', { path: join(root, 'test.ts') }), ['test.ts'])
  assert.deepEqual(editPaths(root, 'edit', { filePath: 'index.ts' }, join(root, 'app')), ['app/index.ts'])
  assert.deepEqual(editPaths(root, 'multiedit', { filePath: 'a', edits: [{}, {}] }), ['a'])
  assert.deepEqual(editPaths(root, 'edit', { path: '../external.ts' }), [])
  assert.deepEqual(editPaths(root, 'shell', { path: 'index.ts' }), [])
  assert.deepEqual(editPaths(root, 'patch', null), [])
  for (const tool of ['patch', 'apply_patch']) {
    assert.deepEqual(editPaths(root, tool, { patchText }),
      ['src/old.ts', 'src/new.ts', 'lib/file a.md', 'delete.txt'])
  }
})

test('guards check patch additions at their destination and protect old, new and deleted paths', async t => {
  const root = await project(t)
  enforce(root, 'patch', { patchText })
  const unsafe = patchText.replace('+const value = 2', '+debugger;')
  assert.throws(() => enforce(root, 'apply_patch', { patchText: unsafe }), /debugger.*new\.ts/)
  for (const path of ['src/old.ts', './src/new.ts', 'lib/', 'delete.txt', '.']) {
    assert.throws(() => enforce(root, 'patch', { patchText }, { protectedPaths: [path] }), /protected path/)
  }
  enforce(root, 'patch', { patchText }, { protectedPaths: ['li', 'sr', 'file'] })
})

test('guards reject newly supplied content with configurable exceptions', async t => {
  const root = await project(t)
  const write = { path: 'lib.tsx', content: 'function fn() { debugger; }' }
  assert.throws(() => enforce(root, 'write', write), /debugger/)
  enforce(root, 'write', write, { forbidDebugger: false })
  const merge = { filePath: 'file.txt', newString: '<<<<<<< ours' }
  assert.throws(() => enforce(root, 'edit', merge), /conflict marker/)
  enforce(root, 'edit', merge, { conflictMarkers: false })
  enforce(root, 'edit', { ...merge, newString: '=======\n' })
  const edits = [{ newString: 'ok' }, { newString: 'console.log(x)' }]
  assert.throws(() => enforce(root, 'multiedit', { filePath: 'lib.js', edits }, {
    forbidden: ['console.log('],
  }), /forbidden literal/)
  assert.throws(() => enforce(root, 'edit', { path: '../target' }, {
    cwd: join(root, 'sub'), protectedPaths: ['target'],
  }), /protected path/)
})

test('preflight permits unchanged lines while preventing duplicated violations', async t => {
  const root = await project(t)
  const edit = { path: 'old.ts', oldString: 'debugger;\nwork()', newString: 'debugger;\nwork(1)' }
  enforce(root, 'edit', edit)
  assert.throws(() => enforce(root, 'edit', { ...edit, newString: 'debugger;\ndebugger;' }), /debugger/)
})

test('built-in lint reports lines without file contents, handles JSONC, skips deleted paths', async t => {
  const root = await project(t)
  await writeFile(join(root, 'file.ts'), 'const confidential = 1  \n  debugger;\n')
  await writeFile(join(root, 'data.json'), '{')
  await writeFile(join(root, 'tsconfig.json'), '{ // allowed\n}')
  await writeFile(join(root, 'doc.md'), 'line break  \n')
  const result = await lint(root, ['file.ts', 'data.json', 'deleted.ts', 'doc.md', './file.ts'])
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.issues, ['file.ts', 'data.json'])
  assert.deepEqual(result.cleared, ['deleted.ts', 'doc.md'])
  assert.match(result.message, /file.ts:1: trailing whitespace/)
  assert.match(result.message, /file.ts:2: debugger/)
  assert.match(result.message, /data.json: invalid JSON/)
  assert.doesNotMatch(result.message, /confidential/)
  assert.equal((await lint(root, ['tsconfig.json', 'doc.md'])).status, 'passed')
  const deleted = await lint(root, ['deleted.ts'])
  assert.equal(deleted.status, 'skipped')
  assert.deepEqual(deleted.cleared, ['deleted.ts'])
})

test('per-file results include findings beyond the diagnostic cap and exclude unchecked paths', async t => {
  const root = await project(t)
  await writeFile(join(root, 'broken.ts'), 'debugger;\n'.repeat(9))
  await writeFile(join(root, 'also-broken.json'), '{')
  const deleted = Array.from({ length: 30 }, (_, i) => 'deleted-' + i)
  const result = await lint(root, ['broken.ts', 'also-broken.json', ...deleted, 'untested.ts'])
  assert.doesNotMatch(result.message, /also-broken/)
  assert.deepEqual(result.issues, ['broken.ts', 'also-broken.json'])
  assert.deepEqual(result.cleared, deleted)
})

test('lint omits escaping paths, symlinks, secrets, binary files and large files', async t => {
  const root = await project(t)
  await writeFile(join(root, '../outside.ts'), 'debugger;')
  await symlink(join(root, '../outside.ts'), join(root, 'alias.ts'))
  await symlink(join(root, '..'), join(root, 'link'))
  await writeFile(join(root, '.env.local'), 'debugger;')
  await writeFile(join(root, 'binary'), 'data\0')
  await writeFile(join(root, 'big'), Buffer.alloc(256 * 1024 + 1, 'a'))
  const files = ['../outside.ts', 'alias.ts', 'link/outside.ts', '.env.local', 'binary', 'big']
  const result = await lint(root, files, { eslint: true })
  assert.equal(result.status, 'skipped')
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.cleared, [])
})

test('ESLint is opt-in, runs once with literal arguments and preserves input', async t => {
  const root = await project(t)
  const files = ['src name; echo x.ts', '--fix.js']
  for (const file of files) await writeFile(join(root, file), 'let value = 1')
  await fakeEslint(root, `
    require('node:fs').writeFileSync('called.json', JSON.stringify(process.argv.slice(2)))
    console.log('Expected a constant API_KEY=private-lint-data')
    process.exitCode = 1
  `)
  assert.equal((await lint(root, files)).status, 'passed')
  await assert.rejects(readFile(join(root, 'called.json')), { code: 'ENOENT' })
  const result = await lint(root, [...files, files[0]], { eslint: true })
  assert.equal(result.status, 'failed')
  assert.deepEqual(result.issues, files)
  assert.deepEqual(result.cleared, [])
  assert.match(result.message, /Expected a constant/)
  assert.doesNotMatch(result.message, /private-lint-data/)
  const args = JSON.parse(await readFile(join(root, 'called.json'), 'utf8'))
  assert.deepEqual(args, ['--no-color', '--', ...files.map(file => join(root, file))])
  assert.equal(await readFile(join(root, files[0]), 'utf8'), 'let value = 1')
})

test('ESLint headings narrow failures without clearing built-in issues or trusting unexpected paths', async t => {
  const root = await project(t)
  const files = ['first.js', 'second.js', 'third.js', 'clean.md']
  for (const file of files) await writeFile(join(root, file), file === 'second.js' ? 'debugger;' : 'ok')
  const run = () => lint(root, files, { eslint: true })
  const missing = await run()
  assert.equal(missing.status, 'error')
  assert.deepEqual(missing.issues, files.slice(0, 3))
  assert.deepEqual(missing.cleared, ['clean.md'])
  await fakeEslint(root, `
    console.log(process.argv[4])
    console.log('  1:1 error Test error')
    console.log('/outside.js')
    process.exitCode = 1
  `)
  const result = await run()
  assert.deepEqual(result.issues, ['first.js', 'second.js'])
  assert.deepEqual(result.cleared, ['third.js', 'clean.md'])
  await fakeEslint(root, '')
  const clean = await run()
  assert.equal(clean.status, 'failed')
  assert.deepEqual(clean.issues, ['second.js'])
  assert.deepEqual(clean.cleared, ['first.js', 'third.js', 'clean.md'])
})

test('ESLint errors, missing and external executables, timeouts and excessive output are bounded', async t => {
  const root = await project(t)
  await writeFile(join(root, 'index.js'), 'true')
  const run = opts => lint(root, ['index.js'], { eslint: true, ...opts })
  assert.equal((await run()).status, 'error')
  await fakeEslint(root, 'setTimeout(() => {}, 30000)')
  assert.match((await run({ timeoutMs: 180 })).message, /timed out/)
  await fakeEslint(root, "console.log('x'.repeat(100000))")
  assert.match((await run()).message, /exceeded/)
  await fakeEslint(root, "process.exitCode = 2")
  assert.equal((await run()).status, 'error')
  await fakeEslint(root, '')
  assert.equal((await run()).status, 'passed')
  const script = join(root, 'node_modules/eslint/bin/eslint.js')
  await rm(script)
  await writeFile(join(root, '../external.js'), '')
  await symlink(join(root, '../external.js'), script)
  assert.equal((await run()).status, 'error')
})
