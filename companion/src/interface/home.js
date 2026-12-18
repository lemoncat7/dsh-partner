'use strict';

const marks = {
  dialogue:'M4 4h16v12H9l-5 4V4ZM8 8h8m-8 4h5',
  network:'M15 5a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM3 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0Zm12 7a3 3 0 1 0 6 0 3 3 0 0 0-6 0ZM8.6 10.5l6.8-4m-6.8 7 6.8 4',
  moon:'M20.8 14.4A9 9 0 0 1 9.6 3.2a9 9 0 1 0 11.2 11.2ZM17 3v6m-3-3h6',
  activity:'M3 12h4l3-8 4 16 3-8h4',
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
    return show('角色已暂停','查看角色开关',()=>openEditor(partner,'enabled'));
  if (m?.unreadLetters)
    return show('给你的留言',m.unreadLetters+' 条新留言，点开看看',()=>openMind('life','letters'));
  if (m?.activityUnread)
    return show('动态与关注',m.activityUnread+' 条新动态',()=>openMind('activity','history'));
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
    return show('人物设定','用一句话写下性格',()=>openEditor(partner,'roleText'));
  if (!identity.address && !identity.initialRelation)
    return show('专属关系','希望我怎么称呼你？',()=>openEditor(partner,'address'));
  const line=cleanExcerpt(identity.roleText).split(/[。！？]/u,1)[0] || legacyRole(partner);
  show('人物设定',line || '补充人物设定',()=>openEditor(partner,'roleText'));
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
  profile.toggleAttribute('data-letter',Boolean(enabled && (partner.mind?.unreadLetters || partner.mind?.activityUnread)));
  showMoment(partner,identity);
  const m=partner.mind;
  const memoryActive=enabled && m?.policy==='automatic';
  get('timeline-text').textContent=memoryActive?'按天回顾':enabled&&m?.policy==='review'?'旧版记录中':'记录已暂停';
  const care=m?.care?'，惦记着 '+m.care+' 件事':'';
  get('action-caption').textContent=m?.resting?'休息中':'作息与惦记';
  get('home-life').title='作息与惦记'+(m?.resting?'，休息中':'')+care;
  get('home-life').setAttribute('aria-label',get('home-life').title);
  get('home-life').toggleAttribute('data-due',Boolean(m?.due && enabled && m.policy!=='paused'));
  const activity=get('home-activity');
  activity.title='动态与关注'+(m?.activityUnread?'，'+m.activityUnread+' 条未读':'')+(m?.watchCount?'，关注 '+m.watchCount+' 项':'');
  activity.setAttribute('aria-label',activity.title);
  activity.toggleAttribute('data-due',Boolean(m?.activityUnread));
  summary('mood',!enabled||m?.enabled===false?'已暂停':m?.label || '平静');
  const lengthLabel=get('partner-length').querySelector('option[value="'+(identity.length||'adaptive')+'"]')?.textContent;
  summary('voice',[lengthLabel,(identity.chatStyleEnabled!==false&&identity.chatStyle)||identity.voice?'自定义':identity.narration===false?'无旁白':''].filter(Boolean).join(' · '));
  summary('memory',m?.pending?m.pending+' 条待确认':!enabled||!m||m.policy==='paused'?'已暂停':
    m.count?m.count+' 条记忆':memoryActive?'自动记录中':'旧版确认中');
  get('home-memory').toggleAttribute('data-new',Boolean(m?.pending));
  summary('persona',identity.roleText?'性格与经历':role || '补充性格与经历');
  summary('address',identity.address || '昵称与关系');
  summary('rooms','@ 选择伙伴');
  summary('recent',memoryActive?'最近 4 条':'回顾已有记录');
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

get('condition').onclick=()=>openEditor(profilePartner,'enabled');
get('home-persona').onclick=()=>openEditor(profilePartner,'roleText');
get('home-voice').onclick=()=>openEditor(profilePartner,'chatStyleEnabled');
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
function requestDismiss(dialog,leave) {
  leave??=(dialog===inspector&&currentSheet?.returnToDraft)||(()=>dialog.close());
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
// The panel catalog is intentionally narrower than the supported transports.
const channelDirectory=[
  ['qq','QQ','连接与归属 OneBot 本人 QQ 号 机器人 私聊与主会话 直连 私聊续接 回执 群聊与自主接话 群号 全群参与 本人每条 本人上下文 互相 @ 跟进追问 喊名字 表情与语音 音色 SnowLuma 能力授权 权限 QQ 空间 群管理 说说 最近操作 群相册 收藏表情 群聊自动选用收藏表情包 自动收藏和整理表情包 改标签 删除表情包 聊天互动 拍一拍 群资料 群公告 群文件 好友资料 BGE-small-zh BGE 模型 一键训练 接话训练 本地识别 下载模型 重新下载 恢复内置'],
  ['wechat','微信','扫码'],
];
const hasChannelTab=id=>channelDirectory.some(([key])=>key===id);
// Service tabs share the settings sheet but cannot be private recipients.
const serviceDirectory=[...channelDirectory,
  ['bilibili','B 站','B站 哔哩哔哩 Bilibili 扫码登录 热门 视频 动态 投稿 互动 收藏 旧伙伴权限'],
  ['tts','通用语音','TTS 语音服务 语音合成 试听 语音回复 BreezeBlue OpenAI 自定义 HTTP 音色覆盖 旧伙伴语音'],
];
const channelNames={dsh:'DSH',...Object.fromEntries(channelDirectory.map(([id,label])=>[id,label]))};
function turnLabel(turn) {
  if(!turn)return '';
  const channel=Object.hasOwn(channelNames,turn.channel)?channelNames[turn.channel]:'';
  if(turn.source==='group')return (channel?channel+' ':'')+'群聊 · 本人';
  if(channel)return channel+' 私聊';
  if(turn.source==='main')return '主会话';
  return turn.source==='direct'?'专属账号私聊':'';
}
function replyCategory(query){
  return Object.keys(habitKinds).find(key=>habitKinds[key][0]===query);
}
const settingsGroups=[
  ['角色设定','persona',[
    ['role','人物设定','roleText','角色试聊 试答 私聊试聊 群聊人设 群聊设定 群聊设置 公开性格 群里说话 群聊试聊 群聊试答 主动接话试聊 别名 小名 群聊喊名 身份与人格 人设 经历 动机 相处约定 行为准则 行为约定 长任务转后台 工具调用 生图 边界 规则 指令 背景设定 关键词 世界书 兴趣','性格、唤醒外号与行为约定'],
    ['address','专属关系','address','昵称 专属称呼 怎么称呼你 关系设定','你们的称呼与关系'],
    ['basic','名字与卡面','name','改名 立绘 上传 随机 个人介绍 本人参考照 专属账号 我的照片 我的参考照 参考图','形象类型与主页简介'],
    ['persona','角色开关','enabled','启用 暂停 角色设定','启用或暂停这个角色'],
  ]],
  ['交流与渠道','dialogue',[
    ['channels','消息渠道',()=>openChannels(matchedChannel()||'qq',settingsQuery.value),serviceDirectory.flat().join(' '),'QQ、微信、B 站与通用语音'],
    ['notifications','主动通知',()=>openMind('activity','notifications'),'主动消息 主动发送 通知渠道 通知方式 通知去向 主会话通知 留言同步 变动通知 变化通知 最近联系的私聊 最近私聊 指定私聊 QQ私聊 QQ 私聊 微信私聊 微信 私聊','留言和关注变化送到哪里'],
    ['expression','表达方式','chatStyleEnabled','自定义回复 回复配置 Brain 回复方式 怎么回复 如何回复 回复风格 聊天风格 表达习惯 说话方式 语气 聊天偏好 回复偏好 回复篇幅 回复长度 旁白','如何回应、对话示例与语气'],
    ['segmentedReplies','分段回复',null,'分条发送 消息分段','在消息渠道按段发送'],
  ]],
  ['主动与作息','moon',[
    ['activity','主动活动',()=>openMind('activity','settings'),'闲时自主活动 主动联系 私密留言 创作 闲置 浏览空间 QQ 空间 发表说说 点赞 评论 B 站 视频 搜索 热度 热门 热点 新闻 资料 项目 探索','留言、探索与平台互动'],
    ['watch','持续关注',()=>openMind('activity','watches'),'话题 关键词 GitHub Issue PR 评论 版本订阅 仓库 本地文件 QQ 空间 群公告 关注 置顶 结案 检查时间 检查间隔 由同伴决定','话题、文件、仓库与 QQ 更新'],
    ['activityLog','活动记录',()=>openMind('activity','history'),'动态与关注 近期动态 历史 已读 发送状态 通知记录','回看动态和关注进展'],
    ['life','作息与惦记',()=>openMind('life','routine'),'主动联系 留言 休息 叫醒 睡眠 时区','休息时间和心里惦记的事'],
  ]],
  ['情绪与记忆','memory',[
    ['emotion','情绪模拟',null,'情感模拟','随交流更新心情'],
    ['mood','此刻心情',()=>openMind('mood'),'好感度 亲密度','查看心情和亲密度'],
    ['memory','自动记忆',null,'记忆系统 自动记录','按天整理，可能计费'],
    ['journal','共同记忆',()=>openMind('journal'),'每日摘要 按天回顾','按日期回顾相处片段'],
  ]],
];
const moreGroups=[
  ['对话与回顾','dialogue',[
    ['recent','当前会话',()=>loadExcerpts('session'),'DSH 主会话 近期会话 共享私聊 续接 对话 聊天记录 进度 历史 自选小组'],
    ['timeline','记忆时间线',()=>openMind('timeline'),'记忆摘录 记忆时间轴 时间线 时间轴 总结 线索 回顾'],
  ]],
  ['记忆管理','memory',[
    ['notes','记忆条目',()=>openMind('memory'),'管理记忆 记在心上 待确认 审核 记忆提议'],
    ['habits','相处习惯',()=>openMind('habits'),'习惯 偏好 交流方式'],
  ]],
];
function matchedChannel() {
  const query=settingsQuery.value.trim().toLowerCase();
  return query && serviceDirectory.find(row=>row.join(' ').toLowerCase().includes(query))?.[0];
}
function editorTarget(key,field,query,identity) {
  if (key==='basic' && /本人|专属账号|照片|参考/.test(query)) return 'owner';
  if (key==='basic' && /简介|介绍/.test(query)) return 'description';
  if (key==='address' && /关系/.test(query)) return 'initialRelation';
  if (key==='role') {
    if (/唤醒|外号|别名|小名|喊名/.test(query)) return 'wakeAliases';
    if (/后台|长任务|工具|生图/.test(query)) return 'forceBackground';
    if (/动机/.test(query) && identity.drive) return 'drive';
    if (/背景|关键词|世界书|兴趣/.test(query)) return 'lore';
    if (/边界/.test(query) && identity.boundary) return 'boundary';
    if (/约定|准则|边界|规则|指令/.test(query)) return 'instructions';
  }
  if (key==='expression') {
    if (/说话|语气/.test(query) && identity.voice) return 'voice';
    if (/说话|语气|偏好|习惯|风格|回复方式|怎么回复|如何回复/.test(query)) return 'chatStyle';
    if (/旁白/.test(query)) return 'narration';
    if (/长度|篇幅/.test(query)) return 'length';
  }
  return field;
}
function openConfiguration(restore,feedback) {
  clearSheet();
  const returnToActivity=restore?.returnToActivity;
  setSettingsBack(inspector,returnToActivity,'返回动态与关注');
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
  const more=command('',()=>{
    expanded=!expanded;
    filter();
  },'show-more');
  more.dataset.entry='more';
  more.setAttribute('aria-controls',extra.id);
  const moreLabel=make('span');
  more.append(moreLabel,make('i','key-arrow'));
  let expanded=Boolean(restore?.expanded);
  const position=key=>({query:settingsQuery.value,top:body.scrollTop,key,expanded,returnToActivity});
  function visit(key,action) {
    const saved=position(key);
    const category=key==='expression' && replyCategory(saved.query.trim());
    if(category){
      setSettingsBack(inspector,()=>openConfiguration(saved));
      void openMind('habits',undefined,category);
      return;
    }
    if (typeof action==='string') {
      inspector.close();
      const target=editorTarget(key,action,saved.query,identityFor(profilePartner));
      openEditor(profilePartner,target,message=>{editor.close();openConfiguration(saved,message)});
      if (key==='role' && /试聊|试答/.test(saved.query)) {
        openTrial(saved.query.includes('接话')?'ambient':saved.query.includes('群')?'group':'direct');
      }
    } else {
      setSettingsBack(inspector,()=>openConfiguration(saved));
      if (key==='recent' && /续接|共享私聊/.test(saved.query)) openPrivateHistory(()=>openConfiguration(saved));
      else action();
      get('inspect-back').focus({preventScroll:true});
    }
  }
  function addEntry(parent,[key,label,action,aliases,hint],icon) {
    const mind=view.partner.mind;
    const text=make('span','setting-label',label);
    if (hint) text.append(make('small','subtle',hint));
    const categories=key==='expression'?Object.values(habitKinds).map(([label])=>label):[];
    const terms=[label,aliases,hint,...categories].join(' ').toLowerCase();
    if (action) {
      const button=command('',()=>visit(key,action),icon?'setting-action':'setting-row');
      button.dataset.entry=key;
      if (icon) button.append(mark(icon));
      button.append(text);
      const count=key==='notes'?mind?.count:key==='habits'?mind?.habits:key==='watch'?mind?.watchCount:key==='activityLog'?mind?.activityUnread:0;
      if (count) button.append(make('small','setting-count',String(count)));
      if (!icon) button.append(make('i','key-arrow'));
      parent.append(button);
      return {row:button,button,terms};
    }
    const save=async change=>{
      const saved=position(key);
      view.busy=body.inert=true;
      try {
        if (key==='segmentedReplies') {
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
    const setting=key==='segmentedReplies'
      ? settingSwitch('settings-'+key,label,identityFor(view.partner).segmentedReplies===true,save)
      : mindSwitch(key,'settings',mind,save);
    const row=make('label','setting-switch');
    row.dataset.entry=key;
    if (key==='memory' && mind?.policy==='review') text.lastChild.textContent='旧版仍在记录，需确认';
    text.lastChild.id=setting.id+'-hint';
    setting.setAttribute('aria-label',label);
    setting.setAttribute('aria-describedby',text.lastChild.id);
    row.append(text,setting);
    parent.append(row);
    return {row,button:setting,terms};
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
    for (const {row,terms} of rows) row.hidden=!terms.includes(query);
    for (const {group,title,rows} of groups) {
      if (query && title.includes(query)) for (const item of rows) item.row.hidden=false;
      group.hidden=rows.every(item=>item.row.hidden);
    }
    grid.hidden=query?primary.every(item=>item.group.hidden):expanded;
    moreGrid.hidden=secondary.every(item=>item.group.hidden);
    remove.hidden=!'删除伙伴 移除'.includes(query);
    actions.hidden=remove.hidden && management.every(item=>item.row.hidden);
    more.hidden=Boolean(query);
    extra.hidden=query?moreGrid.hidden&&actions.hidden:!expanded;
    moreLabel.textContent=expanded?'返回常用设置':'记录与维护';
    more.setAttribute('aria-expanded',String(!extra.hidden));
    empty.hidden=!grid.hidden || !extra.hidden;
    body.scrollTop=0;
  }
  settingsQuery.value=restore?.query||'';
  settingsQuery.oninput=filter;
  settingsQuery.onkeydown=event=>{
    if (event.key!=='Enter' || event.isComposing || event.keyCode===229) return;
    event.preventDefault();
    const first=rows.find(item=>!item.row.closest('[hidden]'))?.button;
    // Enter in search must not change a preference.
    if (first?.type==='checkbox') first.focus();
    else first?.click();
  };
  filter();
  // Keep the native dialog's initial focus out of the on-screen keyboard.
  settingsQuery.disabled=!matchMedia('(pointer:fine)').matches || Boolean(restore);
  inspectDialog('settings','伙伴设置',[grid,empty,extra,more]);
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

// Read only when opened. A fresh view also drops excerpts hidden by a correction
// or deletion in the timeline. Never fall back to a DSH transcript for memory.
async function loadExcerpts(mode) {
  const partner=profilePartner;
  const session=mode==='session';
  const view=currentSheet={partner,mode};
  const openSession=()=>command('打开会话',()=>{inspector.close();openNativeConversation()},'primary');
  const loading=make('p','subtle',session?'正在读取当前会话…':'正在读取记忆摘录…');
  const header=session?sessionLinks():timelineLink(()=>{
    setSettingsBack(inspector,async()=>{
      setSettingsBack(inspector);
      await loadExcerpts('recent');
      if(inspector.dataset.sheet==='recent')inspector.querySelector('[data-op=timeline]')?.focus({preventScroll:true});
    },'返回记忆摘录');
    void openMind('timeline');
  });
  inspectDialog(mode,session?'当前会话':'记忆摘录',[header,loading]);
  const retry=()=>loadExcerpts(mode);
  try {
    const {available,turns}=session?await portraits.host('session',{id:partner.id}):await portraits.host('recent',{id:partner.id});
    if(!inSheet(view))return;
    const items=[];
    if(!session) {
      if(!available) {
        loading.replaceWith(make('p','subtle','Anima Brain 暂不可用，请检查引擎状态。'),command('重新读取',retry));
        return;
      }
      items.push(make('p','subtle','来自 Anima Brain，归档会话后仍可回顾。群聊只显示你的发言。'));
      if(!turns.length)items.push(make('p','subtle','还没有保存的摘录。'));
    } else if(!turns.length) {
      items.push(make('p','subtle',nativeLinks.includes(partner.id)?'当前会话还没有文字记录。':'尚未开始会话。首次打开时，DSH 会创建这位伙伴的专属会话。'),
        openSession());
    }
    for (const turn of turns.slice(0,4)) {
      const item=turnExcerpt(turn);
      if (session && turn.progress) {
        const p=turn.progress;
        item.append(make('small','subtle',['进度 '+p.completed+'/'+p.total,p.active||p.next||p.finished].filter(Boolean).join(' · ')));
      }
      items.push(item);
    }
    loading.replaceWith(...items);
  } catch(error) {
    if(!inSheet(view))return;
    const actions=stack('note-actions',command('重新读取',retry));
    if(session)actions.append(openSession());
    loading.replaceWith(make('p','delete-status',error.message),actions);
  }
}
function sessionLinks() {
  const parent=get('inspect-back').backAction;
  const back=()=>{
    setSettingsBack(inspector,parent);
    void loadExcerpts('session');
  };
  const button=command('私聊续接',()=>openPrivateHistory(back),'text-action');
  button.id='show-continuity';
  button.append(mark('out'));
  const groups=command('自选小组',()=>showRooms(back),'text-action');
  groups.id='custom-rooms';
  return stack('directory-heading',make('strong','','DSH 主会话'),groups,button);
}
get('home-recent').onclick=()=>loadExcerpts('recent');

function turnExcerpt(turn,label=turnLabel(turn)) {
  const item=make('article','recent-turn');
  item.append(make('time','',(label?label+' · ':'')+turnTime(turn.at)),make('p','',turn.prompt));
  if(excerptReply(turn))item.append(make('blockquote','',turn.reply));
  return item;
}
function openPrivateHistory(back) {
  const partner=profilePartner;
  function render(data) {
    const channels=data.channels.filter(item=>hasChannelTab(item.channel));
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
