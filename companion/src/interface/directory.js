'use strict';

// Rooms and migration share the existing inspector, draft guard and request
// bridge. Neither opens a connection, scans legacy data or polls on startup.
function directorySheet(mode,title,contents,back) {
  const view={mode,partner:profilePartner,busy:false};
  currentSheet=view;
  const error=make('p','delete-status');
  error.setAttribute('role','alert');
  error.hidden=true;
  inspectDialog(mode,title,[...contents,error]);
  setSettingsBack(inspector,back,back?'返回上一级':undefined);
  const warn=message=>{
    error.hidden=false;
    error.textContent=message;
    error.scrollIntoView({block:'nearest'});
  };
  const run=async(data,done)=>{
    if(view.busy||!inSheet(view))return;
    const body=get('inspect-body');
    const writing=!['list','preview'].includes(data.op);
    if(writing){ view.busy=true;body.inert=true; }
    error.hidden=true;
    try{
      const result=await portraits.host(mode,data);
      if(inSheet(view))await done(result);
    } catch(e) {
      if(inSheet(view))warn(e.message);
    } finally {
      if(writing){view.busy=false;body.inert=false}
    }
  };
  return {view,run,warn};
}
function directoryTask(mode,title,request,done,back) {
  const loading=make('p','subtle','正在读取…');
  const retry=command('重新读取',()=>directoryTask(mode,title,request,done,back));
  retry.hidden=true;
  const {run}=directorySheet(mode,title,[loading,retry],back);
  void run(request,done).finally(()=>{loading.hidden=true;retry.hidden=false});
}
function directoryField(title,value,limit) {
  const field=make('input');
  field.autocomplete='off';
  field.maxLength=limit;
  field.setAttribute('aria-label',title);
  field.value=value;
  return field;
}
function directorySwitch(title,description,state) {
  const input=make('input');
  input.type='checkbox';
  input.setAttribute('role','switch');
  input.checked=state;
  const label=make('label','enable-role');
  const copy=make('span','',title);
  copy.append(make('small','',description));
  label.append(copy,input);
  return {label,input};
}
function roomBadge(name,partner) {
  const badge=make('span','room-badge');
  badge.setAttribute('aria-hidden','true');
  const cached=partner && portraits.cached(partner.portrait);
  if (cached) {
    const image=make('img');
    image.src=cached;
    image.alt='';
    badge.append(image);
  } else badge.textContent=Array.from(name)[0]||'·';
  return badge;
}
function roomPartner(id) {return partners.find(p=>p.id===id)}
function roomEnabled(p) {return Boolean(p&&identityFor(p).enabled!==false)}
function showRooms() {
  stopDeck();
  directoryTask('rooms','自选小组',{op:'list'},({rooms})=>roomList(rooms));
}
function roomList(rooms,focusId) {
  const root=stack('room-list');
  const enabled=partners.filter(roomEnabled);
  if(!rooms.length)root.append(make('p','subtle',enabled.length<2?
    '公共群聊已经包含所有启用的伙伴。启用两位及以上伙伴后，可以另建小组。':
    '公共群聊已包含全部伙伴。需要固定几位单独聊时，可以另建小组。'));
  const header=stack('directory-heading',make('strong','',rooms.length+' 个群聊'),command('新建群聊',()=>editRoom(undefined,true),'primary'));
  root.append(header);
  const profileId=profilePartner?.id;
  const contains=room=>Number(room.members.some(m=>m.id===profileId));
  rooms.sort((a,b)=>Number(b.id===focusId)-Number(a.id===focusId)||contains(b)-contains(a));
  header.lastElementChild.disabled=enabled.length<2;
  for(const room of rooms){
    const peers=room.members.map(m=>roomPartner(m.id));
    const disabled=peers.some(p=>!roomEnabled(p));
    const icons=stack('room-faces',...room.members.slice(0,3).map((m,i)=>roomBadge(m.name,peers[i])));
    const line=disabled?'请调整已暂停或移除的成员':room.members.map(m=>'@'+m.name).join('  ');
    const meta=stack('directory-meta',make('strong','',room.name),make('small','',line));
    const open=command('',()=>openNativeConversation(room),'room-open');
    open.disabled=disabled;
    open.setAttribute('aria-label','打开群聊 '+room.name);
    open.append(icons,meta,mark('out'));
    const edit=command('管理',()=>editRoom(room),'text-action');
    edit.setAttribute('aria-label','管理 '+room.name);
    const row=stack('directory-row',open,edit);
    if(room.id===focusId)row.dataset.fresh='';
    root.append(row);
  }
  const status=make('p','delete-status');
  status.id='room-status';status.setAttribute('role','status');status.hidden=true;
  root.append(status);
  if(rooms.length)root.append(make('p','subtle','点组名打开独立会话。输入 @昵称 和空格来点名，@全体 由前三位回应，不会转发到 QQ。'));
  directorySheet('rooms','自选小组',[root]);
  if(focusId)root.querySelector('.room-open')?.focus({preventScroll:true});
}
function editRoom(room,fromList=false) {
  const enabled=partners.filter(roomEnabled);
  const first=roomEnabled(profilePartner)?profilePartner:enabled[0];
  const members=room?room.members.map(m=>({...m})):[];
  function add(p) {
    const name=Array.from(p.name.replace(/[^\p{Script=Han}a-zA-Z0-9_-]/gu,'')).slice(0,16).join('');
    members.push({id:p.id,name});
  }
  if(!room&&first)add(first);
  const title=directoryField('群名',room?.name||'',30);
  title.placeholder='例如，周末出游计划';
  const form=stack('room-form',make('label','','群名'),title);
  form.firstChild.htmlFor=title.id='room-name';
  const summary=make('strong');
  const toggle=command('群昵称',()=>{aliases.hidden=!aliases.hidden;toggle.textContent=aliases.hidden?'群昵称':'收起昵称'},'text-action');
  const aliases=stack('room-aliases');
  aliases.hidden=true;
  const choices=stack('room-options');
  const search=directoryField('搜索伙伴','',40);
  search.type='search';search.placeholder='搜索伙伴';
  search.hidden=partners.length<9;
  const selected=stack('room-selected');
  form.append(stack('directory-heading',summary,toggle),selected,aliases,search,choices);
  const relay=directorySwitch('允许伙伴互相 @','由你发起。每人每轮只发言一次，整轮最多三位。',room?.relay??true);
  const info=make('p','subtle','点已选头像设为首位，未点名时由首位先说。在「伙伴设置 → 群聊人设」单独设定群里的语气。私聊记忆需逐条授权。');
  form.append(info,relay.label);
  const changed=()=>room?.ready&&(room.members.length!==members.length||members.some(m=>!room.members.some(n=>n.id===m.id)));
  const confirm=directorySwitch('为新成员组合另开会话','原会话留在 DSH，新成员看不到之前的群聊。',false);
  form.append(confirm.label);
  const footer=stack('directory-footer');
  const save=command(room?'保存':'创建群聊',()=>{
    const payload={op:'save',id:room?.id,version:room?.version,name:title.value.trim(),members,relay:relay.input.checked,confirm:confirm.input.checked};
    if (!payload.name){title.focus();return warn('请填写群名。')}
    void run(payload,({room:saved})=>listAfter(saved.id));
  },'primary');
  const listAfter=id=>directoryTask('rooms','自选小组',{op:'list'},({rooms})=>roomList(rooms,id),showRooms);
  function confirmAction(op) {
    const reset=op==='reset';
    const back=()=>editRoom(room);
    const okay=command(reset?'开始新会话':'移除群聊',()=>void page.run({op,id:room.id,version:room.version,confirm:true},()=>listAfter(reset?room.id:undefined)),reset?'primary':'danger-button');
    const page=directorySheet('rooms',reset?'开始新会话':'移除群聊',[
      make('p','inspect-copy',reset?'「'+room.name+'」将从新的 DSH 会话开始。旧记录仍留在 DSH。':
        '从同伴移除「'+room.name+'」？成员和 DSH 会话记录都会保留。'),
      stack('directory-footer',command('取消',back),okay)
    ],back);
  }
  if(room){
    footer.append(command('移除群聊',()=>requestDismiss(inspector,()=>confirmAction('remove')),'text-action remove'));
    if(room.ready)footer.append(command('新会话',()=>requestDismiss(inspector,()=>confirmAction('reset')),'text-action'));
  }
  footer.append(save);
  function render(){
    summary.textContent='群成员  '+members.length+' / 8';
    const invalid=members.some(m=>!roomEnabled(roomPartner(m.id)));
    confirm.label.hidden=!changed();
    toggle.disabled=!members.length;
    save.disabled=invalid||members.length<2||(!confirm.label.hidden&&!confirm.input.checked);
    selected.replaceChildren();
    aliases.replaceChildren();
    if(!members.length)selected.append(make('small','subtle','从下方选择伙伴'));
    members.forEach((member,index)=>{
      const p=roomPartner(member.id);
      const name=make('span','',member.name);
      const badge=command('',()=>{
        if(index){members.unshift(...members.splice(index,1));render()}
      },'room-chip');
      badge.title=index?'设为首位':'首位';
      badge.append(roomBadge(member.name,p),name);
      const remove=command('×',()=>{
        members.splice(index,1);confirm.input.checked=false;render();
      },'room-x');
      remove.setAttribute('aria-label','移除成员 '+member.name);
      const item=stack('room-member',badge,remove);
      if(!roomEnabled(p))item.dataset.invalid='';
      selected.append(item);
      const alias=directoryField((p?.name||'已移除')+'的群昵称',member.name,16);
      alias.oninput=()=>{member.name=alias.value.trim();name.textContent=member.name};
      aliases.append(stack('room-alias',make('span','',p?.name||'已移除'),alias));
    });
    paint();
  }
  function paint(){
    choices.replaceChildren();
    const query=search.value.trim().toLowerCase();
    for(const p of partners){
      if(!p.name.toLowerCase().includes(query))continue;
      const on=members.some(m=>m.id===p.id);
      const button=command('',()=>{
        if(on)members.splice(members.findIndex(m=>m.id===p.id),1);
        else add(p);
        confirm.input.checked=false;render();
      },'room-option');
      button.append(roomBadge(p.name,p),make('span','',p.name),make('small','',!roomEnabled(p)?'暂停':on?'✓':'＋'));
      button.setAttribute('aria-pressed',String(on));
      button.disabled=!on&&(!roomEnabled(p)||members.length>=8);
      choices.append(button);
    }
    if(!choices.childElementCount)choices.append(make('p','subtle','未找到伙伴'));
  }
  search.oninput=paint;
  confirm.input.onchange=render;
  const {run,warn}=directorySheet('rooms',room?'群聊设置':'新建群聊',[form,footer],room||fromList?showRooms:undefined);
  render();
  // Search is transient. Track just the saved semantics, including speaker order.
  const read=()=>JSON.stringify([title.value,members,relay.input.checked]);
  drafts.set(inspector,{root:form,read,initial:read()});
}
function openPublicRoom() {
  stopDeck();
  openNativeConversation({id:'room-public',version:1});
}
get('rooms').onclick=openPublicRoom;
get('home-rooms').onclick=openPublicRoom;
get('rooms').prepend(mark('channels'));

