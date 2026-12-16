'use strict';

// All derivation is ephemeral. An excerpt is never promoted to a
// confirmed memory just because the owner opened the timeline.
function timelineLink(open,label='记忆时间线') {
  const nav=mindButton(label,'timeline',open,'journal-link');
  nav.prepend(mark('memory'));
  nav.append(make('i','key-arrow'));
  return nav;
}
const timelineDay=at=>{
  const d=new Date(at);
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
};
function shiftDay(day,offset) {
  const d=new Date(day+'T12:00:00');
  d.setDate(d.getDate()+offset);
  return timelineDay(d);
}
// Summary dates belong to the engine's reporting day. Do not reparse a
// YYYY-MM-DD value at UTC midnight and shift the displayed day on mobile.
function recapDate(date,today) {
  const [year,month,day]=date.split('-');
  const relative=date===today?'今天':date===shiftDay(today,-1)?'昨天':'';
  return (year===today.slice(0,4)?'':year+' 年 ')+Number(month)+' 月 '+Number(day)+' 日'+(relative?' · '+relative:'');
}
// Check an active summary a few times, with no background refresh on
// pending days and no late replacement of edits or deletion confirmations.
function watchRunningSummary(view) {
  view.cancel?.();
  const delays=[2000,4000,8000,15000];
  const days=view.model.journal?.days;
  if (!days?.some(day=>day.status==='running')) return;
  view.pollRound??=0;
  if(view.pollRound>=delays.length)return;
  const idle=()=>inSheet(view) && view.cancel===cancel && !view.busy && !document.hidden;
  const cancel=view.cancel=()=>{clearTimeout(timer);view.cancel=undefined};
  const timer=setTimeout(async()=>{
    if(!idle())return;
    view.pollRound++;
    let data;
    try {
      data=await portraits.host('mind',{id:view.partner.id});
    } catch {
      if(idle())watchRunningSummary(view);
      return;
    }
    if(!idle())return;
    if(days.every(row=>row.status!=='running'||data.journal?.days.some(day=>day.date===row.date&&day.status==='running'))) {
      watchRunningSummary(view);
      return;
    }
    const body=get('inspect-body'),top=body.scrollTop;
    fillSheet(view,data);
    body.scrollTop=top;
  },delays[view.pollRound]);
}
function renderJournal(view) {
  if(view.editJournal){
    setSettingsBack(inspector,view.editJournal.back);
    delete view.editJournal;
  }
  const {summary:m,journal}=view.model;
  const automatic=m.policy==='automatic';
  const running=automatic && identityFor(view.partner).enabled!==false;
  const available=journal?.available===true;
  const toggle=mindSwitch('memory','journal',m,change=>writeMind(view,change));
  const detail=m.policy==='review'?'仍按旧设置保留原文，新提议待确认。开启后自动记录，已有待确认条目保留。':
    !automatic?'已暂停，保留已有记忆。开启后会用 DSH 默认模型整理每日摘要，可能计费。':
    !running?'角色已暂停。恢复角色后继续记录。':
    '每天 00:10（北京时间）用 DSH 默认模型整理主会话和专属账号的交流，可能计费。';
  const label=make('label','enable-role journal-toggle');
  label.append(stack('journal-caption',make('strong','','自动记录'),make('small','',detail)),toggle);
  const header=stack('journal-controls',label);
  if(m.policy==='review')header.append(mindButton('停止旧版记录','pause',()=>writeMind(view,{op:'policy',policy:'paused'})));
  if(!available && running)header.append(make('p','subtle','暂时无法使用 Anima Brain 生成每日摘要，请检查引擎状态。'));
  const days=journal?.days??[];
  const today=journal?.today;
  const pending=days.some(day=>day.status==='running'||day.status==='pending'&&day.date!==today);
  const list=stack('day-recaps');
  if(available && running && today && !days.some(day=>day.date===today)) {
    const current=stack('day-recap',make('time','',recapDate(today,today)),make('p','subtle','今天还没有新的记录。'));
    current.dataset.date=today;
    list.append(current);
  }
  function openJournalPage(mode,op) {
    const top=get('inspect-body').scrollTop;
    const back=setSettingsBack(inspector,async()=>{
      setSettingsBack(inspector,back);
      await openMind('journal');
      if(inspector.dataset.sheet==='journal'){
        get('inspect-body').scrollTop=top;
        inspector.querySelector('[data-op='+op+']')?.focus({preventScroll:true});
      }
    },'返回共同记忆');
    void openMind(mode);
  }
  const timeline=timelineLink(()=>openJournalPage('timeline','timeline'));
  const notes=mindButton(m.pending?'管理记忆 · '+m.pending+' 条待确认':'管理记忆条目','notes',()=>openJournalPage('memory','notes'));
  notes.append(make('i','key-arrow'));
  const footer=stack('journal-footer',notes);
  if(pending||!available)footer.append(mindButton('刷新','refresh',()=>openMind('journal')));
  const current=day=>day.date===today && day.status==='pending';
  const message=day=>day.status==='ready'?day.text:day.status==='failed'?'摘要未能生成。':
    !running?'暂停整理中。':day.status==='running'?'正在整理这一天的记忆…':
    current(day)?'今天的记忆正在积累中…':'等待整理…';
  function row(day) {
    const canEdit=day.status==='ready';
    const canRetry=day.status==='failed' && running && available;
    const canDelete=day.status!=='running';
    const item=make('article','day-recap');
    item.dataset.date=day.date;
    item.dataset.status=day.status;
    const time=make('time','',recapDate(day.date,today));
    time.dateTime=day.date;
    const caption=stack('day-caption',time);
    if(day.count)caption.append(make('small','',day.count+' 轮'));
    const text=make('p','day-text',message(day));
    if(!canEdit&&!canRetry&&!canDelete) {
      item.append(caption,text);
      return item;
    }
    const summary=mindButton('','detail',()=>{
      view.expanded=view.expanded===day.date?'':day.date;
      for(const part of list.querySelectorAll('[data-op=detail]')) {
        const open=part===summary && view.expanded===day.date;
        part.setAttribute('aria-expanded',String(open));
        part.nextElementSibling.hidden=!open;
      }
    },'day-overview');
    caption.append(make('i','key-arrow'));
    summary.append(caption,text);
    summary.setAttribute('aria-expanded',String(view.expanded===day.date));
    const controls=stack('note-actions');
    controls.hidden=view.expanded!==day.date;
    const submit=(op,extra)=>writeMind(view,{date:day.date,version:day.version,op,...extra},'journal');
    const reset=()=>{
      const position=get('inspect-body').scrollTop;
      const replacement=row(day);
      item.replaceWith(replacement);
      get('inspect-body').scrollTop=position;
      replacement.querySelector('[data-op=detail]')?.focus({preventScroll:true});
      watchRunningSummary(view);
    };
    if(canRetry)controls.append(make('small','subtle','重试会调用一次默认模型。'),mindButton('重试','retry',()=>submit('retry')));
    if(canEdit)controls.append(mindButton('纠正','edit',()=>{
      view.cancel?.();
      const body=get('inspect-body'),top=body.scrollTop;
      const resume=()=>{
        renderJournal(view);
        body.scrollTop=top;
        body.querySelector('[aria-expanded=true][data-op=detail]')?.focus({preventScroll:true});
      };
      view.editJournal={top,back:setSettingsBack(inspector,resume,'返回共同记忆')};
      const field=make('textarea');
      field.required=true;
      field.maxLength=600;
      field.rows=7;
      field.setAttribute('aria-label','摘要内容');
      field.value=day.text;
      const hint=make('small','subtle','最多 600 字。保存后将按新摘要回忆这一天，原会话保留。');
      const cancel=mindButton('取消','cancel',()=>requestDismiss(inspector,resume),'outline');
      const save=mindButton('保存','save',()=>{
        field.setCustomValidity(field.value.trim()?'':'请填写摘要。');
        if (field.reportValidity())submit('edit',{text:field.value.trim()});
      },'primary');
      const form=stack('memory-form',make('strong','',time.textContent),field,hint,stack('note-actions',cancel,save));
      inspectDialog('journal','纠正摘要',[form]);
      rememberDraft(inspector,form);
      field.focus();
    }));
    if(canDelete)controls.append(mindButton('删除','delete',()=>{
      view.cancel?.();
      const cancel=mindButton('取消','cancel',reset);
      controls.replaceChildren(make('p','subtle','删除当天摘要和对应的对话回忆？原会话和独立记忆条目保留。'),cancel,
        mindButton('确认删除','confirm-delete',()=>submit('delete'),'danger-button'));
      cancel.focus();
    },'text-action remove'));
    item.append(summary,controls);
    return item;
  }
  for(const day of days)list.append(row(day));
  inspectDialog('journal',mindTitles.journal,[header,timeline,list,footer]);
  if(available && running)watchRunningSummary(view);
  else view.cancel?.();
}

