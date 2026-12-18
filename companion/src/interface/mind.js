'use strict';

// The gallery only sees a summary. Text, supporting excerpts and history are
// fetched on demand and dropped when the sheet is closed.
const memoryLabels={fact:'事实',preference:'偏好',relationship:'关系',event:'共同经历',boundary:'边界',style:'相处习惯'};
const noteKind=n=>n.style?'style':n.kind;
const habitKinds={
  prefer:['表达偏好','喜欢怎样的表达','直接说你的看法，短句就好。'],
  avoid:['避免事项','希望避开什么','每次都用问题结尾。'],
  perception:['理解方式','怎样理解我的话','我说「服了」多半是在吐槽。'],
  response:['如何回应','怎样接话','先让我讲完，等我问了再给建议。'],
  intensity:['语气分寸','语气轻重到什么程度','可以互相打趣，轻轻损一句就收。'],
  example:['对话示例','伙伴回','准时放你出笼了？'],
};
const habitPairs={
  response:['场景','我在说工作上的烦心事时','写下遇到这种情况时，你希望伙伴怎么接话。'],
  example:['对方说','终于下班了！','伙伴只参考示例的语气，不会照搬台词。'],
};
const habitKind=n=>Object.hasOwn(habitKinds,n?.styleKind)?n.styleKind:'prefer';
const noteLabel=n=>n.style?habitKinds[habitKind(n)][0]:memoryLabels[n.kind];
const mindTitles={journal:'共同记忆',memory:'记忆条目',timeline:'记忆时间线',habits:'相处习惯',life:'作息与惦记',activity:'动态与关注',mood:'心情与亲密度'};
const visibleNotes=({mode,styleKind},notes)=>mode==='habits'?
  notes.filter(n=>n.style&&(!styleKind||habitKind(n)===styleKind)):notes;
