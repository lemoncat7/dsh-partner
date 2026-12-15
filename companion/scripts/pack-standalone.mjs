// Make an offline plugin from the same signed-off files used by npm platform
// installs. Build the server and client first with npm run build.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [input,out]=process.argv.slice(2)
if (!input || !out || process.argv.length!==4) throw Error('Usage: node scripts/pack-standalone.mjs RUNTIME OUTPUT')
const runtime=resolve(input), target=resolve(out)
const project=fileURLToPath(new URL('..',import.meta.url))
const read=async path=>JSON.parse(await readFile(join(project,path),'utf8'))
const pkg=await read('package.json')
const pins=await read('anima/runtimes.json')
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const raw=await readFile(join(runtime,'runtime.json'))
const {platform,version,commit,files}=JSON.parse(raw)
const pin=pins[platform]
if (!pin || pin.sha256!==digest(raw) || version!==pin.version || commit!==pin.commit)
  throw Error('The platform manifest does not match the pinned distribution')
const [os,cpu,libc]=platform.split('-')
const stage=await mkdtemp(join(tmpdir(),'companions-package-'))
try {
  for (const file of pkg.files) await cp(join(project,file),join(stage,file),{recursive:true})
  const server=await readFile(join(stage,'dist/index.js'),'utf8')
  if (!server.includes(pin.sha256)) throw Error('Rebuild the server with the pinned runtime manifest')
  await mkdir(join(stage,'runtime'))
  await writeFile(join(stage,'runtime/runtime.json'),raw)
  for (const [file,checksum] of Object.entries(files)) {
    if (file.includes('\\') || file.includes(':') || file.split('/').some(x=>!x || x==='.' || x==='..')) throw Error('Bad path')
    const source=join(runtime,file),dest=join(stage,'runtime',file)
    if (!(await lstat(source)).isFile()) throw Error('Not a regular file')
    const bytes=await readFile(source)
    if (digest(bytes)!==checksum) throw Error('Invalid checksum for '+file)
    await mkdir(dirname(dest),{recursive:true})
    await writeFile(dest,bytes,{flag:'wx',mode:/^python\/(?:bin\/python3|python\.exe)$/.test(file)?0o755:0o644})
  }
  delete pkg.optionalDependencies
  delete pkg.scripts
  Object.assign(pkg,{private:true,os:[os],cpu:[cpu],...(libc && {libc:[libc==='gnu'?'glibc':libc]})})
  pkg.files.push('runtime')
  await writeFile(join(stage,'package.json'),JSON.stringify(pkg,null,2)+'\n')
  await mkdir(target,{recursive:true})
  const args=['pack','--offline','--ignore-scripts','--silent','--pack-destination',target]
  const output=process.env.npm_execpath?.endsWith('npm-cli.js')
    ? execFileSync(process.execPath,[process.env.npm_execpath,...args],{cwd:stage})
    : execFileSync('npm',args,{cwd:stage,shell:process.platform==='win32'})
  console.log(join(target,output.toString().trim()))
} finally {
  await rm(stage,{recursive:true,force:true})
}