function legacyList() {
  const back=()=>{inspector.close();openEditor(null)};
  directoryTask('legacy','导入旧配置',{op:'list'},({items})=>{
    const root=stack('legacy-list',make('p','subtle',items.length?'选择一位伙伴，核对资料后创建独立副本。旧伙伴和在线渠道会保留。':'没有可以迁入的伙伴。'));
    const search=directoryField('搜索原伙伴','',40);
    search.type='search';search.placeholder='搜索原伙伴';search.hidden=items.length<8;
    const rows=stack('legacy-rows');
    const paint=()=>{
      rows.replaceChildren();
      for(const item of items.filter(p=>p.name.toLowerCase().includes(search.value.trim().toLowerCase()))){
        const button=command('',()=>directoryTask('legacy','核对迁入资料',{op:'preview',id:item.id},legacyPreview,legacyList),'directory-row');
        button.disabled=item.duplicate;
        button.append(roomBadge(item.name),make('span','',item.name),make('small','',item.duplicate?'已迁入':item.nameTaken?'有同名伙伴':'预览'));
        if(!button.disabled)button.append(make('i','key-arrow'));
        rows.append(button);
      }
      if(!rows.childElementCount && items.length)rows.append(make('p','subtle','没有找到这位伙伴'));
    };
    search.oninput=paint;
    paint();
    root.append(search,rows);
    directorySheet('legacy','导入旧配置',[root],back);
  },back);
}
function legacyPreview(data) {
  const root=stack('legacy-preview');
  const name=directoryField('新伙伴名字',data.name,20);
  const group=make('select');
  group.setAttribute('aria-label','卡面类型');
  for(const [label,id] of [['选择类型',''],['女性','female'],['男性','male'],['儿童','child']])group.add(new Option(label,id));
  const fields=stack('legacy-fields');
  for(const [title,input] of [['新伙伴名字',name],['随机卡面',group]]){
    const label=make('label','',title);
    label.append(input);fields.append(label);
  }
  const detail=make('details','directory-details');
  detail.append(make('summary','','查看人物设定'));
  const labels={roleText:'人物设定',drive:'动机',initialRelation:'你们的关系',address:'专属称呼',voice:'说话方式',chatStyle:'聊天偏好',instructions:'行为准则'};
  for(const [key,label] of Object.entries(labels)){
    const value=data.identity[key];
    if(value)detail.append(make('b','',label),make('p','',value));
  }
  for(const lore of data.identity.lore||[])detail.append(make('b','',lore.title),make('p','',lore.content));
  const stats=stack('legacy-summary',roomBadge(data.name),stack('directory-meta',make('strong','',data.name),
    make('small','','好感度 '+data.score+' · 记忆'+(data.policy==='paused'?'已暂停':data.policy==='automatic'?'自动记录':'先确认')+' · '+(data.identity.lore?.length||0)+' 条背景')));
  root.append(stats,fields);
  if(data.nameTaken)root.append(make('p','subtle','已有同名伙伴，请给副本换一个名字。'));
  root.append(detail);
  const memory=directorySwitch('复制 '+data.notes.length+' 条记忆与习惯','仅限下面列出的条目，复制后默认仅私下使用。',false);
  if(data.notes.length){
    const notes=make('details','directory-details');
    notes.append(make('summary','','核对记忆与习惯'));
    notes.ontoggle=()=>{
      if(notes.open&&!notes.querySelector('p'))for(const n of data.notes)
        notes.append(make('p','',(n.status==='pending'?'待确认 · ':'')+memoryLabels[n.kind]+' · '+n.text));
    };
    root.append(memory.label,notes);
  }
  for(const warning of data.warnings)root.append(make('p','subtle',warning));
  root.append(make('p','subtle','新副本不连接旧会话、渠道或工具，也不执行原来的任务。'));
  const copy=command('确认创建副本',()=>void run({op:'copy',id:data.id,token:data.token,group:group.value,name:name.value.trim(),
    withMemory:memory.input.checked,confirm:true},async result=>{
      localEpoch++;
      drafts.delete(inspector);
      try {
        const {state}=await portraits.host('state',{});
        applySnapshot(state);
        inspector.close();
        const partner=roomPartner(result.id);
        if(partner){select(partner,true);companionMotion.reveal(cardNodes.get(partner))}
        showFeedback('已创建迁入副本');
      } catch {
        inspector.close();
        invalidateRoster();
        showSyncError('已创建副本，请重新同步名册。');
      }
    }),'primary');
  const normalized=value=>value.trim().normalize('NFKC').toLowerCase();
  const update=()=>{
    const value=name.value.trim();
    copy.disabled=data.duplicate||!group.value||!value||value.length>20||partners.some(p=>normalized(p.name)===normalized(value));
  };
  name.oninput=group.onchange=update;
  update();
  const {run}=directorySheet('legacy','核对迁入资料',[root,stack('directory-footer',copy)],legacyList);
  rememberDraft(inspector,root);
}
get('legacy-import').onclick=()=>requestDismiss(editor,()=>{editor.close();legacyList()});