function brief(text,limit=58) {
  const chars=Array.from(text.replace(/\s+/gu,' ').trim());
  return chars.length>limit?chars.slice(0,limit).join('')+'…':chars.join('');
}
function excerptReply(turn) {
  return turn?.source==='group'?'':turn?.reply;
}
function timelineEntries(model,turns,now=Date.now()) {
  const all=[];
  const used=new Set();
  const bySeq=new Map(turns.map(t=>[t.seq,t]));
  // A DSH sequence starts over after archiving. Only the engine's explicit
  // note IDs can relate a memory to an excerpt across sessions.
  const byNote=new Map();
  for(const turn of bySeq.values())for(const id of turn.noteIds??[])
    if(!byNote.has(id))byNote.set(id,turn);
  const cares=new Set(model.life.items.map(item=>item.id));
  for(const note of model.notes) {
    if(note.expiresAt && note.expiresAt<=now)continue;
    const turn=byNote.get(note.id);
    const at=note.revised||note.at;
    if(turn)used.add(turn.seq);
    const pending=note.status==='pending',care=cares.has(note.id);
    all.push({at,note,turn,pending,care,clue:!!(pending||care||note.quote||turn||note.repetitions),
      title:note.text,category:memoryLabels[noteKind(note)]});
  }
  for(const turn of bySeq.values())if(!used.has(turn.seq))
    all.push({at:turn.at,turn,title:turn.prompt,category:'对话',clue:false});
  for(const item of model.history)all.push({at:item.at,mood:item,title:item.label+' · '+item.reason,category:'心情'});
  return all.sort((a,b)=>b.at-a.at).map(item=>({...item,day:timelineDay(item.at),
    search:[item.title,item.category,item.note?.quote,item.turn?.prompt,excerptReply(item.turn)]
      .filter(Boolean).join('\n').toLowerCase()}));
}
// Repeated words are navigation aids, never a claim about this person's
// preferences. Count each speaker turn once and omit the assistant's words.
const journalTerms=new WeakMap();
let journalSegmenter;
function topicWords(turn) {
  let terms=journalTerms.get(turn);
  if(terms)return terms;
  terms=new Set();
  journalTerms.set(turn,terms);
  if(!Intl.Segmenter)return terms;
  journalSegmenter??=new Intl.Segmenter('zh-CN',{granularity:'word'});
  const ignored=/^(?:我们|你们|他们|大家|自己|一下|有点|这种|这个|现在|今天|明天|昨天|刚才|知道|不是|还是|可以|需要|什么|怎么|为什么|如果|时候|没有|感觉|就是|觉得|还有|有些|这样|因为|然后|但是|已经|这些|那些|那个|帮我|看看|一个|应该|一起|不要|想要|再来|目前|一直|多次|好多|一些|出来|下来|上来|起来|过去|过来|下去|回去|回头|然后呢|其实|可能|比如|所有|似乎|哪里|那么|一点|之前|这里|一下子|好像|比较|是否|之后|让我|能不能|好了|好的|the|and|you|for|can|that|what|with)$/iu;
  for(const {segment,isWordLike} of journalSegmenter.segment(turn.prompt.slice(0,240))){
    if(isWordLike && /^(?:\p{Script=Han}{2,8}|[a-zA-Z]{3,18})$/u.test(segment) && !ignored.test(segment))
      terms.add(segment.toLowerCase());
    if(terms.size>=16)break;
  }
  return terms;
}
// A selected topic must count and show the same turns, including when an
// earlier page arrives. Full-text search also covers notes and replies.
function* topicTurns(items) {
  const seen=new Set();
  for(const item of items){
    if(!item.turn||item.pending||seen.has(item.turn.seq))continue;
    seen.add(item.turn.seq);
    yield item;
  }
}
function journalMatches(items,query,topic) {
  if(topic)return [...topicTurns(items)].filter(i=>topicWords(i.turn).has(topic));
  return query?items.filter(i=>i.search.includes(query)):items;
}
function recurringTopics(items) {
  const groups=new Map();
  for(const {turn} of topicTurns(items)) {
    for(const term of topicWords(turn)){
      if(!groups.has(term))groups.set(term,new Set());
      groups.get(term).add(turn.seq);
    }
  }
  const topics=[],covered=new Set();
  for(const [word,seqs] of [...groups].sort((a,b)=>b[1].size-a[1].size || b[0].length-a[0].length)){
    if(seqs.size<2)break;
    if(![...seqs].some(seq=>!covered.has(seq)))continue;
    topics.push({word,seqs});
    for(const seq of seqs)covered.add(seq);
    if(topics.length>=3)break;
  }
  return topics;
}
function timelineDigest(items) {
  const confirmed=items.filter(i=>i.note && !i.pending);
  const pending=items.filter(i=>i.pending);
  const turns=new Set(items.flatMap(i=>i.turn?[i.turn.seq]:[]));
  const lines=[];
  const used=new Set();
  // Prefer actual events and changes over repeating the last three messages.
  const topics=[['一起经历',i=>i.note.kind==='event'],['放在心上',i=>i.care],
    ['相处方式',i=>i.note.style||i.note.kind==='boundary'],['偏好',i=>i.note.kind==='preference'],
    ['彼此关系',i=>i.note.kind==='relationship'],['记下的事',()=>true]];
  for(const [title,test] of topics) {
    const hit=confirmed.find(i=>!used.has(i) && test(i));
    if(!hit)continue;
    lines.push({title,text:brief(hit.title),item:hit});
    used.add(hit);
    if(lines.length===2)break;
  }
  const exchanges=items.filter(i=>i.turn && !i.pending && !used.has(i));
  const exchange=exchanges[0];
  if(exchange) {
    lines.push({title:'聊到',text:brief(exchange.turn.prompt),item:exchange});
    if(lines.length===1 && exchanges.length>1) {
      const prior=exchanges.slice(1).find(i=>i.turn.prompt!==exchange.turn.prompt &&
        /打算|计划|准备|约好|下次|目标|希望|想去|决定|已经|完成|终于|发现|遇到|办完|一起去/u.test(i.turn.prompt));
      if(prior)lines.push({title:'还提到',text:brief(prior.turn.prompt),item:prior});
    }
  }
  const mood=items.find(i=>i.mood);
  if(mood && lines.length<3)lines.push({title:'心情',text:brief(mood.title),item:mood});
  return {lines,topics:recurringTopics(items),turns:turns.size,confirmed:confirmed.length,pending:pending.length};
}