const mindTime=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const mindButton=(label,action,callback,style='text-action')=>{
  const button=command(label,callback,style);
  button.dataset.op=action;
  return button;
};
function stack(className,...nodes) {
  const container=make('div',className);
  container.append(...nodes);
  return container;
}
let currentSheet;
function clearSheet() {
  currentSheet?.cancel?.();
  currentSheet=undefined;
  get('inspect-body').replaceChildren();
  drafts.delete(inspector);
}
inspector.addEventListener('close',()=>{
  if (!inspector.open) clearSheet();
});
async function openMind(mode,initialTab,styleKind) {
  const partner=profilePartner;
  currentSheet?.cancel?.();
  const view={partner,mode,tab:'active',search:'',busy:false};
  if(mode==='habits' && Object.hasOwn(habitKinds,styleKind)) view.styleKind=styleKind;
  currentSheet=view;
  const title=habitKinds[view.styleKind]?.[0]||mindTitles[mode];
  inspectDialog(mode,title,[make('p','subtle','正在读取…')]);
  try {
    const model=await portraits.host('mind',{id:partner.id,brief:mode!=='journal'});
    if (!inSheet(view)) return;
    if (initialTab) view.tab=initialTab;
    else if (visibleNotes(view,model.notes).some(n=>n.status==='pending')) view.tab='pending';
    fillSheet(view,model);
    if(view.updateDirty) refreshUpdates(view);
  } catch(error) {
    if(inSheet(view)) inspectDialog(mode,title,[make('p','delete-status',error.message),
      command('重新读取',()=>openMind(mode,initialTab,styleKind),'primary')]);
  }
}
function inSheet(view) {
  return view===currentSheet && inspector.open && profilePartner===view.partner && inspector.dataset.sheet===view.mode;
}
function settingSwitch(id,label,checked,save) {
  const input=make('input');
  input.type='checkbox';
  input.id=id;
  input.setAttribute('role','switch');
  input.setAttribute('aria-label',label);
  input.checked=checked;
  input.onchange=()=>{
    const enabled=input.checked;
    input.checked=checked;
    void save(enabled);
  };
  return input;
}
function mindSwitch(key,placement,mind,save) {
  const memory=key==='memory';
  return settingSwitch(placement+'-'+key,memory?'自动记录记忆':'情感模拟',
    memory?mind?.policy==='automatic':mind?.enabled!==false,
    enabled=>save(memory?{op:'policy',policy:enabled?'automatic':'paused'}:{op:'emotion',enabled}));
}
function mindError(error) {
  const body=get('inspect-body');
  body.querySelector('.mind-error')?.remove();
  const warning=make('p','mind-error delete-status',error.message || '保存失败，请重试。');
  warning.setAttribute('role','alert');
  body.prepend(warning);
  body.scrollTop=0;
}
function updateMind(p,model) {
  p.mind=model.summary;
  if (!isReviewPartner(p.id) && p.level!==p.mind.level) {
    p.level=p.mind.level;
    setCardArt(cardNodes.get(p),p);
    setCardLabel(cardNodes.get(p),p,true);
  }
  updateProfile(p);
}
function fillSheet(view,model,op) {
  updateMind(view.partner,model);
  view.model=model;
  if(view.mode==='memory'||view.mode==='habits') {
    const notes=visibleNotes(view,model.notes);
    if(!op && view.styleKind && !notes.length) return editMemory(view,undefined,true);
    if(op && view.tab==='pending'&&!notes.some(n=>n.status==='pending')) view.tab='active';
    renderMemories(view,notes);
  }
  else if(view.mode==='journal') renderJournal(view);
  else if(view.mode==='timeline') renderTimeline(view);
  else if(view.mode==='life') renderLife(view,op);
  else if(view.mode==='activity') renderActivity(view,op);
  else renderMood(view);
}
async function writeMind(view,change,action='change-mind') {
  if (!inSheet(view)||view.busy) return;
  view.busy=true;
  const body=get('inspect-body');
  const top=body.scrollTop;
  body.inert=true;
  try {
    const data=await portraits.host(action,{id:view.partner.id,version:view.model.summary.version,brief:view.mode!=='journal',...change});
    localEpoch++;
    if(!inSheet(view)) {invalidateRoster();return}
    if (change.op==='add') { view.search=''; view.tab='active'; }
    if(action==='journal' && change.op==='retry')view.pollRound=0;
    // A correction can hide the whole source exchange. Keep the way back
    // but discard old pages, search terms and in-flight results.
    if(view.journal && ['edit','remove','confirm'].includes(change.op))
      view.journal=timelineState(view.journal.resume);
    const restore=view.editJournal?.top??view.watchForm?.top??top;
    if(change.activityAction==='add'||change.activityAction==='edit') view.watchForm?.finish();
    if(change.activityAction==='notifications') view.notifyDraft=undefined;
    fillSheet(view,data,change.op);
    if(action==='journal'||['pin','group','remove','confirm','policy','mood','emotion','care','activity'].includes(change.op))
      body.scrollTop=restore;
  } catch(error) {
    invalidateRoster();
    if (!inSheet(view)) return;
    mindError(error);
  } finally {
    view.busy=false;
    body.inert=false;
    if(view.updateDirty) refreshUpdates(view);
  }
}
function renderMood(view) {
  const {summary:m,emotion:e,moods,history}=view.model;
  const on=m.enabled && identityFor(view.partner).enabled!==false;
  const toggle=mindButton(m.enabled?'暂停变化':'恢复变化','emotion',()=>writeMind(view,{op:'emotion',enabled:!m.enabled}));
  const header=stack('feeling-header',stack('feeling-name',make('small','',view.partner.name+' · 此刻'),make('strong','',on?e.label:'已暂停')),toggle);
  const reason=make('p','feeling-note',on?e.reason:'已保存的心情与好感度会保留。角色和心情都启用时，才会继续变化。');
  const head=stack('feeling',header,reason);
  head.dataset.mood=e.mood;
  const picker=make('details','extra-style');
  picker.append(make('summary','','调整此刻的心情'));
  const grid=make('div','mood-grid');
  for(const [mood,label] of Object.entries(moods)) {
    const button=mindButton(label,mood,()=>writeMind(view,{op:'mood',mood}),'choice');
    button.setAttribute('aria-pressed',String(mood===e.mood));
    grid.append(button);
  }
  picker.append(grid,make('p','subtle','手动调整只影响语气，心情会随时间平复。'));
  picker.hidden=!on;
  const level=stack('bond-progress',make('strong','','亲密度  Lv. '+view.partner.level),make('span','','好感度 '+e.score));
  const bars=make('div','axis-group');
  for(const [key,title] of Object.entries({trust:'信任',warmth:'亲近',familiarity:'熟悉',tension:'紧张'})){
    const progress=make('progress');
    progress.max=100;progress.value=e[key];progress.setAttribute('aria-label',title);
    bars.append(stack('axis',make('span','',title),progress,make('small','',String(e[key]))));
  }
  const help=make('p','subtle',(e.engineAxes?'四项相处状态来自 Anima Brain。':'')+'明确的互动才会改变好感度，聊天次数、离线时长都不计分。');
  const timeline=make('div','mind-timeline');
  for(const item of history.slice(0,8)){
    const change=item.delta?'  ·  好感 '+(item.delta>0?'+':'')+item.delta:'';
    timeline.append(stack('mood-change',make('time','',turnTime(item.at)),make('b','',item.label+change),make('p','',item.reason)));
  }
  inspectDialog('mood','心情与亲密度',[head,picker,level,bars,help,timeline]);
}
function renderMemories(view,notes=visibleNotes(view,view.model.notes)) {
  view.restoreHabitBack?.();
  view.restoreHabitBack=undefined;
  const {summary:m}=view.model;
  const habits=view.mode==='habits';
  const category=habitKinds[view.styleKind];
  const pending=notes.filter(n=>n.status==='pending').length;
  const active=notes.length-pending;
  const contents=[];
  if(!habits)contents.push(timelineLink(()=>switchMemoryView(view,'timeline'),'时间线与总结'));
  const enabled=identityFor(view.partner).enabled!==false;
  const subtitle=make('p','subtle',!enabled?'角色已暂停。已有记录保留。':m.policy==='paused'?'记忆已关闭。已有记录保留。':'已记住的条目会在合适的时候用于对话。');
  if(habits&&enabled&&m.policy!=='paused') subtitle.textContent=category?
    habitPairs[view.styleKind]?.[2]||category[1]+'？可以指定适用场景。':
    '按场景告诉伙伴怎样理解你、怎么接话。对话中提炼的习惯，确认后才会生效。最多启用 16 条。';
  const tabs=make('div','memory-tabs');
  for(const [key,label] of [['active','已记住 '+active],['pending','待确认 '+pending]]) {
    const button=mindButton(label,key,()=>{view.tab=key;view.search='';view.focusId=undefined;renderMemories(view)});
    button.setAttribute('aria-pressed',String(view.tab===key));
    tabs.append(button);
  }
  tabs.append(mindButton(category?'＋ 添加':habits?'＋ 添加习惯':'＋ 记一件事','new',()=>editMemory(view)));
  const search=make('input');
  search.type='search';search.placeholder=habits?'搜索习惯':'搜索记忆';search.value=view.search;
  search.setAttribute('aria-label',search.placeholder);
  const list=make('div','note-list');
  let limit=12;
  function paint(){
    const items=notes.filter(n=>n.status===view.tab &&
      (!view.search || [n.text,noteLabel(n),n.styleWhen,memoryLabels[noteKind(n)]].join(' ').toLowerCase().includes(view.search.toLowerCase())));
    list.replaceChildren();
    const example=category?'还没有记住这类习惯。':habits?'比如，心情不好时，先听我说完再提建议。':'可以先记一件小事，或在会话中说「请记住……」。';
    if (!items.length) list.append(make('p','empty-note',view.search?'没有找到匹配的内容。':view.tab==='pending'?'没有需要确认的内容。':example));
    const focused=items.findIndex(n=>n.id===view.focusId);
    if(focused>0)items.unshift(...items.splice(focused,1));
    for(const n of items.slice(0,limit)) {
      const card=noteCard(view,n);
      if(n.id===view.focusId)card.dataset.focused='';
      list.append(card);
    }
    if (limit<items.length) list.append(command('再看 12 条',()=>{limit+=12;paint()}));
  }
  search.oninput=()=>{view.search=search.value.trim();limit=12;paint()};
  paint();
  contents.push(subtitle,tabs);
  if ((view.tab==='pending'?pending:active)>3 || view.search) contents.push(search);
  contents.push(list);
  inspectDialog(view.mode,category?.[0]||mindTitles[view.mode],contents);
}
function habitPreview(key,when,text) {
  const pair=stack('habit-pair');
  const line=(label,value)=>stack('habit-line',make('small','',label),make('p','note-text',value));
  if(when) {
    const first=line(habitPairs[key][0],when);
    first.classList.add('habit-when');
    pair.append(first);
  }
  pair.append(line(habitKinds[key][1],text));
  return pair;
}
function noteCard(view,n) {
  const card=make('article','memory-item');
  card.dataset.kind=noteKind(n);
  const source=({direct:'专属账号私聊',group:'专属账号群聊',import:'原伙伴',conversation:'会话',manual:'手动'})[n.source];
  const meta=stack('note-meta',make('b','',(n.pinned?'已固定 · ':'')+noteLabel(n)),make('time','',source+' · '+turnTime(n.revised || n.at)));
  card.append(meta);
  if(n.style && habitPairs[habitKind(n)]) card.append(habitPreview(habitKind(n),n.styleWhen,n.text));
  else {
    if(n.style && n.styleWhen) card.append(make('p','habit-when','适用场景 · '+n.styleWhen));
    card.append(make('p','note-text',n.text));
  }
  const prior=n.replaces && view.model.notes.find(other=>other.id===n.replaces);
  if(prior) card.append(make('p','subtle','确认后将替换「'+prior.text+'」'));
  if(n.style && n.repetitions>1) card.append(make('small','subtle','在对话中提到过 '+n.repetitions+' 次'));
  if(n.quote){
    const basis=make('details','note-source');
    basis.append(make('summary','','查看依据'),make('blockquote','',n.quote),make('small','subtle',mindTime.format(n.at)));
    card.append(basis);
  }
  if(n.expiresAt) card.append(make('small','subtle','有效至 '+mindTime.format(n.expiresAt)));
  const actions=make('div','note-actions');
  const apply=(op,params={})=>writeMind(view,{op,noteId:n.id,...params});
  if(n.status==='pending') actions.append(mindButton(prior?'确认替换':'确认记住','confirm',()=>apply('confirm',{replace:Boolean(prior)})));
  else {
    const scope=make('details','note-scope');
    const restricted=n.groupEligible===false;
    const shared=!restricted && n.groupAllowed;
    const label=make('summary','',shared?'群聊可用':restricted&&n.groupAllowed?'仅私下使用 · 有旧授权':'仅私下使用');
    scope.append(label,make('p','subtle',restricted?'这条记忆涉及个人关系或私密内容，只能私下使用。':
      '仅在获准的群里核实是本人发言时参考，不带入私聊原话。修改内容或期限会撤销授权。'));
    if(!restricted || n.groupAllowed) scope.append(mindButton(restricted?'撤销旧授权':shared?'改为仅私下使用':'允许在群聊使用',
      'group',()=>apply('group',{enabled:!n.groupAllowed})));
    if(shared)scope.dataset.shared='';
    card.append(scope);
    actions.append(mindButton(n.pinned?'取消固定':'固定','pin',()=>apply('pin')));
    if(view.model.life && !n.style) {
      const care=view.model.life.items.find(item=>item.id===n.id);
      if(care) card.append(make('small','care-when',careWhen(care)));
      actions.append(mindButton(care?'调整惦记':'记在心上','care',()=>pickCare(view,n,card,actions,care)));
    }
  }
  actions.append(mindButton('编辑','edit',()=>editMemory(view,n)),
    mindButton(n.status==='pending'?'忽略':'忘记','remove',()=>{
      const cancel=command('取消',()=>card.replaceWith(noteCard(view,n)),'text-action');
      const okay=mindButton('确认移除','delete',()=>apply('remove'),'text-action remove');
      actions.replaceChildren(make('small','subtle','会话原文会保留'),cancel,okay);
      cancel.focus();
    },'text-action remove'));
  card.append(actions);
  return card;
}
function editMemory(view,n,firstHabit=false) {
  const habits=view.mode==='habits';
  const kind=make('select');
  kind.setAttribute('aria-label','记忆类型');
  for(const [key,name] of Object.entries(memoryLabels)) kind.add(new Option(name,key));
  kind.value=habits?'style':n?noteKind(n):'preference';
  kind.hidden=habits;
  const text=make('textarea');
  text.id='memory-text';
  text.value=n?.text || '';
  const counter=make('small','subtle habit-limit');
  const choices=make('div','habit-kinds');
  choices.setAttribute('role','group');
  choices.setAttribute('aria-label','习惯类型');
  const when=make('textarea');
  when.id='habit-when';
  when.maxLength=120;
  when.value=n?.styleWhen||'';
  const scene=make('label');
  const sceneLabel=make('span');
  const optional=make('span','optional');
  scene.append(sceneLabel,optional,when);
  const label=make('label');
  label.htmlFor=text.id;
  const options=stack('habit-options',scene,label);
  const guidance=make('p','subtle habit-guide');
  let selected=view.styleKind||habitKind(n);
  if(!view.styleKind) {
    options.prepend(choices);
    for(const [key,[name]] of Object.entries(habitKinds)) {
      const choice=command(name,()=>{selected=key;updateFields()},'choice');
      choice.dataset.styleKind=key;
      choices.append(choice);
    }
  }
  function updateFields() {
    const style=kind.value==='style';
    options.hidden=!style;
    const pair=habitPairs[selected];
    guidance.hidden=!style||!pair;
    text.setAttribute('aria-label',style?habitKinds[selected][1]:'记忆内容');
    if(style) {
      for(const choice of choices.children)
        choice.setAttribute('aria-pressed',String(choice.dataset.styleKind===selected));
      sceneLabel.textContent=pair?.[0]||'适用场景';
      optional.textContent=selected==='example'?'选填，也可写场景':'选填';
      when.rows=pair?2:1;
      when.placeholder='比如，'+(pair?.[1]||'和你说起烦心事时');
      label.textContent=habitKinds[selected][1];
      guidance.textContent=pair?.[2]||'';
    }
    text.rows=style?3:5;
    text.maxLength=style?120:400;
    text.placeholder=style?'比如，'+habitKinds[selected][2]:'写下想让伙伴记住的事';
    checkLength();
  }
  function checkLength() {
    const style=kind.value==='style';
    counter.hidden=!style;
    counter.textContent=text.value.length+' / '+text.maxLength+' 字';
    // Switching an existing long note to a habit must never truncate it.
    text.setCustomValidity(text.value.length>text.maxLength?'请把相处习惯精简到 120 字以内。':'');
  }
  text.oninput=checkLength;
  kind.onchange=updateFields;
  updateFields();
  const lifetime=make('select');
  lifetime.setAttribute('aria-label','记忆期限');
  if (n?.expiresAt) lifetime.add(new Option('保留原期限 · '+mindTime.format(n.expiresAt),''));
  for(const [key,title] of [['forever','长期记住'],['day','保留 24 小时'],['week','保留 7 天']])
    lifetime.add(new Option(title,key));
  const save=mindButton('保存','save',()=>text.reportValidity()&&writeMind(view,{op:n?'edit':'add',noteId:n?.id,
    kind:kind.value,text:text.value,lifetime:lifetime.value||undefined,
    ...(kind.value==='style' && {styleKind:selected,styleWhen:when.value.trim()})}),'primary');
  const back=get('inspect-back');
  const leave=firstHabit?back.backAction:()=>renderMemories(view);
  if(view.styleKind&&!firstHabit)
    view.restoreHabitBack=sheetBack('返回'+habitKinds[view.styleKind][0],leave);
  const cancel=mindButton('返回','cancel',()=>requestDismiss(inspector,leave),'outline');
  const tracked=n && view.model.life?.items.some(item=>item.id===n.id);
  const hint=n?.status==='pending'?'修改后仍需确认才会用于对话。':tracked?'更改内容、类型或期限后，需要重新选择惦记时间。':'不要记录密码、验证码和私钥。';
  const title=view.styleKind?habitKinds[selected][0]+(n?' · 编辑':' · 添加'):
    habits?(n?'编辑习惯':'添加习惯'):(n?'编辑记忆':'记一件事');
  const form=stack('memory-form',kind,guidance,options,text,counter,lifetime,make('p','subtle',hint),stack('note-actions',cancel,save));
  if(firstHabit) {
    const paused=identityFor(view.partner).enabled===false?'角色':view.model.summary.policy==='paused'?'记忆':'';
    if(paused) form.prepend(make('p','subtle',paused+'已暂停，恢复后才会用于对话。'));
  }
  inspectDialog(view.mode,title,[form]);
  rememberDraft(inspector,form);
  if(view.styleKind) {
    if(matchMedia('(pointer:fine)').matches) (habitPairs[selected]?when:text).focus({preventScroll:true});
  } else if(kind.value==='style') choices.querySelector('[aria-pressed=true]').focus({preventScroll:true});
  else text.focus();
}
get('home-memory').onclick=()=>openMind('journal');
get('home-life').onclick=()=>openMind('life');
get('home-activity').onclick=()=>openMind('activity');
get('home-mood').onclick=get('affection').onclick=()=>openMind('mood');

