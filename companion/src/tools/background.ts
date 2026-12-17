import { scopedTool, type ToolAccess } from '../scoped-tool.js'
import { toolNames } from './names.js'

type Work={task?:string;valid():boolean}
const denied='无法交接当前任务。'
export function backgroundTool(access:ToolAccess<Work>) {
  return scopedTool(access,{
    name:toolNames.background,title:'转到后台处理',output:'string',denied,
    description:'本人明确委派或预计耗时的工作交给后台，短任务也可明确委派。task 写清目标、主题和交付物，不传凭据，不复制聊天历史，不轮询。生图请直接调用 generate_image，由同伴自动交接。',
    handoff:'交给后台处理',
    guidance:'本人明确要求后台处理时，短任务也调用 companions_background。程序模式在 run_code 中用 await tools.companions_background({task})。结合本人的前文写清任务、主题和交付物。询问状态、讨论、否定或取消不新建任务。等真实接手回执再说已启动，历史回复和登记都不算回执。',
    parameters:{type:'object',required:['task'],additionalProperties:false,properties:{task:{type:'string',minLength:1,maxLength:8000}}},
    execute(work,args){
      const task=(args as {task?:unknown})?.task
      if (!work.valid() || work.task || typeof task!=='string' || !task.trim() || task.length>8000)
        throw Error(denied)
      work.task=task.trim()
      return '已登记，等待后台接收。'
    },
  })
}
