import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
const commit = '54b915b58624151495ed2be2043df6dbe1dafdaa'
const source = process.env.DSH_ANIMA_PACK_SOURCE
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const pack = (src, out, ...args) => spawnSync(process.execPath,
  ['scripts/pack-anima-runtime.mjs', src, out, ...args], { cwd: project, encoding: 'utf8' })

function directory(t) {
  const base = mkdtempSync(join(tmpdir(), 'anima-pack-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

test('packing rejects a wrong SDK, a linked version and a preexisting output', t => {
  const base = directory(t)
  const src = join(base, 'source')
  const out = join(base, 'out')
  mkdirSync(join(src, 'versions'), { recursive: true })
  const active = join(src, 'active.json')
  writeFileSync(active, JSON.stringify({ commit, version: '0.5.0' }))
  assert.match(pack(src, out).stderr, /active.json/)
  assert.match(pack(src, out, 'linux-undefined').stderr, /platform/)
  assert.match(pack(src, join(src, 'nested')).stderr, /outside source/)
  writeFileSync(active, JSON.stringify({ commit, version: '0.6.0' }))
  const target = join(base, 'elsewhere')
  mkdirSync(target)
  symlinkSync(target, join(src, 'versions', commit), process.platform === 'win32' ? 'junction' : 'dir')
  assert.match(pack(src, out).stderr, /Invalid runtime input: versions/)
  assert.ok(!existsSync(out))
  mkdirSync(out)
  writeFileSync(join(out, 'keep'), 'existing')
  assert.notEqual(pack(src, out).status, 0)
  assert.equal(readFileSync(join(out, 'keep'), 'utf8'), 'existing')
})

test('packaged CPython opens FTS5, imports all dependencies and runs both SDK entry points', {
  skip: !source && 'Set DSH_ANIMA_PACK_SOURCE to a clean standalone runtime',
}, t => {
  const out = join(directory(t), 'runtime')
  const run = pack(source, out)
  assert.equal(run.status, 0, run.stderr)
  const proof = JSON.parse(run.stdout)
  assert.equal(proof.sha256, digest(join(out, 'runtime.json')))
  const { files } = JSON.parse(readFileSync(join(out, 'runtime.json')))
  assert.equal(Object.keys(files).length, proof.count)
  for (const [file, expected] of Object.entries(files)) {
    assert.match(file, /^(active\.json$|python\/|deps\/|versions\/)/)
    assert.doesNotMatch(file, /__pycache__|\.pyc$|\.sqlite3|direct_url|site-packages|\\/)
    assert.equal(digest(join(out, file)), expected)
  }
  const python = join(out, process.platform === 'win32' ? 'python/python.exe' : 'python/bin/python3')
  assert.ok(lstatSync(python).isFile())
  function check(...args) {
    const proc = spawnSync(python, ['-I', '-B', ...args], { cwd: project, encoding: 'utf8', timeout: 30000 })
    assert.equal(proc.status, 0, proc.stderr)
    return proc.stdout
  }
  check('-c', [
    'import sqlite3, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import annotated_types, anyio, certifi, h11, httpcore, httpx, idna, pydantic, pydantic_core',
    'import typing_extensions, typing_inspection, tzdata',
    'sqlite3.connect(":memory:").execute("CREATE VIRTUAL TABLE f USING fts5(t)")',
    'with httpx.Client(trust_env=False): pass',
  ].join('\n'), join(out, 'deps'))
  assert.equal(JSON.parse(check('anima/update.py', '--root', out, 'status')).commit, commit)
  check('anima/worker.py', '--check', out, commit)
})