function careWhen(item) {
  const state=item.letter?.state;
  if(state==='queued')return item.due?'等待留言 · 休息时顺延':'将在 '+turnTime(item.at)+' 留言';
  if(state==='writing')return '正在写给你…';
  if(state==='failed')return '这次没能留下话';
  if(state==='later')return turnTime(item.at)+' 再提醒';
  if(state)return (state==='read'?'已读':'新留言')+' · '+turnTime(item.letter.sent);
  return item.due?'下次聊天时可以提起':'从 '+turnTime(item.at)+' 起惦记';
}
function careChoice(days,fn) {
  const label=days===-1?'放下':days===0?'下次聊天':days+' 天后';
  const button=command(label,fn,days===-1?'text-action remove':'outline');
  button.dataset.days=days;
  return button;
}
async function saveCare(view,n,days,letter) {
  await writeMind(view,{op:'care',noteId:n.id,days,letter});
  if(view.mode!=='life'||!inSheet(view)||inspector.querySelector('.mind-error'))return;
  const button=inspector.querySelector('[data-note-id="'+CSS.escape(n.id)+'"] [data-op=adjust-care]')||inspector.querySelector('[data-op=choose-memory]');
  button?.focus({preventScroll:true});
  button?.scrollIntoView({block:'nearest'});
}
function careSchedule(view,n,care,cancel) {
  const options=stack('care-options');
  const hint=make('p','subtle',care?.letter?'重新选时间会替换这次留言。':'不勾选时，只在聊天里自然提起。');
  const allowed=identityFor(view.partner).enabled!==false && view.model.summary.policy!=='paused';
  const notify=directorySwitch('到时给我留言',allowed?
    '用默认模型和这条记忆生成一次，可能计费。仅在同伴显示，休息时顺延。':'请先恢复角色和记忆。',false);
  notify.input.disabled=!allowed;
  notify.input.onchange=()=>{options.firstElementChild.textContent=notify.input.checked?'现在':'下次聊天'};
  const expired=days=>n.expiresAt!==undefined && Date.now()+days*86400000>=n.expiresAt;
  if(n.expiresAt) hint.append(' 有效至 '+mindTime.format(n.expiresAt)+'，超出期限的选项不可用。');
  for(const days of [0,1,3,7]) {
    const button=careChoice(days,()=>{
      if(!expired(days))return saveCare(view,n,days,notify.input.checked?'send':undefined);
      button.disabled=true;
      hint.textContent=expired(0)?'这条记忆已过期，请重新选择。':'超过了记忆的有效期限，请选择更早的时间。';
    });
    button.disabled=expired(days);
    options.append(button);
  }
  if(expired(0))hint.textContent='这条记忆已过期，请重新选择。';
  const footer=stack('note-actions',command('取消',cancel,'text-action'));
  if(care && !expired(0)) footer.prepend(careChoice(-1,()=>saveCare(view,n,-1)));
  return stack('care-schedule',notify.label,hint,options,footer);
}
function pickCare(view,n,card,actions,care) {
  const schedule=careSchedule(view,n,care,()=>{
    schedule.replaceWith(actions);
    card.querySelector('[data-op=care],[data-op=adjust-care]').focus();
    if(view.updateDirty) refreshUpdates(view);
  });
  actions.replaceWith(schedule);
  schedule.querySelector('button:not(:disabled)').focus();
}

// The routine form stays mounted, including the original draft snapshot.
// Selecting, searching and cancelling are local to this one life sheet.
function chooseCareMemory(view,care,add) {
  const used=new Set(view.model.life.items.map(item=>item.id));
  const candidates=view.model.notes.filter(n=>n.status==='active'&&!n.style&&!used.has(n.id));
  const close=mindButton('收起','close-picker',()=>{
    picker.replaceWith(care);
    add.focus();
    if(view.updateDirty) refreshUpdates(view);
  });
  const search=make('input');
  search.type='search';
  search.placeholder='搜索已确认的记忆';
  search.setAttribute('aria-label',search.placeholder);
  const results=stack('care-results');
  const picker=stack('care-picker',stack('life-heading',make('h3','','选择记忆'),close),search,results);
  let limit=8;
  function choose(n,trigger) {
    const schedule=careSchedule(view,n,false,()=>{
      selected.replaceWith(picker);
      trigger.focus();
    });
    const selected=stack('care-picker',make('p','note-text',n.text),schedule);
    picker.replaceWith(selected);
    schedule.querySelector('button:not(:disabled)').focus();
  }
  function paint() {
    const query=search.value.trim().toLowerCase();
    const now=Date.now();
    const matches=candidates.filter(n=>(n.expiresAt===undefined||n.expiresAt>now) &&
      (!query||(n.text+memoryLabels[n.kind]).toLowerCase().includes(query)));
    results.replaceChildren();
    search.hidden=!query&&!matches.length;
    if(!matches.length)results.append(make('p','empty-note',query?'没有匹配的记忆，换个词试试。':
      '暂无可选记忆。可先在「共同记忆」里记一件事。已惦记的事可直接调整时间。'));
    for(const n of matches.slice(0,limit)){
      const row=mindButton('','pick-care',()=>choose(n,row),'care-candidate');
      row.append(make('small','',memoryLabels[n.kind]),make('span','',n.text),make('i','key-arrow'));
      results.append(row);
    }
    if(matches.length>limit)results.append(mindButton('再看 8 条','more-care',()=>{limit+=8;paint()}));
  }
  search.oninput=()=>{limit=8;paint()};
  paint();
  care.replaceWith(picker);
  close.focus({preventScroll:true});
  picker.scrollIntoView({block:'start'});
}

