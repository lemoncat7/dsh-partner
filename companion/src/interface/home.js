'use strict';

const marks = {
  dialogue:'M4 4h16v12H9l-5 4V4ZM8 8h8m-8 4h5',
  network:'M15 5a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM3 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0Zm12 7a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM8.6 10.5l6.8-4m-6.8 7 6.8 4',
  moon:'M20.8 14.4A9 9 0 0 1 9.6 3.2a9 9 0 1 0 11.2 11.2ZM17 3v6m-3-3h6',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  heart:'M20.2 5.8c-2.1-2.1-5.2-2.1-7.3 0L12 6.7l-.9-.9a5.16 5.16 0 0 0-7.3 7.3L12 21l8.2-7.9a5.16 5.16 0 0 0 0-7.3Z',
  memory:'M3 5.5c3-1.6 6-1.6 9 0q4.5-2.4 9 0V20q-4.5-2.4-9 0-4.5-2.4-9 0ZM12 5.5V20',
  engine:'M12 5a3 3 0 0 0-6 0 4 4 0 0 0-2 6 4.5 4.5 0 0 0 1.5 7 3.3 3.3 0 0 0 6.5 1V5a3 3 0 0 1 6 0 4 4 0 0 1 2 6 4.5 4.5 0 0 1-1.5 7 3.3 3.3 0 0 1-6.5 1M6 5q0 2 2 3m10-3q0 2-2 3M4 11q3 0 4 3m12-3q-3 0-4 3',
  persona:'M15.8 7.3a3.8 3.8 0 1 0-7.6 0 3.8 3.8 0 1 0 7.6 0ZM4 20a8.3 6.3 0 0 1 16 0',
  channels:'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-9l-5 4v-4H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM7.5 10.5h.3m4.1 0h.3m4 0h.3',
  edit:'m15 5 4 4M4 20l4.5-1L21 6.5 17.5 3 5 15.5z',
  out:'M6 18 18 6M8 6h10v10',
};
function mark(kind) {
  const ns='http://www.w3.org/2000/svg';
  const icon=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
  icon.setAttribute('viewBox','0 0 24 24');
  icon.setAttribute('class','mark');
  icon.setAttribute('aria-hidden','true');
  path.setAttribute('d',marks[kind]);
  icon.append(path);
  return icon;
}
for (const tag of profile.querySelectorAll('[data-mark]')) tag.replaceWith(mark(tag.dataset.mark));

function linked(partner) { return nativeLinks.includes(partner.id); }
function identityFor(partner) { return preferences[partner?.id]?.identity || {}; }
function legacyRole(partner) {
  return partner?.role && partner.role!==partner.name && partner.role!=='新伙伴' ? partner.role : '';
}
function summary(id, text) {
  const label=get('home-'+id).querySelector('.summary');
  label.textContent=text;
  label.title=text;
}

