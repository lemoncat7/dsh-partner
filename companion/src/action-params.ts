import type { ApiSchema } from '../../src/channels/qq/action-catalog.js'

type Fields=Record<string,unknown>
const object=(v:unknown):v is Fields=>!!v && typeof v==='object' && !Array.isArray(v)

// Internal operations and service actions share this bounded schema subset.
export function validateActionParams(schema:ApiSchema,value:unknown,label='QQ') {
  const types=Array.isArray(schema.type)?schema.type:[schema.type]
  const valid=types.some(t=>t==='object'?object(value):t==='array'?Array.isArray(value):
    t==='integer'?Number.isSafeInteger(value):t==='string'||t==='boolean'?typeof value===t:false)
  if (!valid || schema.enum && !schema.enum.includes(value) || schema.not && value===schema.not.const)
    throw Error('请检查 '+label+' 参数类型和允许值。')
  if (typeof value==='number' && (value<(schema.minimum??-Infinity) || value>(schema.maximum??Infinity)))
    throw Error(label+' 参数超出范围。')
  if (typeof value==='string' && (value.length<(schema.minLength??0) || value.length>(schema.maxLength??12000)))
    throw Error(label+' 参数长度无效。')
  if (Array.isArray(value)) {
    if (!schema.items || value.length>(schema.maxItems??100)) throw Error(label+' 参数数量无效。')
    for (const item of value) validateActionParams(schema.items,item,label)
  } else if (object(value)) {
    const fields=schema.properties??{}
    for (const key of schema.required??[]) if (!Object.hasOwn(value,key)) throw Error('请填写 '+key+'。')
    for (const [key,item] of Object.entries(value)) {
      if (!Object.hasOwn(fields,key)) {
        // The QQ/Bilibili service validates the payload against the chosen
        // operation's own schema after resolving its grant.
        if (schema.additionalProperties===true) continue
        throw Error(label+' 操作包含未支持的字段。')
      }
      validateActionParams(fields[key]!,item,label)
    }
  }
}