// Follow server invalidations, including activity changes with their own
// revision. Keep the form intact while the user is choosing a topic.
function refreshUpdates(view) {
  view.updateDirty=false;
  const activity=view.mode==='activity';
  if(!inSheet(view)||(!activity && view.mode!=='life'))return;
  // An immediate letter may finish before the HTTP reply that first adds
  // its queued entry. Defer the invalidation even if the old list is empty.
  if(!view.model||view.busy||view.updateReading){view.updateDirty=true;return}
  if(!activity && !view.model.life.items.some(item=>['queued','writing','later'].includes(item.letter?.state)))return;
  const idle=()=>inSheet(view)&&!view.busy&&(activity||!inspector.querySelector('.care-picker,.care-schedule,.mind-error'));
  if(!idle()){view.updateDirty=true;return}
  const before=view.model;
  view.updateReading=true;
  portraits.host('mind',{id:view.partner.id,brief:true}).then(data=>{
    if(before!==view.model)return;
    if(data.summary.version<=before.summary.version && (!activity ||
       (data.activity?.version===before.activity?.version && data.activity?.paused===before.activity?.paused &&
         data.activity?.rolePaused===before.activity?.rolePaused && data.activity?.linked===before.activity?.linked &&
         data.activity?.blocked===before.activity?.blocked && JSON.stringify(data.activity?.qq)===JSON.stringify(before.activity?.qq) &&
         JSON.stringify(data.activity?.notifications)===JSON.stringify(before.activity?.notifications))))return;
    if(!idle()){view.updateDirty=true;return}
    const body=get('inspect-body'),top=body.scrollTop;
    fillSheet(view,data,activity?'activity':'care');
    body.scrollTop=top;
  }).catch(()=>{}).finally(()=>{
    view.updateReading=false;
    if(view.updateDirty) refreshUpdates(view);
  });
}
window.addEventListener('message',event=>{
  const view=currentSheet;
  if(event.source!==window.parent || event.data?.type!=='dsh-companions:invalidate')return;
  if(view?.mode==='life') refreshUpdates(view);
  if(view?.mode==='activity') {
    // One claim and its result can arrive almost together.
    if(view.invalidateTimer)return;
    view.invalidateTimer=setTimeout(()=>{
      view.invalidateTimer=undefined;
      refreshUpdates(view);
    },180);
    view.cancel=()=>clearTimeout(view.invalidateTimer);
  }
});
function letterCard(view,item,active) {
  const {state,text}=item.letter;
  const actions=stack('note-actions');
  const card=stack('care-letter',make('small','',careWhen(item)));
  card.dataset.letter=state;
  const action=(title,op)=>mindButton(title,'letter-'+op,()=>saveCare(view,item,undefined,op));
  if(state==='unread'||state==='read') {
    card.append(make('p','',text));
    if(state==='unread') actions.append(action('标为已读','read'),action('一小时后','later'));
    if(active) actions.append(mindButton('打开会话','letter-talk',()=>requestDismiss(inspector,()=>{
      inspector.close();openNativeConversation();
    })));
  } else {
    if(state==='failed') {
      card.append(make('p','subtle','请核对默认模型与记忆内容。不会自动再试，手动重试可能计费。'));
      if(active)actions.append(action('重试','retry'));
    }
    actions.append(action('取消留言','cancel'));
  }
  card.append(actions);
  return card;
}
function routineForm(view) {
  const {life}=view.model;
  const form=stack('routine-form');
  const toggle=make('label','enable-role','按作息休息');
  const enabled=make('input');
  enabled.type='checkbox';
  enabled.setAttribute('role','switch');
  enabled.id='routine-enabled';
  enabled.checked=life.enabled;
  toggle.append(enabled);
  const times=stack('routine-times');
  function timeField(key,title) {
    const label=make('label','',title);
    const input=make('input');
    input.id='routine-'+key;
    input.type='time';
    input.required=true;
    input.value=life[key];
    label.append(input);
    times.append(label);
    return input;
  }
  const sleep=timeField('sleep','休息时间');
  const wake=timeField('wake','起床时间');
  const device=Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone=make('select');
  zone.id='routine-zone';
  zone.setAttribute('aria-label','作息时区');
  const zones=new Set([life.zone,device,'Asia/Shanghai','UTC',...(Intl.supportedValuesOf?.('timeZone')||[])]);
  for(const value of zones) if(value) zone.add(new Option(value+(value===device?' · 本机':''),value));
  const save=mindButton('保存作息','routine',()=>{
    if(!sleep.reportValidity() || !wake.reportValidity()) return;
    writeMind(view,{op:'routine',enabled:enabled.checked,sleep:sleep.value,wake:wake.value,zone:zone.value});
  },'primary');
  form.append(toggle,times,stack('routine-actions',zone,save));
  return form;
}
function renderLife(view,op) {
  const {life,summary}=view.model;
  const {enabled,resting,awakeUntil,items,interests}=life;
  const state=!enabled?'作息未开启':resting?'休息中':awakeUntil?'已叫醒':'清醒中';
  const heading=stack('life-heading',mark('moon'),make('strong','',state));
  if(enabled) heading.append(make('span','',awakeUntil?'本次休息已结束':resting?life.wake+' 起床':life.sleep+' 休息'));
  if(resting) heading.append(mindButton('叫醒','wake',()=>writeMind(view,{op:'wake'})));
  const status=make('p','subtle',!enabled?'设置休息时间，保存后按所选时区生效。':'休息时仍会回应你。叫醒只对本次休息生效。');
  const top=stack('life-status',heading,status);
  top.toggleAttribute('data-resting',resting);
  if(op==='routine') {
    status.setAttribute('role','status');
    status.prepend('作息已保存。');
  }
  // Waking up or putting a concern aside must preserve any unfinished schedule.
  const draft=op==='care'||op==='wake'?drafts.get(inspector):undefined;
  const form=draft?.root || routineForm(view);
  const add=mindButton('从记忆中选择','choose-memory',()=>chooseCareMemory(view,care,add));
  add.disabled=items.length>=6;
  const care=stack('care-list',stack('life-heading',make('h3','','放在心上'),add));
  const active=identityFor(view.partner).enabled!==false && summary.policy!=='paused';
  const hint=active?'默认在聊天时提起，也可以单独选「到时给我留言」。':'角色或记忆已暂停。恢复后再处理等待中的留言。';
  care.append(make('p','subtle',(add.disabled?'已惦记 6 件事，先放下一件再添加。':items.length?'':'从已确认的记忆里选择，最多 6 件。')+hint));
  const priority=item=>['unread','failed'].includes(item.letter?.state);
  for(const item of [...items].sort((a,b)=>Number(priority(b))-Number(priority(a)))) {
    const note=view.model.notes.find(n=>n.id===item.id);
    const adjust=mindButton('调整时间','adjust-care',()=>pickCare(view,note,card,actions,item));
    const release=careChoice(-1,()=>saveCare(view,note,-1));
    const actions=stack('life-heading',make('small','care-when',item.letter?turnTime(item.at):careWhen(item)),adjust,release);
    const card=stack('care-item',make('p','note-text',item.text),actions);
    card.dataset.noteId=item.id;
    if(item.letter) card.prepend(letterCard(view,item,active));
    card.toggleAttribute('data-due',item.due);
    care.append(card);
  }
  if(view.tab!=='routine' && items.some(priority))view.tab='letters';
  const contents=view.tab==='letters'?[care,top,form]:[top,form,care];
  if(interests.length) {
    const list=make('ul','life-interests');
    for(const text of interests) list.append(make('li','',text));
    contents.push(stack('interest-list',make('h3','','近 30 天记下的偏好'),list));
  }
  inspectDialog('life',mindTitles.life,contents);
  if(draft) drafts.set(inspector,draft);
  else rememberDraft(inspector,form);
}

// A confirmed installation can outlive this sheet. On reopening, wait for it
// to settle before reading the active version. Discard unfinished reads.
let engineInstall;
function requestEngine(view,op,commit) {
  const {port1,port2}=new MessageChannel();
  let timer;
  return new Promise((resolve,reject)=>{
    const cancel=()=>{
      port1.postMessage('abort');
      reject(Error('引擎请求中断，请重新读取状态。'));
    };
    timer=setTimeout(cancel,op==='install'?330000:45000);
    if(op!=='install') view.cancel=cancel;
    port1.onmessage=event=>resolve(event.data);
    window.parent.postMessage({type:'dsh-companions:engine',op,commit},'*',[port2]);
  }).finally(()=>{
    clearTimeout(timer);
    port1.close();
    view.cancel=undefined;
  });
}
function engineSource(comparison='') {
  const address=make('span','engine-address','https://github.com/spearsheep/anima-brain'+comparison);
  const copy=mindButton('复制地址','copy',()=>{
    // The opaque sandbox cannot assume Clipboard API access. Keep a manual
    // selection when the browser refuses a copy, even on an insecure origin.
    const selection=window.getSelection();
    selection.selectAllChildren(address);
    try {
      if(document.execCommand('copy')) {
        selection.removeAllRanges();
        copy.textContent='已复制';
        return;
      }
    } catch {}
    copy.textContent='已选中，请手动复制';
  });
  return stack('engine-source',stack('engine-row',make('b','',comparison?'对比两版全部变更':'官方仓库 · main'),copy),address);
}
function openEngine() {
  const view={partner:profilePartner,mode:'engine',busy:false};
  currentSheet=view;
  const status=stack('engine-status');
  const about=make('p','engine-about');
  const policies=stack('engine-policies',
    make('b','','开启'),make('span','','在本机记录主会话和专属账号交流，并生成每日摘要。'),
    make('b','','关闭'),make('span','','停止记录和回忆，保留已有内容。'));
  policies.hidden=true;
  const message=make('p','subtle');
  message.setAttribute('role','status');
  const check=mindButton('检查更新','check',()=>run('check'),'outline');
  const retry=mindButton('重新检测','status',()=>run('status'),'outline');
  const update=stack('engine-update');
  const actions=stack('engine-row engine-actions',message,check,retry);
  inspectDialog('engine','Anima Brain',[status,about,policies,engineSource(),actions,update]);
  void run('status');

  function showBasic(environment,error) {
    status.dataset.available='false';
    status.replaceChildren(make('strong','','基础模式'));
    if (environment?.platform) status.append(make('span','engine-environment',environment.platform));
    status.append(make('p','',error || '本机暂时无法使用 Anima Brain。'));
    about.textContent='DSH 继续使用当前模型回复。同伴按原有设置提供基础记忆和心情功能，Anima Brain 暂不处理新对话。';
    policies.hidden=check.hidden=true;
    update.replaceChildren();
    message.textContent='插件自动检测环境，无需手动配置。';
    retry.hidden=false;
  }
  function showStatus(active,environment) {
    status.dataset.available='true';
    const version=make('span','engine-version',active.version+' · '+active.commit.slice(0,7));
    version.title=active.commit;
    status.replaceChildren(make('strong','','本机可用'),version,make('p','',active.summary));
    if (environment?.source==='bundled' || environment?.source==='existing') {
      const origin=make('span','engine-environment',environment.source==='bundled'?'随插件安装':'已有本地环境');
      origin.title=[environment.platform,environment.version].filter(Boolean).join(' · ');
      status.append(origin);
    }
    about.textContent='DSH 使用当前模型回复。Anima Brain 在服务器本地管理记忆和情绪。可以在「共同记忆」中开启或关闭自动记录。';
    policies.hidden=false;
  }
  function offer(active,latest) {
    const title=make('b','','发现更新 · '+latest.commit.slice(0,7));
    title.title=latest.commit;
    const install=mindButton('安装更新','install',()=>run('install',latest.commit),'primary');
    update.replaceChildren(title,make('p','',latest.summary),
      engineSource('/compare/'+active.commit+'...'+latest.commit),
      make('p','subtle','更新影响所有伙伴。确认后从官方仓库下载并运行 Python 源码。通过自检后备份本地引擎数据，再切换版本。'),install);
  }
  async function run(op,commit) {
    if (view.busy || !inSheet(view)) return;
    view.busy=true;
    const installing=op==='install';
    if (!installing) update.replaceChildren();
    check.disabled=retry.disabled=update.inert=true;
    check.hidden=op==='status';
    retry.hidden=true;
    message.className='subtle';
    message.textContent=installing || engineInstall?'正在安装更新…':op==='check'?'正在检查 main…':'正在读取本机状态…';
    try {
      if (engineInstall) await engineInstall.catch(()=>{});
      if (!inSheet(view)) return;
      const request=requestEngine(view,op,commit);
      if (installing) engineInstall=request;
      const data=await request;
      if (!inSheet(view)) return;
      if (data.cancelled) {
        message.textContent='已取消安装';
        return;
      }
      const {active,available,latest,error,environment}=data;
      if (available===false || environment?.source==='missing') return showBasic(environment,error);
      if (!available || !active) throw Error(error || '无法读取当前版本。');
      showStatus(active,environment);
      // An available runtime can also report a warning from its last turn.
      if (error) status.append(make('p','delete-status',error));
      check.hidden=false;
      if (op==='check') {
        if (!/^[0-9a-f]{40}$/.test(latest?.commit)) throw Error('未能取得有效的 main 提交。');
        if (latest.commit===active.commit) message.textContent='已是最新版本';
        else {
          message.textContent='main 有新提交';
          offer(active,latest);
          update.scrollIntoView({block:'nearest'});
        }
      } else if (installing) {
        update.replaceChildren();
        message.textContent='已更新至 '+active.version;
        get('inspect-body').scrollTop=0;
      } else message.textContent='仅手动检查更新';
    } catch (error) {
      if (!inSheet(view)) return;
      update.replaceChildren();
      message.className='delete-status';
      message.textContent=error.message;
      retry.hidden=op==='check' && status.dataset.available==='true';
      check.hidden=!retry.hidden;
      if (installing) {
        delete status.dataset.available;
        status.replaceChildren(make('strong','','请重新读取本机版本'));
      }
      actions.scrollIntoView({block:'nearest'});
    } finally {
      if (installing) engineInstall=undefined;
      view.busy=check.disabled=retry.disabled=update.inert=false;
    }
  }
}