function cleanExcerpt(text='') {
  return text.replace(/^#+.*$/gmu,'').replace(/^【[^】]*】/u,'').replace(/\s+/gu,' ').trim();
}
// Use the roster's small summary here. Only the destination may load notes
// or a transcript, even when the same profile is opened repeatedly.
function showMoment(partner,identity) {
  const m=partner.mind;
  function show(label,title,open,at) {
    const moment=get('moment');
    moment.textContent=label;
    if(at){
      const date=new Date(at);
      const short=date.toDateString()===new Date().toDateString()?
        turnTime(at).slice(-5):(date.getMonth()+1)+'月'+date.getDate()+'日';
      const stamp=make('time','',' · '+short);
      stamp.dateTime=date.toISOString();
      stamp.title=turnTime(at);
      moment.append(stamp);
    }
    get('action-title').textContent=title;
    get('latest-activity').onclick=open;
  }
  if (identity.enabled===false)
    return show('角色已暂停','查看角色开关',()=>openEditor(partner,'enabled',null,'角色开关'));
  if (m?.unreadLetters)
    return show('给你的留言',m.unreadLetters+' 条新留言，点开看看',()=>openMind('life','letters'));
  if (m?.letterFailures)
    return show('作息与惦记','留言未生成，点此重试',()=>openMind('life','letters'));
  if (m?.pending)
    return show('待你确认',m.pending+' 条记忆等你看看',()=>openMind('memory','pending'));
  if (m?.due && m.policy!=='paused')
    return show('放在心上','还惦记着 '+m.due+' 件事',()=>openMind('life'));
  if (m?.lastMoodAt && m.lastMoodAt>(m.lastMemoryAt||0))
    return show('心情记录','此刻'+m.label+'，看看变化',()=>openMind('mood'),m.lastMoodAt);
  if (m?.lastMemoryAt) {
    const title={preference:'关于你的偏好',relationship:'关于你们的关系',event:'一段共同经历',
      boundary:'关于相处的边界',style:'一个相处习惯'}[m.lastKind];
    return show('上次记下',title||'回看最近的记忆',()=>openMind('journal'),m.lastMemoryAt);
  }
  if (!identity.roleText && !legacyRole(partner))
    return show('人物设定','用一句话写下性格',()=>openEditor(partner,'roleText',null,'人物设定'));
  if (!identity.address && !identity.initialRelation)
    return show('专属关系','希望我怎么称呼你？',()=>openEditor(partner,'address'));
  const line=cleanExcerpt(identity.roleText).split(/[。！？]/u,1)[0] || legacyRole(partner);
  show('人物设定',line || '补充人物设定',()=>openEditor(partner,'roleText',null,'人物设定'));
}
function updateProfile(partner) {
  const identity=identityFor(partner);
  const heading=get('profile-name');
  const length=Array.from(partner.name).length;
  heading.textContent=partner.name;
  heading.classList.toggle('long-name',length>=6);
  heading.classList.toggle('medium-name',length>=3 && length<6);
  const enabled=identity.enabled!==false;
  get('condition').textContent=enabled?'角色已启用':'设定已暂停';
  get('condition').toggleAttribute('data-paused',!enabled);
  get('profile-bio').textContent=partner.bio;
  get('profile-bio').hidden=!partner.bio;
  get('affection').querySelector('strong').textContent='Lv. '+partner.level;
  const portrait=get('portrait-art');
  if (portrait.firstElementChild?.dataset.portrait!==partner.portrait || portrait.firstElementChild?.hasAttribute('data-failed')) {
    portrait.replaceChildren(artwork(partner.portrait));
  }
  portrait.dataset.form=partner.group;
  profile.toggleAttribute('data-photo',!partner.cutout);
  get('chat-status').hidden=true;
  get('talk').disabled=Boolean(pendingChat);
  const theme=preferences[partner.id]?.spaceTheme;
  profile.dataset.spaceTheme=['violet','blue','olive'].includes(theme)?theme:appearances[partner.group].spaceTheme;
  const role=legacyRole(partner);
  profile.toggleAttribute('data-letter',Boolean(enabled && partner.mind?.unreadLetters));
  showMoment(partner,identity);
  const m=partner.mind;
  const memoryActive=enabled && m?.policy==='automatic';
  get('timeline-text').textContent=memoryActive?'按天回顾':enabled&&m?.policy==='review'?'旧版记录中':'记录已暂停';
  const day=m?.resting?'休息中':'作息与惦记';
  const care=m?.care && !m.due?'惦记着 '+m.care+' 件事':'';
  get('action-caption').textContent=care?day+' · '+care:m?.resting?'作息与惦记 · 休息中':day;
  get('home-life').setAttribute('aria-label','作息与惦记'+(m?.resting?'，休息中':'')+(care?'，'+care:''));
  get('home-life').toggleAttribute('data-due',Boolean(m?.due && enabled && m.policy!=='paused'));
  summary('mood',!enabled||m?.enabled===false?'已暂停':m?.label || '平静');
  const lengthLabel=get('partner-length').querySelector('option[value="'+(identity.length||'adaptive')+'"]')?.textContent;
  summary('voice',[lengthLabel,identity.narration===false?'无旁白':''].filter(Boolean).join(' · '));
  summary('memory',m?.pending?m.pending+' 条待确认':!enabled||!m||m.policy==='paused'?'已暂停':
    m.count?m.count+' 条记忆':memoryActive?'自动记录中':'旧版确认中');
  get('home-memory').toggleAttribute('data-new',Boolean(m?.pending));
  summary('persona',identity.roleText?'性格与经历':role || '补充性格与经历');
  summary('address',identity.address || '昵称与关系');
  summary('rooms','@ 选择伙伴');
  summary('recent',linked(partner)?'查看最近记录':'尚未开始');
  const recent=recentChats.get(partner.id);
  if (recent?.turns.length && linked(partner)) summary('recent',turnTime(recent.turns[0].at));
  get('feed').setAttribute('aria-busy','false');
}

function openProfile(partner,keepGallery=false) {
  profilePartner=partner;
  galleryView.hidden=!keepGallery;
  profile.hidden=false;
  updateProfile(partner);
  window.scrollTo(0,0);
  get('profile-name').focus({preventScroll:true});
}

get('condition').onclick=()=>openEditor(profilePartner,'enabled',null,'角色开关');
get('home-persona').onclick=()=>openEditor(profilePartner,'roleText',null,'人物设定');
get('home-voice').onclick=()=>openEditor(profilePartner,'length',null,'表达方式');
get('home-address').onclick=()=>openEditor(profilePartner,'address');
get('home-timeline').onclick=()=>openMind('journal');

function inspectDialog(kind,title,items) {
  clearFeedback();
  if (!inspector.open) setSettingsBack(inspector);
  drafts.delete(inspector);
  finder.hidden=kind!=='settings';
  inspector.dataset.sheet=kind;
  get('inspect-title').textContent=title;
  get('inspect-body').replaceChildren(...items);
  get('inspect-body').scrollTop=0;
  if (!inspector.open) inspector.showModal();
}
function command(label,fn,style='outline') {
  const button=make('button',style,label);
  button.type='button';
  button.onclick=fn;
  return button;
}
// The iframe cannot use window.confirm. Compare drafts only when leaving,
// so idle typing, scrolling and searching have no persistence cost.
const drafts=new WeakMap();
const discard=get('discard-changes');
function draftValue(root) {
  return JSON.stringify(Array.from(root.querySelectorAll('input:not([type=file]),select,textarea,[aria-pressed]'),
    node=>node.type==='checkbox'?node.checked:node.getAttribute('aria-pressed')??node.value));
}
function rememberDraft(dialog,root) {
  drafts.set(dialog,{root,initial:draftValue(root)});
}
function hasDraft(dialog) {
  const draft=drafts.get(dialog);
  return draft?.root.isConnected && ((draft.read?draft.read():draftValue(draft.root))!==draft.initial || (dialog===editor && picker.hasUpload()));
}
function requestDismiss(dialog,leave=()=>dialog.close()) {
  if (!dialog.open || (discard.open && dialog!==discard) || (deleteDialog.open && dialog!==deleteDialog)) return;
  if (pendingDeletion || (dialog===editor && picker.isSaving()) ||
      (dialog===inspector && currentSheet?.busy && currentSheet.mode!=='engine')) return;
  if (hasDraft(dialog)) {
    get('discard-confirm').onclick=()=>{
      discard.close();
      drafts.delete(dialog);
      leave();
    };
    discard.showModal();
    return;
  }
  leave();
}
discard.addEventListener('close',()=>{if (!discard.open) get('discard-confirm').onclick=null});
for (const dialog of document.querySelectorAll('dialog')) {
  const outside=event=>{
    if (event.target!==dialog) return false;
    const rect=dialog.getBoundingClientRect();
    return event.clientX<rect.left || event.clientX>=rect.right || event.clientY<rect.top || event.clientY>=rect.bottom;
  };
  // The native backdrop targets the dialog itself, just like its padding.
  // Dismiss on click only, after a complete tap outside the same sheet.
  let start;
  dialog.addEventListener('pointerdown',event=>{
    start=event.button===0 && event.isPrimary && outside(event)?event:null;
  });
  dialog.addEventListener('pointermove',event=>{
    if (start && Math.hypot(event.clientX-start.clientX,event.clientY-start.clientY)>=10) start=null;
  });
  dialog.addEventListener('pointercancel',()=>{start=null});
  dialog.addEventListener('click',event=>{
    const down=start;
    start=null;
    if (down && outside(event) && Math.hypot(event.clientX-down.clientX,event.clientY-down.clientY)<10)
      requestDismiss(dialog);
  });
  dialog.addEventListener('cancel',event=>{
    event.preventDefault();
    requestDismiss(dialog);
  });
  for (const button of dialog.querySelectorAll('[data-close]')) button.onclick=()=>requestDismiss(dialog);
  dialog.addEventListener('close',()=>{
    start=null;
    if (!dialog.open) {
      drafts.delete(dialog);
      if (dialog===editor || dialog===inspector) setSettingsBack(dialog);
    }
  });
}

function setSettingsBack(dialog,back,label='返回伙伴设置') {
  const button=get(dialog.id+'-back');
  const previous=button.backAction;
  button.backAction=back;
  button.setAttribute('aria-label',label);
  button.hidden=!back;
  button.onclick=back?()=>requestDismiss(dialog,back):null;
  return previous;
}
const settingsQuery=get('settings-query');
const finder=settingsQuery.parentElement;
finder.prepend(mark('search'));
const channelDirectory=[
  ['qq','QQ','群聊 群号 自主接话 互相 @ 跟进追问 喊名字'],
  ['wechat','微信','扫码'],
  ['matrix','Matrix','房间'],
  ['mattermost','Mattermost','私聊频道'],
];
const channelNames={dsh:'DSH',...Object.fromEntries(channelDirectory.map(([id,label])=>[id,label]))};
function privateChannelLabel(turn) {
  return turn?.channel && Object.hasOwn(channelNames,turn.channel)?channelNames[turn.channel]+' 私聊':'';
}
const settingsGroups=[
  ['角色设定','persona',[
    ['basic','名字与卡面','name','改名 类型 立绘 上传 随机'],
    ['role','人物设定','roleText','角色试聊 试答 身份与人格 人设 性格 经历 人格 动机'],
    ['address','专属关系','address','昵称 专属称呼 怎么称呼你 你们的关系 关系设定'],
    ['persona','角色开关','enabled','启用 暂停 角色设定'],
  ]],
  ['行为配置','dialogue',[
    ['memory','记忆系统',()=>openMind('journal'),'共同记忆 记住 遗忘 记忆方式 自动记录 每日摘要'],
    ['emotion','情感模拟',()=>openMind('mood'),'情感与相处 情绪 心情 好感度 亲密度 信任'],
    ['expression','表达方式','length','回复方式 表达习惯 说话方式 语气 聊天偏好 回复篇幅 回复长度 旁白 分段回复 分条发送'],
    ['instructions','行为约定','instructions','相处约定 边界 行为准则 规则 指令'],
  ]],
];
const moreGroups=[
  ['补充资料','edit',[
    ['description','主页简介','description','资料补充 简介 个人介绍'],
    ['lore','背景设定','lore','关键词 世界书 兴趣'],
    ['groupPersona','群聊人设','groupPersona','群聊设置 公开性格 群里说话 群聊试聊'],
    ['life','作息与惦记',()=>openMind('life'),'主动联系 留言 休息 叫醒 睡眠 时区 兴趣'],
  ]],
  ['记录管理','memory',[
    ['notes','记忆条目',()=>openMind('memory'),'管理记忆 记在心上 待确认 审核 记忆提议'],
    ['habits','相处习惯',()=>openMind('habits'),'习惯 偏好 交流方式'],
    ['timeline','记忆时间线',()=>openMind('timeline'),'记忆时间轴 时间线 时间轴 总结 线索 回顾'],
    ['recent','近期会话',()=>loadRecentChat(profilePartner),'共享私聊 续接 对话 聊天记录 进度 历史'],
  ]],
  ['消息渠道','network',channelDirectory.map(([key,label,aliases])=>[
    'channel-'+key,label,()=>openChannels(key),key+' 渠道接入 账号绑定 私聊 '+aliases,
  ])],
];
function openConfiguration(restore,feedback) {
  clearSheet();
  setSettingsBack(inspector);
  const view=currentSheet={mode:'settings',partner:profilePartner};
  const body=get('inspect-body');
  const grid=make('div','settings-grid');
  const moreGrid=make('div','more-grid');
  const extra=make('div','more-settings');
  extra.id='more-settings';
  const actions=make('div','settings-actions');
  const empty=make('p','settings-empty','没有找到相关设置');
  empty.setAttribute('role','status');
  const remove=command('删除伙伴',()=>askToDelete(profilePartner),'delete-link');
  remove.dataset.entry='remove';
  const more=command('更多设置',()=>{
    expanded=!expanded;
    filter();
    if(expanded && body.scrollHeight>body.clientHeight)body.scrollTop=more.offsetTop-body.offsetTop;
  },'show-more');
  more.dataset.entry='more';
  more.setAttribute('aria-controls',extra.id);
  more.append(make('i','key-arrow'));
  let expanded=Boolean(restore?.expanded);
  const position=key=>({query:settingsQuery.value,top:body.scrollTop,key,expanded});
  function visit(key,action,label) {
    const saved=position(key);
    if (typeof action==='string') {
      inspector.close();
      const query=saved.query;
      const identity=identityFor(profilePartner);
      let target=action;
      if (key==='address' && /关系/.test(query)) target='initialRelation';
      if (key==='role' && /动机/.test(query) && identity.drive) target='drive';
      if (key==='expression' && /分段|分条/.test(query)) target='segmentedReplies';
      if (key==='expression' && (identity.voice||identity.chatStyle)) {
        if (/说话|语气/.test(query)) target='voice';
        if (/聊天偏好/.test(query)) target='chatStyle';
      }
      openEditor(profilePartner,target,message=>{editor.close();openConfiguration(saved,message)},label);
      if ((key==='role'||key==='groupPersona') && /试聊|试答/.test(query)) get('try-role').click();
    } else {
      setSettingsBack(inspector,()=>openConfiguration(saved));
      if (key==='recent' && /续接|共享私聊/.test(saved.query)) openPrivateHistory(()=>openConfiguration(saved));
      else action();
      get('inspect-back').focus({preventScroll:true});
    }
  }
  function addEntry(parent,[key,label,action,aliases],icon) {
    const button=command('',()=>visit(key,action,label),icon?'setting-action':'setting-row');
    button.dataset.entry=key;
    if (icon) button.append(mark(icon));
    button.append(make('span','',label));
    const mind=profilePartner.mind;
    const count=key==='lore'?identityFor(profilePartner).lore?.length:
      key==='notes'?mind?.count:key==='life'?mind?.care:key==='habits'?mind?.habits:0;
    if (count) button.append(make('small','setting-count',String(count)));
    button.toggleAttribute('data-attention',Boolean(key==='life' && mind?.due && mind.policy!=='paused' && identityFor(profilePartner).enabled!==false));
    if (!icon) button.append(make('i','key-arrow'));
    let row=button;
    if (key==='memory'||key==='emotion'||key==='expression') {
      const save=async change=>{
        const saved=position(key);
        view.busy=body.inert=true;
        try {
          if (key==='expression') {
            await savePartner(view.partner,{segmentedReplies:change});
          } else {
            const previous=mind??(await portraits.host('mind',{id:view.partner.id,brief:true})).summary;
            if(!inSheet(view))return;
            const model=await portraits.host('change-mind',{id:view.partner.id,version:previous.version,brief:true,...change});
            localEpoch++;
            if (inSheet(view)) updateMind(view.partner,model);
          }
          if (!inSheet(view)) {invalidateRoster();return}
          body.inert=false;
          openConfiguration(saved);
          get(setting.id).focus({preventScroll:true});
        } catch (error) {
          invalidateRoster();
          if(inSheet(view)) mindError(error);
        } finally {
          view.busy=body.inert=false;
        }
      };
      const setting=key==='expression'
        ? settingSwitch('settings-segmentedReplies','分段回复',identityFor(view.partner).segmentedReplies===true,save)
        : mindSwitch(key,'settings',mind,save);
      row=stack('setting-switch',button);
      if(key==='expression') {
        const label=make('label','setting-inline','分段回复');
        label.title=get('segmented-hint').textContent;
        setting.setAttribute('aria-describedby','segmented-hint');
        label.append(setting);
        row.append(label);
      } else row.append(setting);
      if (key==='memory' && mind?.policy==='review') button.firstChild.append(make('small','subtle','旧版仍在记录'));
    }
    parent.append(row);
    return {row,button,terms:(label+' '+aliases).toLowerCase()};
  }
  function section(parent,[title,icon,entries]) {
    const group=make('section','settings-group');
    const heading=make('h3');
    heading.append(mark(icon),title);
    group.append(heading);
    parent.append(group);
    return {group,title,rows:entries.map(entry=>addEntry(group,entry))};
  }
  const primary=settingsGroups.map(group=>section(grid,group));
  const secondary=moreGroups.map(group=>section(moreGrid,group));
  const groups=[...primary,...secondary];
  const management=[
    addEntry(actions,['engine','Anima Brain',openEngine,'引擎 检查更新 运行环境'],'engine'),
  ];
  actions.append(remove);
  extra.append(moreGrid,actions);
  const rows=[...groups.flatMap(group=>group.rows),...management];
  function filter() {
    const query=settingsQuery.value.trim().toLowerCase();
    const direct=rows.some(item=>item.terms.includes(query));
    for (const {row,terms} of rows) row.hidden=!terms.includes(query);
    for (const {group,title,rows} of groups) {
      if (!direct && title.includes(query)) for (const item of rows) item.row.hidden=false;
      group.hidden=rows.every(item=>item.row.hidden);
    }
    grid.hidden=primary.every(item=>item.group.hidden);
    moreGrid.hidden=secondary.every(item=>item.group.hidden);
    remove.hidden=!'删除伙伴 移除'.includes(query);
    actions.hidden=remove.hidden && management.every(item=>item.row.hidden);
    more.hidden=Boolean(query);
    extra.hidden=query?moreGrid.hidden&&actions.hidden:!expanded;
    more.setAttribute('aria-expanded',String(!extra.hidden));
    empty.hidden=!grid.hidden || !extra.hidden;
    body.scrollTop=0;
  }
  settingsQuery.value=restore?.query||'';
  settingsQuery.oninput=filter;
  settingsQuery.onkeydown=event=>{
    if (event.key!=='Enter' || event.isComposing || event.keyCode===229) return;
    event.preventDefault();
    rows.find(item=>!item.row.closest('[hidden]'))?.button.click();
  };
  filter();
  // Keep the native dialog's initial focus out of the on-screen keyboard.
  settingsQuery.disabled=!matchMedia('(pointer:fine)').matches || Boolean(restore);
  inspectDialog('settings','伙伴设置',[grid,empty,more,extra]);
  settingsQuery.disabled=false;
  if (restore) {
    body.scrollTop=restore.top;
    const original=body.querySelector('[data-entry="'+restore.key+'"]');
    original?.focus({preventScroll:true});
    if (feedback) showFeedback(feedback,original);
  }
}

const dates=new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function turnTime(at) { return dates.format(new Date(at)); }

// Read excerpts only on explicit demand. Carousel navigation never reads a session.
async function loadRecentChat(partner,retry=false) {
  if(currentSheet?.mode==='continuity')clearSheet();
  if (!linked(partner)) {
    inspectDialog('recent','近期会话',[historyLink(partner),make('p','subtle','尚未开始会话。首次打开会话时，DSH 会在「同伴」工作区创建这位伙伴的专属会话。'),
      command('打开会话',()=>{inspector.close();openNativeConversation()},'primary')]);
    return;
  }
  let entry=recentChats.get(partner.id);
  if (!entry || (!entry.loading && (retry || Date.now()-entry.checked>=3000))) {
    entry={loading:true,checked:Date.now(),turns:entry?.turns || []};
    recentChats.set(partner.id,entry);
    showRecent(partner,entry);
    try {
      const {turns}=await portraits.host('recent',{id:partner.id});
      entry.turns=turns;
    } catch (error) { entry.error=error.message; }
    finally { entry.loading=false; }
    if (recentChats.get(partner.id)!==entry || profilePartner!==partner) return;
    if (entry.turns.length) summary('recent',turnTime(entry.turns[0].at));
    if (!inspector.open || inspector.dataset.sheet!=='recent') return;
  }
  showRecent(partner,entry);
}
function historyLink(partner) {
  const parent=get('inspect-back').backAction;
  const button=command('私聊续接',()=>openPrivateHistory(()=>{
    setSettingsBack(inspector,parent);
    loadRecentChat(partner);
  }),'text-action');
  button.id='show-continuity';
  button.append(mark('out'));
  const groups=command('自选小组',showRooms,'text-action');
  groups.id='custom-rooms';
  return stack('directory-heading',make('strong','','DSH 主会话'),groups,button);
}
function showRecent(partner,entry) {
  const items=[historyLink(partner)];
  if (entry.loading) items.push(make('p','subtle','正在读取最近记录…'));
  else if (entry.error) items.push(make('p','delete-status',entry.error),command('重新读取',()=>loadRecentChat(partner,true)));
  else if (!entry.turns.length) items.push(make('p','subtle','这段会话还没有文字记录。'));
  for (const turn of entry.turns) {
    const item=turnExcerpt(turn);
    if (turn.progress) {
      const p=turn.progress;
      item.append(make('small','subtle',['进度 '+p.completed+'/'+p.total,p.active||p.next||p.finished].filter(Boolean).join(' · ')));
    }
    items.push(item);
  }
  inspectDialog('recent','近期会话',items);
}
get('home-recent').onclick=()=>loadRecentChat(profilePartner);


function turnExcerpt(turn,label=privateChannelLabel(turn)) {
  const item=make('article','recent-turn');
  item.append(make('time','',(label?label+' · ':'')+turnTime(turn.at)),make('p','',turn.prompt));
  if(turn.reply)item.append(make('blockquote','',turn.reply));
  return item;
}
function openPrivateHistory(back) {
  const partner=profilePartner;
  function render({channels}) {
    const rows=stack('private-history',make('p','subtle',channels.length?
      '每个账号只保留最近 24 小时内的 4 轮摘录。清除不影响原会话，也不会关闭续接。':
      '尚未开启私聊续接。选择渠道，确认已绑定本人账号，再开启「与 DSH 私聊续接」。'));
    const {run}=directorySheet('continuity','私聊续接',[rows],back);
    if(!channels.length) {
      const choices=stack('channel-tabs');
      for(const [channel,name] of channelDirectory) choices.append(command(name,()=>{
        setSettingsBack(inspector,()=>openPrivateHistory(back),'返回私聊续接');
        openChannels(channel);
      },'choice'));
      rows.append(choices);
    }
    for(const {channel,version,turns} of channels) {
      const section=stack('private-history-channel');
      const confirm=stack('directory-footer',command('取消',()=>{confirm.hidden=true;clear.hidden=false}),
        command('确认清除',()=>void run({op:'clear',id:partner.id,channel,version},render),'danger-button'));
      confirm.hidden=true;
      const clear=command('清除摘录',()=>{confirm.hidden=false;clear.hidden=true},'text-action remove');
      clear.hidden=!turns.length;
      section.append(stack('directory-heading',make('strong','',channelNames[channel]),clear),confirm);
      if(!turns.length)section.append(make('p','subtle','暂无可续接的对话。'));
      for(const turn of turns)section.append(turnExcerpt(turn,channelNames[turn.source]));
      rows.append(section);
    }
  }
  directoryTask('continuity','私聊续接',{op:'list',id:partner.id},render,back);
}
