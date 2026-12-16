import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [source, output] = process.argv.slice(2)
if (!source || !output) throw Error('Usage: node scripts/pack-bge-model.mjs MODEL_DIR OUTPUT_DIR')

const assets = fileURLToPath(new URL('../attention/', import.meta.url))
const manifestText = await readFile(join(assets, 'model-manifest.json'), 'utf8')
const manifest = JSON.parse(manifestText)
const { name, version } = manifest.npm
const modelFiles = ['model.onnx', 'tokenizer.json']
const notices = ['LICENSE', 'LICENSE-APACHE-2.0', 'NOTICE', 'README.md']
const files = [...modelFiles, ...notices, 'model-manifest.json']
if (manifest.files.length !== modelFiles.length || !modelFiles.every(path => manifest.files.some(entry => entry.path === path))) {
  throw Error('Unexpected BGE model file list')
}

const stage = await mkdtemp(join(tmpdir(), 'dsh-bge-'))
try {
  for (const entry of manifest.files) {
    const path = join(stage, entry.path)
    await copyFile(join(source, entry.path), path)
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk)
      bytes += chunk.length
    }
    if (bytes !== entry.bytes || hash.digest('hex') !== entry.sha256) throw Error('Model checksum mismatch: ' + entry.path)
  }
  for (const file of notices) await copyFile(join(assets, 'model-package', file), join(stage, file))
  await writeFile(join(stage, 'model-manifest.json'), manifestText)
  await writeFile(join(stage, 'package.json'), JSON.stringify({
    name, version,
    description: 'DSH 同伴的本地中文语义模型 BGE small zh v1.5 与分词器',
    license: '(MIT AND Apache-2.0)',
    repository: { type: 'git', url: 'git+https://github.com/lemoncat7/dsh-partner.git', directory: 'companion/attention' },
    files,
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
  }, null, 2) + '\n')

  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json'], { cwd: stage, encoding: 'utf8' }))
  const expected = new Set([...files, 'package.json'])
  for (const { path } of packed.files) if (!expected.delete(path)) throw Error('Unexpected package file: ' + path)
  if (expected.size) throw Error('Missing package files: ' + [...expected].join(', '))
  await mkdir(output, { recursive: true })
  const file = resolve(output, packed.filename)
  await copyFile(join(stage, packed.filename), file)
  console.log(JSON.stringify({ file, size: packed.size, unpackedSize: packed.unpackedSize, integrity: packed.integrity }))
} finally {
  await rm(stage, { recursive: true, force: true })
}