// The bridge owns "action". Forward the activity operation separately so
// a watch can never be mistaken for a gallery, channel or memory action.
function writeActivity(view,activityAction,fields={}) {
  return writeMind(view,{op:'activity',activityAction,activityVersion:view.model.activity.version,...fields});
}
const watchKinds={topic:'聊天关键词',file:'本地文件',github:'GitHub 正式版',issues:'GitHub Issue / PR',qzone:'QQ 空间',notice:'群公告',npm:'npm 下载量'};
const explorationNames={trends:'看热度',news:'读新闻',research:'查资料',projects:'发现项目',biliSearch:'搜视频'};
const activityModes={...explorationNames,letter:'给我留言',creation:'自由创作',qzone:'浏览动态',post:'发表说说',like:'点赞',comment:'评论'};
const activityNames={...explorationNames,stickers:'整理表情',biliSearch:'B 站搜索',letter:'留言',creation:'创作',update:'关注进展',qzone:'浏览空间',post:'已发表说说',like:'已点赞',comment:'已评论',bilibili:'B 站活动'};
const activityIdeas={...explorationNames,stickers:'整理收藏表情',biliSearch:'去 B 站搜视频',letter:'给你留言',creation:'写点东西',qzone:'看看空间动态',social:'去空间互动',bilibili:'逛逛 B 站',quiet:'休息一下'};
const spaceWrites=['post','like','comment'];
const qqVisibilityTitles={1:'所有人可见',4:'好友可见',64:'仅自己可见'};
const activityTabs={settings:['主动活动','activity-settings-tab'],watches:['持续关注','activity-watches'],notifications:['主动通知','activity-notifications'],history:['活动记录','activity-history']};
const watchChanges={add:'开始关注',edit:'更新设置',pause:'暂停',resume:'继续关注',pin:'置顶',unpin:'取消置顶',resolve:'结案',restore:'重新关注'};
const notifyChannels={qq:'QQ 私聊',wechat:'微信私聊'};
const notifyStates={sent:'已发送',missed:'未发送',unknown:'发送结果未知',pending:'待发送'};
const notifyMatch=(targets,option)=>targets.some(t=>t.channel===option.channel&&t.binding===option.binding);

function activityReceipts(item) {
  const receipts=[];
  if(item.delivery)receipts.push(item.delivery==='sent'?'已同步到主会话':'未送达主会话');
  for(const {channel,status} of item.notices||[]){
    const target=channel==='recent'?'最近私聊':notifyChannels[channel];
    const state=notifyStates[status];
    if(target&&state)receipts.push(target+' '+state);
  }
  return receipts.join(' · ');
}

// A configured destination says nothing about the last send. Render only
// receipts attached to the letter, even if another channel is selected now.
function activityStatus(a) {
  const box=stack('activity-status');
  box.setAttribute('role','status');
  const line=(text,warning=false)=>box.append(make('p',warning?'channel-warning':'subtle',text));
  const running=a.enabled&&!a.paused;
  const status={queued:'已排队',running:'正在进行',deferred:'已顺延到下次闲时',quiet:'上次选择了安静',
    failed:'未能完成，请检查来源或默认模型',unknown:'上次操作结果未知，不会自动重发'};
  if(!running)line(a.enabled?'闲时活动已暂停':'闲时活动已关闭');
  else if(status[a.status]) {
    const at=a.lastAt&&a.status!=='queued'?turnTime(a.lastAt)+' · ':'';
    line(at+status[a.status],a.status==='unknown'||a.status==='failed');
  }
  const latest=a.items.find(item=>item.kind!=='update');
  if(latest) {
    const names=a.items.filter(item=>item.kind!=='update'&&item.at===latest.at).map(item=>activityNames[item.kind]);
    line('最近活动 '+turnTime(latest.at)+' · '+names.join('、'));
  }
  const letter=a.items.find(item=>item.kind==='letter');
  if(letter)line((letter.at===latest.at?'留言状态':'最近留言 '+turnTime(letter.at))+' · '+(activityReceipts(letter)||'仅保存在活动记录'));
  else if(a.modes.includes('letter'))line('近期暂无留言');
  if(running&&a.nextAt&&a.status!=='running'&&a.status!=='queued') {
    const idea=activityIdeas[a.nextKind];
    line('下次最早 '+turnTime(a.nextAt)+(idea?' · 可能会'+idea:''));
  }
  return box;
}

function watchNotificationHint(a) {
  const routes=a.linked?['主会话']:[];
  const n=a.notifications;
  if(n?.mode==='recent'){
    const recent=n.options.find(o=>o.recent);
    routes.push('最近私聊'+(recent?.ready&&notifyMatch(n.targets,recent)?'':'（暂不可用）'));
  }
  if(n?.mode==='selected')for(const target of n.targets){
    const option=n.options.find(o=>o.channel===target.channel&&o.binding===target.binding);
    if(Object.hasOwn(notifyChannels,target.channel))routes.push(notifyChannels[target.channel]+(option?.ready?'':'（暂不可用）'));
  }
  return routes.length?'发送到'+routes.join('、')+'。私聊可在「主动通知」调整。':
    '当前没有可用去向。请先打开主会话，或在「主动通知」选择私聊。';
}

function notificationSettings(view,a) {
  const n=a.notifications;
  if(!n)return {root:make('p','subtle','升级同伴后可设置私聊通知。主会话仍可在「主动活动」设置。')};
  const options=Object.entries(notifyChannels).map(([channel,name])=>({
    channel,name,...n.options.find(option=>option.channel===channel)
  }));
  const bound=options.filter(o=>o.binding).map(({channel,binding})=>({channel,binding}));
  const keys=targets=>targets.map(t=>[t.channel,t.binding]).sort();
  const snapshot=s=>JSON.stringify([s.mode,keys(s.targets),s.toSession]);
  const saved={mode:n.mode,targets:n.targets,toSession:a.toSession};
  const scope=JSON.stringify(keys(bound)),initial=snapshot(saved);
  // Channel health can change without changing the saved recipients. Preserve
  // edits on such refreshes, but never apply them to a replacement account.
  const draft=view.notifyDraft=(hasDraft(inspector)&&view.notifyDraft)||{...saved,scope,initial};
  const read=()=>snapshot(draft);
  const stale=draft.initial!==initial||draft.scope!==scope;
  const letter=a.modes.includes('letter');
  const local=directorySwitch('留言同步到主会话',!letter?'先在「主动活动」勾选「给我留言」。':
    a.linked?'关注变化由每项关注的通知开关控制。':'先打开一次 DSH 主会话，建立关联。',draft.toSession);
  local.input.id='notify-to-session';
  local.input.disabled=!draft.toSession&&(!letter||!a.linked);
  local.input.onchange=()=>{draft.toSession=local.input.checked;update()};
  const channels=mindButton('渠道设置','notify-channels',()=>requestDismiss(inspector,()=>{
    view.cancel?.();
    sheetBack('返回主动通知',()=>openMind('activity','notifications'));
    openChannels(options.find(o=>!o.binding)?.channel||'qq','私聊');
  }));
  const modes=stack('notify-modes');
  for(const [mode,label] of Object.entries({session:'不发私聊',recent:'最近联系',selected:'指定私聊'})){
    modes.append(mindButton(label,'notify-'+mode,()=>{
      if(draft.mode===mode)return;
      draft.mode=mode;
      draft.targets=mode==='session'?[]:mode==='recent'?bound:n.mode==='selected'?n.targets.filter(t=>notifyMatch(bound,t)):[];
      update();
    },'choice'));
  }
  const hint=make('p','subtle');
  const accounts=stack('notify-accounts');
  for(const option of options){
    const {channel,name,binding,label,ready,reason,lastInboundAt,recent}=option;
    const status=ready?lastInboundAt?(recent?'':'上次联系 ')+turnTime(lastInboundAt):'可用':reason||(binding?'暂不可用':'尚未绑定本人账号');
    const field=directorySwitch(name,[label!==name&&label,recent&&'最近联系',status].filter(Boolean).join(' · '),false);
    field.input.id='notify-'+channel;
    field.input.onchange=()=>{
      draft.targets=bound.filter(t=>t.channel===channel?field.input.checked:notifyMatch(draft.targets,t));
      update();
    };
    option.input=field.input;
    field.label.toggleAttribute('data-unavailable',!ready);
    accounts.append(field.label);
  }
  const warning=make('p','channel-warning');
  warning.setAttribute('role','status');
  const reload=mindButton('重新载入','notify-reload',()=>requestDismiss(inspector,()=>renderActivity(view)),'outline');
  const submit=mindButton('保存通知设置','notify-save',()=>{
    if(!inSheet(view)||view.model.activity!==a||stale||submit.disabled)return;
    const {mode,targets,toSession}=draft;
    void writeActivity(view,'notifications',{mode,targets:mode==='recent'?bound:targets,toSession});
  },'primary');
  function update(){
    const {mode,targets}=draft;
    for(const button of modes.children)button.setAttribute('aria-pressed',String(button.dataset.op==='notify-'+mode));
    hint.textContent={
      session:'不向 QQ 或微信发送。未同步的留言保留在活动记录里。',
      recent:'在已绑定的账号中，只发到你最近联系同伴的私聊。',
      selected:'可多选。不可用的账号会跳过，不补发历史通知。',
    }[mode];
    for(const option of options){
      option.input.hidden=mode!=='selected';
      option.input.disabled=option.input.hidden||!option.binding;
      option.input.checked=notifyMatch(targets,option);
    }
    const confirmScope=mode==='recent'&&JSON.stringify(keys(targets))!==scope;
    const missing=mode==='selected'&&targets.some(t=>!notifyMatch(bound,t));
    const empty=mode!=='session'&&!bound.length;
    warning.textContent=stale?'账号或通知设置已在别处更改，请重新载入后核对。':
      empty?'请先在「渠道设置」绑定本人私聊账号。':
      missing?'原账号已变更，请重新选择私聊。':
      confirmScope?'绑定账号已变更，请核对后重新确认。':
      mode==='recent'&&!options.some(o=>o.recent)?'还不能确定最近私聊，请先用本人账号联系同伴。':'';
    warning.hidden=!warning.textContent;
    reload.hidden=!stale;
    submit.disabled=stale||empty||missing||(mode==='selected'&&!targets.length)||(!confirmScope&&read()===initial);
    submit.textContent=confirmScope?'确认当前私聊范围':'保存通知设置';
  }
  update();
  const root=stack('notify-settings',activityStatus(a),
    make('p','subtle','同伴自行决定是否留言，关注变化按各项设置通知。'),
    local.label,stack('life-heading',make('h3','','本人私聊'),channels),modes,hint,accounts,warning,reload,submit);
  return {root,initial:draft.initial,read};
}

