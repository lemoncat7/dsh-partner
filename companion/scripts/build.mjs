import { build } from 'esbuild'
import { readFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))

const manifest = JSON.parse(await readFile('package.json','utf8'))
const displayName = manifest.displayName
if (!/^[\p{L}\p{N} ]{1,24}$/u.test(displayName)) throw new Error('Invalid display name')
const pluginId = manifest.name
if (!/^[0-9A-Za-z.-]+$/.test(manifest.version)) throw new Error('Invalid package version')
const panelChunk = 'client.panel-' + manifest.version + '.js'
const root = 'src/interface'
const catalogue = JSON.parse(await readFile('portrait-library.json','utf8'))
if (!/^[a-f0-9]{40}$/.test(catalogue.revision)) throw Error('Expected an immutable GitHub artwork revision')
await mkdir('dist',{recursive:true})
for (const file of await readdir('dist')) {
  if (/^client\.panel(?:-[0-9A-Za-z.-]+)?\.js$/.test(file) && file !== panelChunk) await rm('dist/' + file)
}

const source = await readFile(root + '/index.html','utf8')
const images = new Map()
for (const file of await readdir(root + '/media')) {
  if (!/^[a-z0-9-]+\.webp$/.test(file)) throw new Error('Unexpected media asset: ' + file)
  images.set(file.slice(0,-5),'data:image/webp;base64,' + (await readFile(root + '/media/' + file)).toString('base64'))
}
const css = await readFile(root + '/design.css','utf8')
const scripts = await Promise.all(['profile-samples.js','card-ranks.js','motion.js','portraits.js','demo.js'].map(file => readFile(root + '/' + file,'utf8')))
const stateScript = 'const initialState = "__PANEL_STATE__"; const nativeLinks = "__CHAT_LINKS__"; const portraitGroups = '+JSON.stringify(catalogue.groups)+'; const portraitStyles = '+JSON.stringify(catalogue.styles)+'; const bundledImages = new Map(' + JSON.stringify([...images]) + ');'
const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
const html = source.replace('<head>', '<head>\n' + csp)
  .replace('<title>伙伴</title>', '<title>' + displayName + '</title>')
  .replace('aria-hidden="true"></span>伙伴</h1>', 'aria-hidden="true"></span>' + displayName + '</h1>')
  .replace(/<link rel="stylesheet" href="design\.css">/, () => '<style>' + css + '</style>')
  .replace(/<script src="(?:demo|profile-samples|card-ranks|motion|portraits)\.js" defer><\/script>\n?/g,'')
  .replace('</body>', () => '<script>' + stateScript + '\n' + scripts.join('\n') + '</script>\n</body>')
try {
  if (!html.includes('const initialState') || !html.includes('<style>') || html.includes('script src=')) throw new Error('Incomplete interface document')
  await writeFile('dist/interface.html',html)
  await build({ entryPoints:['src/index.ts'], outfile:'dist/index.js', format:'esm', platform:'node', target:'node22' })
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
