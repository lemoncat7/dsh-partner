const prepared=/^已备好 ([1-9]\d?) 份(图片|文档|视频|音频|压缩包|文件|混合附件)$/u
export function taskState(summary:string,body:string,current:boolean) {
  if (current) {
    if (summary!==body) return
    const ready=prepared.exec(summary)
    if (ready) return ready[2]+'已完成，备好 '+ready[1]+' 份'
    if (summary==='任务未完成') return '任务未完成，本次执行已经结束'
    if (summary==='任务已返回结果') return '本次执行已结束，结果已回复，是否全部完成以实际答复为准'
    return
  }
  // The old version stored free prose, not a machine-readable outcome.
  // Recognize only our former envelope and never copy any of its text.
  if (summary==='后台任务未完成') return '任务未完成，本次执行已经结束'
  if (summary==='后台任务结果') return '已有结果，是否完成尚不明确'
  const [line,...links]=body.split('\n')
  if (!summary || line?.slice(0,100)!==summary || /^(?:输入 @|来自 QQ|QQ (?:群|私聊))/u.test(summary)) return
  if (!links.length) return '之前已回复，无法从旧记录确认任务是否成功'
  if (links.length>64 || !links.every(link=>/^\[查看文件\]\(<\/[^<>\r\n]+>\)$/u.test(link))) return
  const kind=links.every(link=>/\.(?:png|webp|jpe?g|gif)>\)$/iu.test(link))?'图片':'附件'
  return kind+'已完成，备好 '+links.length+' 份'
}