// A nested sheet borrows the inspector's back button, including the route
// and scroll position it inherited from settings or the profile.
function sheetBack(label,leave) {
  const button=get('inspect-back'),back=button.backAction,previous=button.getAttribute('aria-label');
  const restore=()=>setSettingsBack(inspector,back,previous);
  setSettingsBack(inspector,()=>{restore();leave()},label);
  return restore;
}
function activityGrant(view,kind,label='去授权') {
  return mindButton(label,'activity-grant',()=>{
    const form=view.watchForm;
    const top=get('inspect-body').scrollTop;
    const resume=async()=>{
      currentSheet=view;
      inspectDialog('activity',mindTitles.activity,[make('p','subtle','正在核对授权…')]);
      try {
        const data=await portraits.host('mind',{id:view.partner.id,brief:true});
        if(!inSheet(view))return;
        fillSheet(view,data);
      } catch(error) {
        if(!inSheet(view))return;
        renderActivity(view);
        mindError(error);
      }
      get('inspect-body').scrollTop=top;
    };
    // Keep a watch editor in memory while the user grants only the read
    // operation they need. Returning never submits the editor.
    view.cancel?.();
    view.invalidateTimer=undefined;
    const restore=sheetBack(form?'返回关注设置':'返回动态与关注',resume);
    if(kind==='bilibili')openChannels('bilibili');
    else openChannels('qq',kind==='notice'?'群公告':'QQ 空间');
    if(form)currentSheet.returnToDraft=()=>{restore();resume()};
  });
}
function watchForm(view,watch) {
  const body=get('inspect-body'),top=body.scrollTop;
  const input=directoryField('关注内容',watch?.subject||'',60);
  input.id='watch-subject';
  input.required=true;
  const group=make('select');
  group.id='watch-group';
  group.setAttribute('aria-label','已授权的 QQ 群');
  const hint=make('p','subtle');
  hint.id='watch-hint';
  input.setAttribute('aria-describedby',hint.id);
  const choices=stack('watch-kinds');
  const access=stack('activity-paused');
  const interval=make('select');
  interval.id='watch-interval';
  interval.setAttribute('aria-label','检查时间');
  const autoHint=make('small','subtle','同伴根据变化安排下次检查，调用模型可能计费。');
  autoHint.id='watch-auto-hint';
  interval.setAttribute('aria-describedby',autoHint.id);
  interval.add(new Option('检查时间由同伴决定','auto'));
  for(const value of [6,12,24,48])interval.add(new Option('每 '+value+' 小时检查一次',String(value)));
  interval.value=!watch||watch.auto?'auto':String(watch.interval||6);
  const pinned=directorySwitch('置顶','优先显示在关注列表里。',!!watch?.pinned);
  pinned.input.id='watch-pinned';
  const notify=directorySwitch('有变化时通知我','',!watch||!!watch.notify);
  notify.input.id='watch-notify';
  const changes=make('p','channel-warning');
  const submit=mindButton(watch?'保存关注':'开始关注','watch-save',save,'primary');
  const title=watch?'编辑关注':'添加关注';
  let kind=watch?.kind||(view.model.activity.paused?'github':'topic');
  const values={[kind]:input.value};
  // Invalidation may advance the activity revision while typing. Only
  // unrelated history and check results are safe to merge into an edit.
  const stale=()=>{
    if(!watch)return false;
    const current=view.model.activity.watches.find(w=>w.id===watch.id);
    return !current || !!current.auto!==!!watch.auto ||
      ['kind','subject','interval','notify','pinned','resolved','paused'].some(key=>current[key]!==watch[key]) ||
      JSON.stringify(current.history)!==JSON.stringify(watch.history);
  };
  const subject=()=>kind==='qzone'?'QQ 空间':kind==='notice'?group.value:input.value.trim();
  function save() {
    if(stale() || (!input.hidden && !input.reportValidity()))return;
    const fields={watchId:watch?.id,kind,subject:subject(),pinned:pinned.input.checked};
    if(kind!=='topic'){
      const auto=interval.value==='auto';
      Object.assign(fields,{auto,interval:auto?(watch?.interval||(kind==='npm'?24:6)):Number(interval.value),notify:notify.input.checked});
    }
    void writeActivity(view,watch?'edit':'add',fields);
  }
  function warn() {
    if(stale()) {
      changes.hidden=false;
      changes.textContent='这项关注已在别处修改或移除。草稿仍在这里，请核对后返回并重新编辑。';
      return;
    }
    const reset=watch && (watch.subject!==subject() || (watch.blocked && (kind==='qzone'||kind==='notice')));
    changes.hidden=!reset;
    changes.textContent=reset?'更换关注对象或 QQ 账号后会重新检查，原有进展会清除。':'';
  }
  function update() {
    const a=view.model.activity;
    const groups=a.qq.groups;
    if(kind==='notice' && group.dataset.groups!==groups.join(',')) {
      const selected=group.value||watch?.subject;
      group.dataset.groups=groups.join(',');
      group.replaceChildren(...groups.map(id=>new Option('群 '+id,id)));
      if(groups.includes(selected))group.value=selected;
      else group.prepend(new Option('请选择群号','',false,true));
    }
    group.hidden=kind!=='notice'||!groups.length;
    const topic=kind==='topic';
    const missing=(kind==='notice'&&!groups.length)||(kind==='qzone'&&!a.qq.space);
    const paused=a.rolePaused||(topic&&a.paused);
    for(const item of choices.children)item.setAttribute('aria-pressed',String(item.dataset.op===kind));
    input.hidden=kind==='qzone'||kind==='notice';
    input.placeholder=topic?'例如 我的毕业设计':kind==='file'?'例如 资料/计划.md':kind==='issues'?'例如 owner/repo 或 owner/dsh-*':kind==='npm'?'例如 @scope/dsh-*':'例如 spearsheep/anima-brain';
    input.maxLength=topic?60:kind==='file'||kind==='npm'?180:140;
    hint.textContent={
      topic:'输入 2 至 60 字。本人在主会话或专属账号私聊里提到时，保留相关短句。',
      github:'填写公开仓库 owner/repo。首次记下最新正式版，此后记录版本变化。',
      issues:'填写公开仓库 owner/repo，或用 owner/dsh-* 按仓库名前缀关注。跟踪 Issue、PR 和评论变化。',
      npm:'填写公开包名，多个包用英文逗号分隔。可用 @scope/dsh-* 关注系列插件。按 UTC 日核对下载和发版，估算仅供参考。',
      file:'填写同伴专属目录下的相对路径。只检查文件大小和修改时间，不读取文件内容。',
      qzone:'只读已授权的好友动态或机器人自己的说说，首次检查后记录变化。',
      notice:'只读选中群的公告，首次检查后记录变化。',
    }[kind];
    interval.hidden=notify.label.hidden=topic;
    autoHint.hidden=topic||interval.value!=='auto';
    notify.label.querySelector('small').textContent=watchNotificationHint(a);
    access.hidden=!paused&&!missing;
    if(paused)access.replaceChildren(make('p','',a.rolePaused?'请先启用角色。':'聊天关键词需要开启自动记忆。'));
    else if(missing)access.replaceChildren(make('p','',kind==='notice'?'请先开启 QQ 群聊，选群并授权读取群公告。':'请启用 QQ 连接并授权读取空间。'),activityGrant(view,kind));
    submit.disabled=stale()||paused||missing||(kind==='notice'&&!group.value);
    warn();
  }
  if(!watch)for(const [value,name] of Object.entries(watchKinds))choices.append(mindButton(name,value,()=>{
    if(kind===value)return;
    values[kind]=input.value;
    if(!interval.dataset.edited)interval.value=value==='npm'?'24':'auto';
    kind=value;
    input.value=values[kind]||'';
    update();
  },'choice'));
  input.oninput=warn;
  interval.onchange=()=>{interval.dataset.edited='1';update()};
  group.onchange=update;
  input.onkeydown=event=>{
    if(event.key==='Enter' && !event.isComposing){event.preventDefault();submit.click()}
  };
  const form=stack('memory-form watch-form',watch?make('strong','',watchKinds[kind]):choices,input,group,hint,access,
    interval,autoHint,notify.label,pinned.label,changes,submit);
  const restore=sheetBack(watch?'返回关注详情':'返回持续关注',()=>{
    view.watchForm=undefined;
    renderActivity(view);
    body.scrollTop=top;
    body.querySelector(watch?'[data-op=watch-edit]':'[data-op=watch-add]')?.focus({preventScroll:true});
  });
  const read=()=>JSON.stringify([kind,subject(),interval.value,notify.input.checked,pinned.input.checked,
    Object.entries(values).filter(([key,value])=>key!==kind&&value)]);
  update();
  const draft={root:form,read,initial:read()};
  function refresh() {
    if(!form.isConnected) {
      inspectDialog('activity',title,[form]);
      drafts.set(inspector,draft);
    }
    update();
  }
  view.watchForm={top,refresh,finish(){view.watchForm=undefined;restore()}};
  refresh();
  if(!input.hidden&&matchMedia('(pointer:fine)').matches)input.focus();
}
function activityConfirm(label,op,hint,save) {
  const start=mindButton(label,op,()=>{
    const cancel=command('取消',()=>{row.replaceWith(start);start.focus()},'text-action');
    const row=stack('activity-confirm',make('small','subtle',hint),cancel,mindButton('确认'+label,op+'-confirm',save,'text-action remove'));
    start.replaceWith(row);
    cancel.focus();
  },'text-action remove');
  return start;
}
function activitySchedule(view,a) {
  const working=a.status==='queued'||a.status==='running';
  const qq=a.qq;
  // Use the server's current grant, never the old selection alone. Changing
  // a timer must not grant a replacement account permission to post.
  const modern=Array.isArray(a.activeModes);
  const modes=modern?a.activeModes:a.modes.filter(mode=>!spaceWrites.includes(mode)&&(mode!=='qzone'||!a.blocked));
  const writes=modes.filter(mode=>spaceWrites.includes(mode));
  const visibility=qqVisibilityTitles[qq.visibility];
  const change=(action,fields={})=>{
    if(!inSheet(view)||view.model.activity!==a)return;
    void writeActivity(view,action,{...fields,qqGrant:qq.grant});
  };
  const save=fields=>change('set',{enabled:a.enabled,minutes:a.minutes,modes,toSession:a.toSession,...fields});
  const options=directorySwitch('闲时自主活动','越接近所选间隔，越容易唤醒。聊天后重新计时，休息时顺延。模型调用可能计费。',a.enabled);
  options.input.id='activity-enabled';
  options.input.disabled=!a.enabled && (a.paused||!modes.length);
  options.input.onchange=()=>{
    options.input.checked=a.enabled;
    const enable=()=>save({enabled:!a.enabled});
    if(!a.enabled&&writes.length)requestSpaceApproval('enabled',writes,options.input,enable);
    else enable();
  };
  const schedule=stack('activity-schedule',options.label);
  if(!modes.length)schedule.append(make('p','channel-warning','请先选择一项允许的活动。'));
  if(a.enabled&&!a.paused) {
    const interval=make('select');
    interval.id='activity-minutes';
    interval.setAttribute('aria-label','闲时唤醒间隔');
    const duration=value=>value<60?value+' 分钟':Math.floor(value/60)+' 小时'+(value%60?' '+value%60+' 分钟':'');
    for(const value of [30,60,120,240,480,1440])interval.add(new Option(duration(value),String(value)));
    interval.value=String(a.minutes);
    interval.disabled=working||!modes.length;
    interval.onchange=()=>{
      const minutes=Number(interval.value);
      interval.value=String(a.minutes);
      void save({minutes});
    };
    const run=mindButton(working?'进行中':'试一次','activity-run',()=>{
      if(writes.length)requestSpaceApproval('run',writes,run,()=>change('run'));
      else change('run');
    },'outline');
    run.disabled=working||!modes.length;
    schedule.append(stack('routine-actions',interval,run),
      make('p','subtle','通常闲置 '+duration(a.minutes*4/5)+' 至 '+duration(a.minutes)+' 后唤醒，另有安排时按计划。'));
  }
  schedule.append(activityStatus(a));
  function toggle(kind,hint='',allowed=true) {
    const selected=modes.includes(kind);
    const write=spaceWrites.includes(kind);
    const field=directorySwitch(activityModes[kind],allowed?hint:'待授权',selected);
    field.input.id='activity-'+kind;
    field.input.disabled=!allowed||working||a.paused||(selected&&!write&&modes.length===1);
    field.input.onchange=()=>{
      field.input.checked=selected;
      const next=selected?modes.filter(mode=>mode!==kind):[...modes,kind];
      const apply=()=>save({modes:next,enabled:a.enabled&&next.length>0});
      if(write&&!selected)requestSpaceApproval(kind,[kind],field.input,apply);
      else apply();
    };
    return field.label;
  }
  const choices=stack('activity-modes',stack('life-heading',make('h3','','同伴内')),
    stack('activity-mode-grid',toggle('letter'),toggle('creation')));
  if(modes.includes('letter')) {
    const delivery=directorySwitch('留言同步到主会话',a.linked?'私聊去向可在「主动通知」设置。':'先打开一次 DSH 主会话，建立关联。',a.toSession);
    delivery.input.id='activity-to-session';
    delivery.input.disabled=working||a.paused||(!a.linked&&!a.toSession);
    delivery.input.onchange=()=>{
      delivery.input.checked=a.toSession;
      void save({toSession:!a.toSession});
    };
    choices.append(make('p','subtle',modes.includes('creation')?'同伴可主动找你，也可在有新发现后决定要不要分享。':'同伴想找你时才会留言。'),delivery.label);
  }
  const canWrite=kind=>modern&&!!qq.grant&&qq[kind]===true&&(kind!=='post'||!!visibility);
  const space=stack('activity-space',stack('life-heading',make('h3','','QQ 空间'),activityGrant(view,'qzone','授权与范围')),
    stack('activity-mode-grid',toggle('qzone','只读',qq.space),toggle('post',visibility,canWrite('post')),
      toggle('like','好友动态',canWrite('like')),toggle('comment','好友动态',canWrite('comment'))));
  if(a.blocked)space.append(make('p','channel-warning','QQ 账号或权限已变更，受影响的操作已暂停。请核对授权后重新开启。'));
  if(writes.length) {
    const selected=writes.map(kind=>activityModes[kind]).join('、');
    space.append(make('p','channel-warning',a.enabled?'已允许自动'+selected+'。「试一次」也会使用真实账号。':'已预选'+selected+'，开启闲时活动后会使用真实账号。'));
  }
  if(!modern)space.append(make('p','subtle','当前服务仅支持浏览，升级同伴后可设置空间互动。'));
  else if(!qq.space||!spaceWrites.every(canWrite))space.append(make('p','subtle','在「授权与范围」开启 QQ 能力并勾选所需操作。点赞和评论还需授权读取好友空间动态。'));
  const explore=stack('activity-modes',stack('life-heading',make('h3','','联网探索')),
    stack('activity-mode-grid',toggle('trends'),toggle('news'),toggle('research'),toggle('projects')),
    make('p','subtle','通过 DSH 搜索公开话题。每次最多查一次，来源留在活动记录里。'));
  const bili=a.bili||[];
  const interaction=['like','comment'].filter(k=>bili.includes(k)).map(k=>activityModes[k]).join('、');
  const station=stack('activity-modes',stack('life-heading',make('h3','','B 站'),activityGrant(view,'bilibili','授权与范围')),
    stack('activity-mode-grid',stack('enable-role',make('span','','热门视频'),make('small','',bili.includes('hot')?'已授权':'待授权')),
      toggle('biliSearch','只读',bili.includes('search'))),
    make('p',interaction?'channel-warning':'subtle',interaction?'闲时逛热门时可自动'+interaction+'。「试一次」只浏览 B 站。':'热门浏览跟随渠道的自主活动授权。视频搜索只看列表。'));
  const sections=[schedule,choices,explore,station,space];
  const config=stack('activity-config',...sections);
  function requestSpaceApproval(command,kinds,source,apply) {
    const trial=command==='run';
    const tasks={post:'发表文字说说（'+visibility+'）',like:'给好友动态点赞',comment:'在好友动态下发表评论'};
    const title=trial?'这次可能在 QQ 空间发言或互动':'允许同伴自动'+(command==='enabled'?'操作 QQ 空间':activityModes[command])+'？';
    const purpose=trial?'继续后，':a.enabled||command==='enabled'?'以后闲时，':'开启闲时活动后，';
    const actions=new Intl.ListFormat('zh-CN',{type:'disjunction'}).format(kinds.map(kind=>tasks[kind]));
    const detail=purpose+'同伴可用已连接的 QQ 账号'+actions+'。';
    const warning=kinds.some(kind=>kind!=='post')?'好友和能看到原动态的人可能会看到这次互动。':'';
    const cancel=mindButton('取消','activity-cancel',()=>{close();source.focus()},'outline');
    const accept=mindButton(trial?'确认执行':'确认开启','activity-'+command+'-confirm',()=>{close();apply()},'primary');
    const box=stack('activity-consent',make('strong','',title),make('p','',detail+warning),stack('note-actions',cancel,accept));
    box.setAttribute('role','group');
    box.setAttribute('aria-label',title);
    const host=command==='enabled'||trial?schedule:space;
    function close(){
      box.remove();
      for(const section of sections)section.inert=false;
    }
    for(const section of sections)section.inert=true;
    host.after(box);
    cancel.focus({preventScroll:true});
    box.scrollIntoView({block:'nearest'});
  }
  return config;
}
function watchLabel(watch) {
  return watch.kind==='qzone'?'只读浏览':watchKinds[watch.kind];
}
function watchState(watch) {
  return watch.resolved?'已结案':watch.paused||watch.blocked?'已暂停':watch.running?'检查中':watch.failed?'上次检查失败':
    watch.kind==='topic'?watch.checkedAt?'最近一次提到':'等待提及':watch.auto?'由同伴决定':watch.checkedAt?'每 '+watch.interval+' 小时':'等待首次检查';
}
function watchList(view,a) {
  const active=a.watches.filter(w=>!w.resolved),closed=a.watches.filter(w=>w.resolved);
  const list=stack('watch-list');
  const heading=stack('life-heading');
  for(const [label,items,resolved] of [['关注中',active,false],['已结案',closed,true]]) {
    const tab=mindButton(label+' '+items.length,'watch-'+(resolved?'closed':'active'),()=>{
      view.resolved=resolved;
      renderActivity(view);
    },'choice');
    tab.setAttribute('aria-pressed',String(!!view.resolved===resolved));
    heading.append(tab);
  }
  if(!view.resolved&&!a.rolePaused&&active.length<8)heading.append(mindButton('＋ 添加','watch-add',()=>watchForm(view)));
  list.append(heading);
  const items=view.resolved?closed:active;
  if(!items.length)list.append(make('p','empty-note',view.resolved?'已结案的关注会留在这里，可重新关注。':
    '留意聊天关键词、GitHub 版本与讨论、本地文件、QQ 空间或群公告。关注独立运行，无需开启闲时活动。'));
  else if(items.length>=8)list.append(make('p','subtle',view.resolved?'已保留 8 项，移除一项后可继续结案。':'已关注 8 项，结案或移除一项后可继续添加。'));
  for(const watch of items) {
    const button=mindButton('','watch-detail',()=>{
      const body=get('inspect-body'),top=body.scrollTop;
      view.watchId=watch.id;
      view.restore=sheetBack('返回持续关注',()=>{
        view.watchId=undefined;
        renderActivity(view);
        body.scrollTop=top;
        body.querySelector('[data-watch-id="'+CSS.escape(watch.id)+'"] button')?.focus({preventScroll:true});
      });
      renderActivity(view);
    },'watch-link');
    const status=stack('note-meta',make('b','',(watch.pinned?'置顶 · ':'')+watchLabel(watch)),make('small','',watchState(watch)));
    const text=stack('watch-caption',status,make('strong','',watchTitle(watch)));
    if(watch.blocked||watch.result)text.append(make('p',watch.blocked?'channel-warning':'',watch.blocked||watch.result));
    if(watch.nextAt)text.append(make('small','subtle','下次检查 · '+turnTime(watch.nextAt)));
    button.append(text,make('i','key-arrow'));
    const row=stack('watch-row',button);
    row.dataset.watchId=watch.id;
    list.append(row);
  }
  return list;
}
function watchTitle(w) {
  if(w.kind!=='npm'||!w.subject.includes(','))return w.subject;
  const packages=w.subject.split(',');
  const scope=packages[0].split('/')[0];
  return packages.every(p=>p.startsWith(scope+'/'))?scope+' · '+packages.length+' 个包':packages.join('、');
}
function watchDetail(view,a,w) {
  const save=(action,extra={})=>writeActivity(view,action,{watchId:w.id,...extra});
  const title=stack('note-meta',make('b','',watchLabel(w)),make('span','',watchState(w)));
  const summary=stack('watch-summary',title,make('strong','',watchTitle(w)));
  if(w.kind==='npm'&&w.subject.includes(','))summary.append(make('small','subtle',w.subject.split(',').join('、')));
  if(w.result)summary.append(make('p','note-text',w.result));
  const times=[w.checkedAt && '上次 '+turnTime(w.checkedAt),w.nextAt && '下次 '+turnTime(w.nextAt)];
  if(times.some(Boolean))summary.append(make('small','subtle',times.filter(Boolean).join(' · ')));
  if(w.auto&&w.plan)summary.append(make('small','subtle',w.plan));
  if(w.notify)summary.append(make('small','subtle',watchNotificationHint(a)));
  if(w.blocked) {
    const info=stack('activity-paused',make('p','',w.blocked));
    if(!a.rolePaused&&((w.kind==='notice'&&!a.qq.groups.includes(w.subject))||(w.kind==='qzone'&&!a.qq.space)))
      info.append(activityGrant(view,w.kind));
    summary.append(info);
  }
  const actions=stack('watch-actions');
  if(!w.resolved&&w.kind!=='topic'&&!w.paused&&!w.blocked&&!w.running)
    actions.append(mindButton('现在检查','watch-check',()=>save('check'),'outline'));
  actions.append(mindButton('编辑','watch-edit',()=>watchForm(view,w),'outline'));
  if(!w.resolved) {
    actions.append(mindButton(w.pinned?'取消置顶':'置顶','watch-pin',()=>save('pin',{pinned:!w.pinned}),'outline'));
    if(!w.paused||!w.blocked)actions.append(w.paused?
      mindButton('继续关注','watch-resume',()=>save('resume'),'outline'):mindButton('暂停','watch-pause',()=>save('pause'),'outline'));
    actions.append(mindButton('结案','watch-resolve',()=>save('resolve'),'outline'));
  } else if(!w.blocked)actions.append(mindButton('重新关注','watch-restore',()=>save('restore'),'outline'));
  actions.append(activityConfirm('移除','watch-remove','同时删除这项关注的动态。',()=>save('remove')));
  summary.append(actions);
  const history=stack('watch-history',stack('life-heading',make('h3','','关注历史')));
  const events=[...a.items.filter(e=>e.watchId===w.id),...w.history].sort((a,b)=>b.at-a.at);
  for(const item of events)history.append(item.action?
    stack('watch-change',make('span','',watchChanges[item.action]||'更新设置'),make('time','',turnTime(item.at))):
    activityNote(item,false));
  if(!events.length)history.append(make('p','subtle','暂时没有变化。'));
  inspectDialog('activity','关注详情',[summary,history]);
}
function activityNote(item,withSubject=true) {
  const name=activityNames[item.kind];
  const meta=stack('note-meta',make('b','',name),make('time','',turnTime(item.at)));
  if(item.unread)meta.prepend(make('small','','未读'));
  if(withSubject && item.subject)meta.append(make('strong','',item.subject));
  const row=stack('activity-note',meta,make('p','note-text',item.text));
  if(item.source?.url && URL.canParse(item.source.url)) {
    const url=new URL(item.source.url);
    if(['https:','http:'].includes(url.protocol)&&!url.username&&!url.password) {
      const link=make('a','text-action','查看来源 · '+url.hostname);
      link.href=url.href;
      link.target='_blank';
      link.rel='noopener noreferrer';
      row.append(link);
    }
  }
  const receipts=activityReceipts(item);
  if(receipts)row.append(make('small','subtle',receipts));
  return row;
}
function activityFeed(view,items) {
  if(!items.length)return make('p','empty-note','留言、探索、创作、平台活动和关注变化会按时间保存在这里。');
  const heading=stack('life-heading',make('h3','','最近动态'));
  if(items.some(item=>item.unread))heading.append(mindButton('全部已读','activity-read',()=>writeActivity(view,'read')));
  const feed=stack('activity-feed',heading);
  function paint() {
    const limit=view.activityLimit||6;
    const cards=items.slice(0,limit).map(item=>activityNote(item));
    const footer=stack('note-actions');
    if(limit<items.length)footer.append(mindButton('查看更多','activity-more',()=>{view.activityLimit=limit+6;paint()}));
    footer.append(activityConfirm('清空','activity-clear','仅删除同伴里的记录，不会撤回平台互动。',()=>writeActivity(view,'clear')));
    feed.replaceChildren(heading,...cards,footer);
  }
  paint();
  return feed;
}
function renderActivity(view) {
  // Keep the editor mounted across invalidations. New activity revisions
  // update access without overwriting any unsaved fields.
  if(view.watchForm)return view.watchForm.refresh();
  const {activity:a}=view.model;
  if(!a)return inspectDialog('activity',mindTitles.activity,[make('p','subtle','当前服务暂未提供动态与关注。')]);
  if(view.watchId) {
    const watch=a.watches.find(w=>w.id===view.watchId);
    if(watch) {
      view.resolved=watch.resolved;
      return watchDetail(view,a,watch);
    }
    view.restore();
    view.watchId=undefined;
  }
  if(!Object.hasOwn(activityTabs,view.tab))view.tab=a.items.some(item=>item.unread)?'history':'settings';
  const tabs=stack('activity-tabs');
  for(const [key,[label,op]] of Object.entries(activityTabs)) {
    const tab=mindButton(label,op,()=>key!==view.tab&&requestDismiss(inspector,()=>{
      view.tab=key;
      renderActivity(view);
      get('inspect-body').querySelector('[data-op="'+op+'"]').focus({preventScroll:true});
    }),'choice');
    tab.setAttribute('aria-pressed',String(key===view.tab));
    tab.toggleAttribute('data-unread',key==='history'&&a.items.some(item=>item.unread));
    tabs.append(tab);
  }
  const contents=[tabs];
  if(a.paused && view.tab!=='history') {
    const go=mindButton('去设置','activity-settings',()=>requestDismiss(inspector,()=>{
      const button=get('inspect-back'),previous=button.backAction,label=button.getAttribute('aria-label');
      openConfiguration({key:a.rolePaused?'persona':'memory',query:a.rolePaused?'角色开关':'自动记忆',returnToActivity(){
        setSettingsBack(inspector,previous,label);
        void openMind('activity',view.tab);
      }});
    }));
    contents.push(stack('activity-paused',make('p','',a.rolePaused?'角色已停用，活动和关注均暂停。':
      '记忆已关闭，闲时活动与聊天关键词暂停。其他关注仍可运行。'),go));
  }
  const notifications=view.tab==='notifications'&&notificationSettings(view,a);
  contents.push(notifications?notifications.root:view.tab==='settings'?activitySchedule(view,a):
    view.tab==='watches'?watchList(view,a):activityFeed(view,a.items));
  const zone=view.model.life?.zone;
  if(zone && zone!==dates.resolvedOptions().timeZone && (a.enabled||a.watches.length||a.items.length))
    contents.push(make('small','subtle','这里显示本机时间。伙伴作息按 '+zone+' 计算。'));
  inspectDialog('activity',mindTitles.activity,contents);
  if(notifications?.read)drafts.set(inspector,notifications);
}
