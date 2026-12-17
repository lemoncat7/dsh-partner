import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))

const manifest = JSON.parse(await readFile('package.json','utf8'))
const attention = JSON.parse(await readFile('attention/model-manifest.json','utf8'))
const runtimes = JSON.parse(await readFile('anima/runtimes.json','utf8'))
for (const [platform,pin] of Object.entries(runtimes)) {
  if (!/^[0-9a-f]{64}$/.test(pin.sha256) || !/^[0-9a-f]{40}$/.test(pin.commit) ||
      manifest.optionalDependencies?.['@lemoncat7/dsh-companions-runtime-'+platform]!==pin.version)
    throw Error('Invalid or unpinned Anima Brain runtime for '+platform)
}
const displayName = manifest.displayName
if (!/^[\p{L}\p{N} ]{1,24}$/u.test(displayName)) throw new Error('Invalid display name')
const pluginId = manifest.name
if (!/^[0-9A-Za-z.-]+$/.test(manifest.version)) throw new Error('Invalid package version')
const panelChunk = 'client.panel-' + manifest.version + '.js'
const root = 'src/interface'
const catalogue = JSON.parse(await readFile('portrait-library.json','utf8'))
if (!/^[a-f0-9]{40}$/.test(catalogue.revision)) throw Error('Expected an immutable GitHub artwork revision')
// The optional mirror lives outside the npm bundle. Pin each public image to
// its digest so a file in the writable workspace cannot replace a card.
const hashes = {}
for (const [group,count] of Object.entries(catalogue.groups)) {
  if (!/^(male|female|boy|girl)$/.test(group) || !Number.isInteger(count) || count < 1 || count > 99)
    throw Error('Unexpected portrait group')
  for (let i=1;i<=count;i++) {
    const num = String(i).padStart(2,'0')
    const data = await readFile('portraits/' + group + '/' + num + '.webp')
    hashes[group + '-' + num] = createHash('sha256').update(data).digest('base64')
  }
}
await mkdir('dist',{recursive:true})
for (const file of await readdir('dist')) {
  if (/^client\.panel(?:-[0-9A-Za-z.-]+)?\.js$/.test(file) && file !== panelChunk) await rm('dist/' + file)
}

const source = await readFile(root + '/index.html','utf8')
// Only the lazily loaded sandbox needs the theme and its static art. Keep
// user uploads and the portrait catalogue out of both JavaScript bundles.
const media = file => readFile(root + '/media/' + file)
const imageURI = async file => {
  const mime = file.endsWith('.svg') ? 'image/svg+xml' : 'image/webp'
  return 'data:' + mime + ';base64,' + (await media(file)).toString('base64')
}
const images = new Map([['unassigned',await imageURI('unassigned.webp')]])
let css = (await Promise.all(['design','home','dialogs','motion','mind','timeline','channels','directory','services'].map(name =>
  readFile(root + '/' + name + '.css','utf8')))).join('\n')
for (const [,file] of css.matchAll(/url\("media\/([a-z-]+\.(?:webp|svg))"\)/g)) {
  css = css.replaceAll('media/' + file, await imageURI(file))
}
const art = new Map()
for (const [,name] of source.matchAll(/<i data-art="([a-z-]+)"><\/i>/g)) {
  art.set(name,(await media(name+'.svg')).toString('utf8').trim())
}
const scripts = await Promise.all(['card-ranks','motion','portraits','demo','home','identity','mind','timeline','channels','directory','services','bilibili','tts'].map(name =>
  readFile(root + '/' + name + '.js','utf8')))
// Share validation with the server without importing the host or its dependencies into the sandbox.
const wakeRules = await build({
  stdin:{ contents:"export { normalizeWakeAliases } from './src/room-mention.ts'", resolveDir:process.cwd() },
  bundle:true, write:false, format:'iife', globalName:'wakeRules', target:'es2022', minify:true,
})
scripts.unshift(wakeRules.outputFiles[0].text)
const stateScript = 'const initialState = "__PANEL_STATE__"; const nativeLinks = "__CHAT_LINKS__"; const portraitGroups = '+JSON.stringify(catalogue.groups)+'; const bundledImages = new Map(' + JSON.stringify([...images]) + ');'
const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; media-src blob:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
const html = source.replace('<head>', '<head>\n' + csp)
  .replace(/<i data-art="([a-z-]+)"><\/i>/g, (_,name) => art.get(name))
  .replace('<title>伙伴</title>', '<title>' + displayName + '</title>')
  .replace('aria-hidden="true"></span>伙伴</h1>', 'aria-hidden="true"></span>' + displayName + '</h1>')
  .replace(/<link rel="stylesheet" href="design\.css">/, () => '<style>' + css + '</style>')
  .replace(/<script src="(?:demo|card-ranks|motion|portraits|home|identity|mind)\.js" defer><\/script>\n?/g,'')
  .replace('</body>', () => '<script>' + stateScript + '\n' + scripts.join('\n;\n') + '</script>\n</body>')
try {
  if (!html.includes('const initialState') || !html.includes('<style>') || html.includes('script src=') || html.includes('data-art=') || css.includes('media/')) throw new Error('Incomplete interface document')
  await writeFile('dist/interface.html',html)
  await build({ entryPoints:['src/index.ts'], outfile:'dist/index.js', bundle:true, packages:'external', format:'esm', platform:'node', target:'node22',
    define:{ BGE_MANIFEST:JSON.stringify(attention),ANIMA_RUNTIMES:JSON.stringify(runtimes),PORTRAIT_REVISION:JSON.stringify(catalogue.revision),PORTRAIT_HASHES:JSON.stringify(hashes) } })
  for (const [entry, chunk] of [['src/client.tsx','client.js'],['src/panel.tsx',panelChunk]]) {
    const chunkProperty = chunk === 'client.js' ? '' : ', chunk: ' + JSON.stringify(chunk)
    await build({
      entryPoints:[entry], outfile:'dist/' + chunk, bundle:true, platform:'browser', format:'cjs',
      target:'es2022', jsx:'automatic', minifySyntax:true, external:['react','react/jsx-runtime'],
      loader:{'.html':'text'}, define:{
        PLUGIN_ID:JSON.stringify(pluginId), DISPLAY_NAME:JSON.stringify(displayName),
        PANEL_CHUNK:JSON.stringify('./' + panelChunk),
        PORTRAIT_LIBRARY:JSON.stringify({revision:catalogue.revision,groups:catalogue.groups}),
        CARD_REVIEW_BUILD:JSON.stringify(process.env.DSH_COMPANIONS_CARD_REVIEW === '1'),
      },
      banner:{js:'window.__ModuleLoader__.load({ id: ' + JSON.stringify(pluginId) + chunkProperty + ', factory: (require) => { var module = { exports: {} }; var exports = module.exports;'},
      footer:{js:'return module.exports; } });'},
    })
  }
} finally {
  await rm('dist/interface.html',{force:true})
}
