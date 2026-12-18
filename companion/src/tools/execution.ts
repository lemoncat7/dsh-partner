// Properties of DSH operations, independent of the speaker and the wording
// of a request. Generated files are admitted only by their own tool contract.
const image=/\.(?:png|webp|jpe?g|gif)$/i
const video=/\.(?:mp4|webm|mov)$/i
const audio=/\.(?:mp3|wav|ogg|opus|m4a|flac)$/i
export const documentFile=/\.(?:pdf|docx?|xlsx?|pptx?|txt|md|csv|json|zip)$/i
type Generator={files:RegExp;long?:true;references?:true}
const generators:ReadonlyMap<string,Generator>=new Map<string,Generator>([
  ['generate_image',{files:image,long:true,references:true}],['edit_image',{files:image,long:true}],
  ['generate_video',{files:video,long:true}],['render_video',{files:video,long:true}],
  ['generate_music',{files:audio,long:true}],['generate_audio',{files:audio}],
  ['generate_voice',{files:audio}],['text_to_speech',{files:audio}],
  ['generate_document',{files:documentFile}],['generate_pdf',{files:/\.pdf$/i}],
  ['generate_spreadsheet',{files:/\.(?:xlsx?|csv)$/i}],
  ['generate_presentation',{files:/\.pptx?$/i}],['generate_archive',{files:/\.zip$/i}],
])
export const generatorFor=(name:string)=>generators.get(name)
export const usesReferences=(name:string)=>!!generatorFor(name)?.references
export const imageGenerator=(generator:Generator)=>generator.files===image

const shells=new Set(['shell','bash','exec_command','run_command','terminal'])
const commands=new Set(['sleep','ffmpeg','pytest','make'])
const packages=new Set(['npm','pnpm','yarn'])
const builders=new Set(['cargo','go','docker'])

// A scheduling hint only. Look at command positions, not words in strings
// or comments. Never expand variables, interpret scripts or execute a probe.
function longCommand(command:string) {
  let position=0,program=''
  for (const [token] of command.matchAll(/#[^\n]*|[;&|\n]|(?:[^\s;&|'"\\]|\\.|"[^"]*"|'[^']*')+/gu)) {
    if (token.startsWith('#')) continue
    if (';&|\n'.includes(token)) {position=0;continue}
    if (!position) {
      if (/^[A-Za-z_]\w*=/u.test(token)) continue
      program=token.slice(token.lastIndexOf('/')+1)
      if (commands.has(program)) return true
    } else if (position===1) {
      if (packages.has(program)) {
        if (['install','ci','build','test'].includes(token)) return true
        if (token==='run') continue
      }
      if (builders.has(program) && ['build','test','pull'].includes(token)) return true
    }
    position++
  }
  return false
}

export function longOperation(name:string,args:unknown) {
  if (name==='deep_research' || generatorFor(name)?.long) return true
  if (!shells.has(name) || !args || typeof args!=='object') return false
  const command='command' in args?args.command:'cmd' in args?args.cmd:undefined
  return typeof command==='string' && longCommand(command)
}
