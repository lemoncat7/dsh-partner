// Small, local classifier on frozen BGE embeddings. Each row describes the
// current utterance only. Caller/recipient and delivery evidence stay separate.
const examples={
  call:['在不','来一下','在吗','你来啦','有空吗','你人呢','帮我想想','有事问你','听见了吗','你觉得呢','你怎么看','快出来','你过来看看','能帮个忙吗','怎么了','好久不见','等你呢','早呀','想问你个事','找你有事','轮到你了','醒了没','有时间么','来看一下这个'],
  follow:['然后呢','真的假的','是这么回事啊','我还以为是另一种','你接着说','那你呢','再来一个','你说的那个','我不信','为啥呀','有多大','到底是谁','说来听听','哪个更好','我选第二个','后面怎么样了','就是这个意思','那可不一定','不是刚才那个','还可以换吗','那就这样定了','猜不出来','就它了','这名字好听吗'],
  join:['大家周末去哪玩','今晚有没有人打球','有人看过这部电影吗','今天的云特别好看','有人懂这个吗','来聊聊音乐吧','推荐点好玩的游戏','有喜欢画画的吗','你们怎么看这件事','今天终于通关了','我做了个新东西','一起组队吗','来猜个谜','给大家讲个笑话','好想去海边','有谁想一起去','最近在看什么书','有人听过这首歌吗','今天看到一只小猫','有没有适合新手的教程','比赛太精彩了','有谁玩过这个','大家给点建议','终于把作业做完了'],
  quiet:['的东西还在这','说他晚点到','在另一间屋里','刚走了','不是在问你','的书谁拿了','小王你过来一下','我在跟小雨说话','别再回复了','你们俩慢慢说','不聊了','老李帮我确认一下','今天不在家','刚才说过了','的照片我收到了','去吃饭了','打卡','好','收到','谢谢','嗯嗯','知道了','我先走了','下次聊'],
}
const checks={
  call:['出来一下呗','能听见我说话吗','你还在不在','来帮帮忙','方便问个问题吗','你在忙什么呢'],
  follow:['再后来呢','这是真的吗','再给我说一个','我还是选第一个','怎么会这样呀','你继续讲'],
  join:['各位有什么好玩的推荐吗','有人要一起玩游戏吗','大家今晚去哪里吃饭','想听听大家的想法','有没有人懂摄影','昨天发现一家很棒的小店'],
  quiet:['的外套落在教室了','谢谢大家','我是在叫小陈','阿明你来一下','我下线了','好的收到'],
}
const labels=Object.keys(examples), count=labels.length, dim=512
const dot=(x,w)=>{
  let sum=0
  for(let j=0;j<dim;j++)sum+=x[j]*w[j]
  return sum
}
function probabilities(weights,x) {
  const logits=weights.map(w=>dot(x,w))
  const max=Math.max(...logits),values=logits.map(v=>Math.exp(v-max))
  const sum=values.reduce((n,v)=>n+v,0)
  return values.map(v=>v/sum)
}
export function trainedHead(data) {
  const bytes=Buffer.from(data,'base64')
  if(bytes.length!==dim*count*4)throw Error('Unexpected classifier size')
  const weights=labels.map((_,i)=>Float32Array.from({length:dim},(_,j)=>bytes.readFloatLE((i*dim+j)*4)))
  if(weights.some(w=>!w.every(Number.isFinite)))throw Error('Invalid classifier')
  return x=>{
    const [call,follow,join,quiet]=probabilities(weights,x)
    return {call,follow,join,quiet}
  }
}

export async function train(encode,interests) {
  const rows=corpus=>labels.flatMap((label,y)=>corpus[label].map(text=>({text,y})))
  const training=rows(examples),test=rows(checks)
  const topics=[...new Set(interests)].slice(0,6)
  for(const topic of topics)training.push({text:'有人也'+topic.slice(0,72)+'吗',y:labels.indexOf('join')})
  const dataset=training.concat(test)
  for(let i=0;i<dataset.length;i+=8) {
    const batch=dataset.slice(i,i+8)
    const vectors=await encode(batch.map(row=>row.text))
    batch.forEach((row,index)=>{row.x=vectors[index]})
  }
  // Deterministic, class-balanced multinomial logistic regression. A held-out
  // set never participates in fitting. No labels or text leave this process.
  const w=labels.map(()=>new Float64Array(dim))
  const sizes=labels.map((_,i)=>training.filter(row=>row.y===i).length)
  for(let epoch=0;epoch<90;epoch++) {
    const gradients=labels.map(()=>new Float64Array(dim))
    for(const {x,y} of training) {
      const p=probabilities(w,x)
      for(let k=0;k<count;k++) {
        const change=(Number(y===k)-p[k])/sizes[y]
        for(let j=0;j<dim;j++)gradients[k][j]+=change*x[j]
      }
    }
    const rate=6/(1+epoch/32)
    for(let k=0;k<count;k++)for(let j=0;j<dim;j++)w[k][j]+=rate*(gradients[k][j]-.007*w[k][j])
  }
  const packed=Buffer.alloc(dim*count*4)
  w.forEach((line,k)=>line.forEach((v,j)=>packed.writeFloatLE(v,(k*dim+j)*4)))
  const weights=packed.toString('base64')
  const predict=trainedHead(weights)
  const correct=test.filter(({x,y})=>{
    const scores=Object.values(predict(x))
    return scores.indexOf(Math.max(...scores))===y
  }).length
  if(correct<test.length/2)throw Error('Validation failed')
  return {weights,samples:training.length,correct,total:test.length}
}