function expandedRecords(root) {
  return new Set(Array.from(root.querySelectorAll('.journal-row[open]'),row=>row.dataset.record));
}
function returnToTimeline() {
  switchMemoryView(currentSheet,'timeline');
}
function returnToMemories() {
  const view=currentSheet;
  if(!view?.memoryOrigin||!inSheet(view))return;
  const {back,backLabel,top,tab,search,focusId}=view.memoryOrigin;
  delete view.memoryOrigin;
  view.journal.repaint=undefined;
  setSettingsBack(inspector,back,backLabel);
  Object.assign(view,{mode:'memory',tab,search,focusId});
  fillSheet(view,view.model);
  const body=get('inspect-body');
  body.scrollTop=top;
  body.querySelector('[data-op=timeline]')?.focus({preventScroll:true});
}
function switchMemoryView(view,mode,note) {
  if(!view||!inSheet(view)||view.busy)return;
  const body=get('inspect-body');
  // Keep one origin and one detail at most. The in-list timeline link and
  // the back arrow both unwind a detour instead of stacking more callbacks.
  if(mode==='memory') {
    const active=document.activeElement;
    view.journal.repaint=undefined;
    view.journal.resume={
      top:body.scrollTop,expanded:expandedRecords(body),
      record:active?.closest('.journal-row')?.dataset.record,
      highlight:[...body.querySelectorAll('.journal-highlight')].indexOf(active),
      backLabel:get('inspect-back').getAttribute('aria-label'),
      back:setSettingsBack(inspector,returnToTimeline,'返回记忆时间线'),
    };
  } else if(view.journal?.resume) {
    setSettingsBack(inspector,view.journal.resume.back,view.journal.resume.backLabel);
  } else {
    view.memoryOrigin={
      top:body.scrollTop,tab:view.tab,search:view.search,focusId:view.focusId,
      backLabel:get('inspect-back').getAttribute('aria-label'),
      back:setSettingsBack(inspector,returnToMemories,'返回记忆条目'),
    };
  }
  view.mode=mode;
  view.tab=note?.status||'active';
  view.search='';
  view.focusId=note?.id;
  fillSheet(view,view.model);
  const target=body.querySelector('[data-focused]');
  if(target)target.scrollIntoView({block:'nearest'});
}
function timelineState(resume) {
  return {turns:[],filter:'all',query:'',date:'',limit:12,resume};
}
function renderTimeline(view) {
  const state=view.journal??=timelineState();
  const header=stack('journal-head');
  const tools=stack('journal-tools');
  const filter=make('input');
  filter.type='search';
  filter.setAttribute('aria-label','搜索已加载的记忆和对话');
  filter.placeholder='搜索已加载的记录';
  filter.maxLength=120;
  filter.value=state.query;
  const manage=mindButton('管理记忆','manage',()=>switchMemoryView(view,'memory'),'outline');
  tools.append(filter,manage);
  const topicLabel=make('span');
  const topicBar=stack('journal-topic-filter',topicLabel,mindButton('清除筛选','clear-topic',()=>{
    filter.value='';
    filter.oninput();
    manage.focus({preventScroll:true});
  }));
  const results=stack('journal-results');
  const footer=stack('journal-footer');
  inspectDialog('timeline','记忆时间线',[tools,topicBar,header,results,footer]);
  const body=get('inspect-body');
  const alive=()=>inSheet(view)&&view.mode==='timeline'&&header.isConnected;
  const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const today=timelineDay(Date.now());
  const displayDay=day=>day===today?'今天':day===shiftDay(today,-1)?'昨天':
    (day.slice(0,4)===today.slice(0,4)?'':day.slice(0,4)+' 年 ')+Number(day.slice(5,7))+' 月 '+Number(day.slice(8))+' 日';
  const showNote=note=>switchMemoryView(view,'memory',note);
  function record(item,expanded) {
    const {note,turn,mood}=item;
    const row=make('details','journal-row');
    row.dataset.entryType=note?'note':turn?'turn':'mood';
    row.dataset.record=row.dataset.entryType+'-'+(note?.id??turn?.seq??item.at);
    row.open=expanded.has(row.dataset.record);
    const title=make('summary');
    const originLabel=turnLabel(turn);
    const type=item.pending?'待确认':item.care?'惦记':note?item.category:originLabel||item.category;
    const stamp=make('time','',clock.format(item.at));
    stamp.dateTime=new Date(item.at).toISOString();
    title.append(stamp,make('span','journal-type',type),make('span','journal-title',brief(state.topic?turn.prompt:item.title,88)),make('i','key-arrow'));
    row.append(title);
    const detail=stack('journal-detail');
    if(note) {
      const origin=({direct:'专属账号私聊',group:'专属账号群聊',manual:'手动记录',conversation:'本人会话',import:'导入记录'})[note.source];
      const evidence=note.repetitions>1?' · '+note.repetitions+' 次表达':'';
      const status=item.pending?' · 确认后生效':note.revised?' · 已修订':' · 已记住';
      detail.append(make('small','subtle',origin+status+evidence),make('p','',note.text));
      if(note.quote && (!turn||!turn.prompt.includes(note.quote)))detail.append(make('blockquote','','依据 · '+note.quote));
    }
    if(turn) {
      detail.append(make('small','subtle',originLabel+' · Anima Brain 摘录'),make('blockquote','','我  '+turn.prompt));
      if(excerptReply(turn))detail.append(make('p','',view.partner.name+'  '+turn.reply));
    }
    if(mood)detail.append(make('p','',mood.reason+(mood.delta?'  好感度 '+(mood.delta>0?'+':'')+mood.delta:'')));
    if(note)detail.append(mindButton(item.pending?'去确认或忽略':'查看与修改','inspect-note',()=>showNote(note)));
    row.append(detail);
    return row;
  }
  function paint(reset=false) {
    if(!alive())return;
    if(reset) { state.limit=12; body.scrollTop=0; }
    const all=timelineEntries(view.model,state.turns);
    const query=state.query.trim().toLowerCase();
    const matches=journalMatches(all,query,state.topic);
    topicBar.hidden=!state.topic;
    if(state.topic)topicLabel.textContent='只看我提到「'+state.topic+'」的对话';
    const counts=new Map();
    for(const item of matches)counts.set(item.day,(counts.get(item.day)||0)+1);
    const end=state.end||today, start=shiftDay(end,-6);
    const period=state.date?matches.filter(i=>i.day===state.date):matches;
    const digest=timelineDigest(period);
    const summary=stack('journal-recap');
    const label=state.date?displayDay(state.date)+'总结':query?'搜索结果':'相处总结';
    const caption=[digest.turns+' 轮对话',digest.confirmed+' 条记忆'];
    if(digest.pending)caption.push(digest.pending+' 待确认');
    summary.append(stack('journal-heading',make('strong','',label),make('small','',caption.join(' · '))));
    const showEntry=item=>{
      if(item.note)return showNote(item.note);
      state.filter='all';
      state.limit=Math.max(state.limit,period.indexOf(item)+1);
      paint();
      const selected=results.querySelectorAll('.journal-row')[period.indexOf(item)];
      if(selected){selected.open=true;selected.scrollIntoView({block:'nearest'});}
    };
    for(const {title,text,item} of digest.lines) {
      const line=command('',()=>showEntry(item),'journal-highlight');
      line.append(make('b','',title),make('span','',text),make('i','key-arrow'));
      summary.append(line);
    }
    if(digest.topics.length && !query) {
      const tags=stack('journal-topics',make('b','','反复提及'));
      for(const {word,seqs} of digest.topics)tags.append(mindButton(word+' · '+seqs.size+' 轮','topic',()=>{
        filter.value=word;
        state.topic=word;
        state.query=word;
        state.filter='all';
        paint(true);
      }));
      summary.append(tags);
    }
    if(!digest.lines.length)summary.append(make('p','subtle',digest.pending?'有待确认的线索，确认后才会纳入总结。':
      state.loading?'正在读取记忆摘录…':state.error?'未能载入记忆摘录。':query?'已加载的记录中没有匹配项。':state.date?'这天暂无记录。':'还没有可回顾的记忆。'));
    const dates=stack('journal-dates');
    const jump=(last,day='')=>{state.end=last;state.date=day;paint(true);};
    const older=mindButton('‹','previous-days',()=>jump(shiftDay(start,-1)));
    const newer=mindButton('›','next-days',()=>jump(shiftDay(end,7)>today?today:shiftDay(end,7)));
    older.setAttribute('aria-label','往前七天');
    newer.setAttribute('aria-label','往后七天');
    newer.disabled=end===today;
    const peak=Math.max(1,...counts.values());
    dates.append(older);
    for(let index=0;index<7;index++){
      const key=shiftDay(start,index),total=counts.get(key)||0;
      const cell=command('',()=>jump(end,state.date===key?'':key),'journal-day');
      cell.dataset.day=key;
      cell.setAttribute('aria-label',displayDay(key)+' · '+total+' 条记录');
      cell.setAttribute('aria-pressed',String(state.date===key));
      const level=make('i');
      level.style.height=(total?6+Math.round(Math.sqrt(total/peak)*18):2)+'px';
      if(total)level.className='recorded';
      cell.append(level,make('span','',key===today?'今':key.slice(-2)));
      dates.append(cell);
    }
    dates.append(newer);
    const day=make('input');
    day.type='date';day.max=today;day.value=state.date||end;
    day.setAttribute('aria-label','跳到日期');
    day.onchange=()=>{if(day.value && day.validity.valid)jump(day.value,day.value);};
    const allDates=mindButton('全部日期','all-days',()=>jump(today));
    allDates.setAttribute('aria-pressed',String(!state.date));
    const filters=stack('journal-filters',day,allDates);
    const clues=state.topic?period:period.filter(i=>i.clue||i.turn&&digest.topics.some(t=>t.seqs.has(i.turn.seq)));
    const toggle=mindButton('线索 '+clues.length,'clues',()=>{
      state.filter=state.filter==='all'?'clues':'all';paint(true);
    });
    toggle.setAttribute('aria-pressed',String(state.filter==='clues'));
    filters.append(toggle);
    header.replaceChildren(summary,dates,filters);
    const resume=state.resume;
    const expanded=reset?new Set():resume?.expanded??expandedRecords(results);
    results.replaceChildren();
    const shown=state.filter==='clues'?clues:period;
    if(state.filter==='clues')results.append(make('p','subtle',clues.length?
      '查看反复提及的话题、原话依据、待确认的变化和惦记的事。':'还没有重复话题、原话依据、待确认的变化或惦记的事。'));
    let last='';
    for(const item of shown.slice(0,state.limit)) {
      if(last!==item.day){
        const dateBtn=mindButton(displayDay(item.day),'pick-day',()=>jump(item.day,item.day),'journal-date');
        results.append(dateBtn);
        last=item.day;
      }
      results.append(record(item,expanded));
    }
    footer.replaceChildren();
    if(shown.length>state.limit)
      footer.append(mindButton('再看 12 条','more-items',()=>{state.limit+=12;paint()},'outline'));
    if(state.loading)footer.append(make('span','subtle','正在读取记忆摘录…'));
    else if(state.error)footer.append(make('p','delete-status',state.error),mindButton('重新读取','retry-history',readPage,'outline'));
    else if(state.before)footer.append(mindButton('读取更早的摘录','older-turns',readPage,'outline'));
    footer.append(make('p','subtle','总结只依据已加载的记录。摘录来自 Anima Brain，归档会话后仍可回顾。群聊只显示你的发言。'));
    if(resume) {
      delete state.resume;
      body.scrollTop=resume.top;
      const selected=[...results.querySelectorAll('.journal-row[open]')].find(row=>row.dataset.record===resume.record);
      const focus=selected?.querySelector('[data-op=inspect-note]')||summary.querySelectorAll('.journal-highlight')[resume.highlight]||manage;
      focus.focus({preventScroll:true});
    }
  }
  async function readPage() {
    if(state.loading)return;
    state.loading=true;
    state.error='';
    paint();
    try {
      const result=await portraits.host('history',{id:view.partner.id,before:state.before});
      if(currentSheet!==view || view.journal!==state)return;
      if(!result.available) {
        state.turns=[];
        state.before=undefined;
        state.error='Anima Brain 暂不可用，请检查引擎状态。';
        return;
      }
      state.turns.push(...result.turns);
      state.before=result.before;
      state.loaded=true;
    } catch(error) {
      // Another client may have revoked the last row of the previous
      // page. Do not keep showing stale excerpts or retry a dead cursor.
      state.turns=[];
      state.before=undefined;
      state.error=error.message||'记忆摘录暂时无法读取。';
    }
    finally {state.loading=false;state.repaint?.();}
  }
  state.repaint=paint;
  filter.oninput=()=>{
    if(state.topic)state.filter='all';
    delete state.topic;
    state.query=filter.value;
    paint(true);
  };
  if(!state.loaded && !state.loading && !state.error)void readPage();
  else paint();
}
