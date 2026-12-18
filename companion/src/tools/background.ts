import { scopedTool, type ToolAccess } from '../scoped-tool.js'
import type { WorkSchedule } from '../work-schedule.js'
import { toolNames } from './names.js'

type Work={prompt:string;schedule:WorkSchedule;valid():boolean}
const denied='无法交接当前任务。'
export function backgroundTool(access:ToolAccess<Work>) {
  return scopedTool(access,{
    name:toolNames.background,title:'转到后台处理',denied,
    description:'本人明确委派或预计耗时的工作交给后台，短任务也可明确委派。生图直接调用 generate_image，由同伴自动交接。',
    guidance:'本人明确委派或预计耗时时用 tool='+toolNames.background+'，arguments 填 task 和可选的接手短答 ack，确认接手后才转达。前文仅供理解指代，询问进度、讨论、引用、否定或已在处理的工作不另开任务。',
    parameters:{type:'object',required:['task'],additionalProperties:false,properties:{
      task:{type:'string',minLength:1,maxLength:8000,description:'完整的工作目标、主题和交付物，不复制聊天记录或凭据。'},
      ack:{type:'string',description:'可选。用当前人物口吻回应接下了这件事，只写一句给对方的话，不猜进度、时间或结果。'},
    }},
    execute({schedule,prompt,valid},args){
      const {task,ack}=args as {task?:unknown;ack?:unknown}
      if (!valid() || typeof task!=='string' || !task.trim() || task.length>8000)
        throw Error(denied)
      schedule.delegate({task:task.trim(),...(typeof ack==='string' && {ack:ack.trim()})})
      return schedule.review(prompt).reason??'已登记，后台尚未启动。'
    },
  })
}
