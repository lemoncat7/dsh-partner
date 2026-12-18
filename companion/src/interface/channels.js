'use strict';

// The textarea is the single editable list. A directory may omit manually
// entered or previously authorised groups, so only toggle the chosen ID.
function qqGroupPicker(input,groupIds,load,render) {
  const search=make('input');
  search.type='search';
  search.placeholder='搜索群名或群号';
  search.setAttribute('aria-label',search.placeholder);
  search.autocomplete='off';
  search.maxLength=80;
  const status=make('p','subtle');
  status.setAttribute('role','status');
  const rows=stack('channel-joined-list');
  const panel=stack('channel-joined',search,status,rows);
  panel.hidden=true;
  panel.id='channel-joined';
  const trigger=command('从已加入的群选择',open,'text-action');
  trigger.dataset.op='groups';
  trigger.setAttribute('aria-controls',panel.id);
  trigger.setAttribute('aria-expanded','false');
  input.before(stack('channel-group-heading',input.previousElementSibling,trigger),panel);
  const names=new Map();
  let revision=0,truncated=false,count=0;
  async function open() {
    const version=++revision;
    panel.hidden=!panel.hidden;
    trigger.setAttribute('aria-expanded',String(!panel.hidden));
    trigger.textContent=panel.hidden?'从已加入的群选择':'收起群列表';
    rows.replaceChildren();
    if(panel.hidden)return;
    search.value='';
    search.hidden=true;
    status.textContent='正在读取机器人已加入的群…';
    names.clear();
    render();
    try {
      const result=await load();
      if(!panel.isConnected || version!==revision)return;
      for(const {id,name} of result.groups)names.set(id,name);
      truncated=result.truncated;
      search.hidden=!names.size;
      filter();
      render();
      if(document.activeElement===trigger && names.size)search.focus({preventScroll:true});
    } catch(error) {
      if(!panel.isConnected || version!==revision)return;
      status.textContent=error.message||'读取失败，可手动填写群号。';
      rows.replaceChildren(command('重新读取',()=>{panel.hidden=true;void open()},'text-action'));
    }
  }
  function sync() {
    if(panel.hidden || !names.size)return;
    const selected=new Set(groupIds());
    for(const box of rows.querySelectorAll('input')) {
      box.checked=selected.has(box.value);
      box.disabled=!box.checked && selected.size>=100;
    }
    status.textContent=(count?'找到 '+count+' 个群':'没有匹配的群')+' · 已选 '+selected.size+' / 100'+
      (truncated?' · 仅列出前 1000 个群':'');
  }
  function filter() {
    const query=search.value.trim().toLowerCase();
    const matches=[...names].filter(([id,name])=>!query || id.includes(query) || name.toLowerCase().includes(query));
    count=matches.length;
    rows.replaceChildren();
    rows.scrollTop=0;
    let index=0;
    function more() {
      const batch=matches.slice(index,index+30);
      for(const [id,name] of batch) {
        const box=make('input');
        box.type='checkbox';
        box.value=id;
        box.onchange=()=>{
          const ids=new Set(groupIds());
          if(!box.checked)ids.delete(id);
          else if(ids.size<100)ids.add(id);
          input.value=[...ids].join('\n');
          render();
        };
        const row=make('label');
        row.append(box,make('span','',name||'未命名群'),make('small','',id));
        rows.append(row);
      }
      index+=batch.length;
      if(index<count) rows.append(next);
      else next.remove();
      sync();
    }
    const next=command('显示更多群',more,'text-action');
    more();
    if(!names.size)status.textContent='机器人还没有加入群。';
  }
  search.oninput=filter;
  return {sync,names};
}

// Permissions travel with the QQ policy. Browsing a category or searching
// never calls SnowLuma. Only the history button asks the host for records.
function qqCapabilities({root,catalog,connection,writable,readHistory,voice,openMedia,rebinding,initialCategory}) {
  const effects={read:'只读',write:'修改',destructive:'高风险'};
  const titles={
    get_qzone_feeds:'读取好友空间动态',get_qzone_msg_list:'读取空间说说列表',
    get_login_info:'获取机器人账号资料',get_group_album_list:'获取群相册列表',
    get_group_album_media_list:'获取群相册内容',upload_image_to_qun_album:'上传图片到群相册',
    set_group_album_media_like:'给群相册内容点赞',cancel_group_album_media_like:'取消群相册点赞',
    do_group_album_comment:'评论群相册内容',
  };
  const title=a=>titles[a.id]||a.title;
  const names=new Map(catalog.actions.map(a=>[a.id,title(a)]));
  const enabled=new Set(connection?.enabledActions||[]);
  const master=directorySwitch('允许调用 QQ 能力','主会话和本人在 QQ 直连私聊、群会话中的请求可使用已选操作。自动发说说、点赞或评论还需在「主动活动」中开启。',!!connection?.autonomousActions);
  master.input.id='channel-autonomousActions';
  master.input.disabled=!writable;
  const visibility=make('select');
  visibility.id='channel-qzoneVisibility';
  visibility.disabled=!writable;
  for(const [key,text] of Object.entries(qqVisibilityTitles))visibility.add(new Option(text,key));
  visibility.value=String(connection?.qzoneVisibility??4);
  const scope=make('label','','发表说说的可见范围');
  scope.htmlFor=visibility.id;
  const privacy=stack('qq-scope',scope,visibility);
  const tone=make('p','subtle');
  const mediaLink=stack('channel-group-heading');
  const search=directoryField('搜索 SnowLuma 能力','',80);
  search.id='qq-action-search';
  search.type='search';
  search.placeholder='搜索操作或接口名';
  const history=mindButton('最近操作','qq-history',loadHistory);
  history.disabled=!connection;
  const chosen=mindButton('','qq-chosen',()=>browse('chosen'));
  const tools=stack('qq-tools',search,chosen,history);
  const categories=stack('qq-categories');
  const purposes=[
    ['会话操作',['interact','history','voice','files']],
    ['账号与空间',['profile','space','stickers']],
    ['群组管理',['groups','notices','albums','moderation']],
  ];
  const list=stack('qq-action-list');
  const log=stack('qq-history');
  const back=mindButton('全部分类','qq-categories',()=>browse(''));
  back.prepend(make('i','key-arrow'));
  const heading=stack('channel-header qq-section',back,make('strong'));
  const info=make('p','subtle');
  const hint=make('p','subtle qq-capability-hint');
  hint.setAttribute('role','status');
  const panes=stack('qq-capability-panes',master.label,hint,tools,categories,heading,info,privacy,mediaLink,list,log);
  const warning=make('p','channel-warning','正在更换连接地址或本人 QQ。保存后会清除原有的操作授权，请再为新连接选择。');
  root.append(warning,panes);
  const sections=new Map();
  for(const item of catalog.categories) {
    const actions=catalog.actions.filter(a=>a.category===item.id);
    if(!actions.length)continue;
    const entry=command('',()=>browse(item.id),'qq-category');
    entry.dataset.qqCategory=item.id;
    entry.title=item.description;
    const counter=make('small');
    entry.append(make('span','',item.title),counter,make('i','key-arrow'));
    sections.set(item.id,{...item,entry,counter,actions});
  }
  const remaining=new Set(sections.keys());
  for(const [title,ids] of [...purposes,['其他',remaining]]) {
    const entries=[...ids].filter(id=>remaining.delete(id)).map(id=>sections.get(id).entry);
    if(entries.length)categories.append(make('h3','',title),stack('qq-purpose',...entries));
  }
  const rows=catalog.actions.map(action=>{
    const effect=action.effect==='destructive'&&action.title.includes('删除')?'删除':effects[action.effect];
    const text=title(action);
    const {label,input}=directorySwitch(text,'',enabled.has(action.id));
    label.querySelector('small').remove();
    label.className='enable-role qq-action';
    label.dataset.effect=action.effect;
    label.title=action.id;
    label.insertBefore(make('small','',effect),input);
    input.disabled=!writable;
    input.name='enabledActions';
    input.value=action.id;
    input.setAttribute('aria-label',text+' · '+effect);
    input.oninput=()=>{
      if(input.checked)enabled.add(action.id);
      else enabled.delete(action.id);
      updateCount();
      if(mode==='chosen')filter();
    };
    list.append(label);
    const keys=[action.id,text,action.title,effect,sections.get(action.category)?.title].join(' ').toLowerCase();
    return {label,action,keys};
  });
  let mode='';
  function updateCount() {
    chosen.textContent='已选 '+enabled.size;
    for(const {entry,counter,actions} of sections.values()) {
      const count=actions.filter(a=>enabled.has(a.id)).length;
      counter.textContent=count+'/'+actions.length;
      entry.toggleAttribute('data-selected',count>0);
    }
    hint.textContent=!master.input.checked?'总开关关闭时可预选操作，已保存的选项会保留。':
      !enabled.size?'请按分类选择允许伙伴调用的操作。':!connection?.enabled?'启用 QQ 连接后，伙伴才能调用已选操作。':
      '群相关操作仅限已接入的群，实际权限取决于机器人账号。';
  }
  master.input.oninput=updateCount;
  function filter() {
    const term=search.value.trim().toLowerCase();
    const selected=sections.get(mode);
    const listing=mode!=='' && mode!=='recent';
    categories.hidden=mode!=='';
    heading.hidden=!mode;
    list.hidden=!listing;
    log.hidden=mode!=='recent';
    privacy.hidden=mode!=='space';
    mediaLink.hidden=mode!=='voice' && mode!=='stickers';
    if(mode==='voice') mediaLink.replaceChildren(tone,mindButton('设置音色','qq-voice-settings',openMedia));
    if(mode==='stickers') mediaLink.replaceChildren(make('p','subtle','群聊自动选图还需单独开启。'),mindButton('设置表情包','qq-sticker-settings',openMedia));
    chosen.setAttribute('aria-pressed',String(mode==='chosen'));
    history.setAttribute('aria-pressed',String(mode==='recent'));
    let count=0;
    for(const {action,label,keys} of rows) {
      const visible=listing && (mode==='chosen'?enabled.has(action.id):mode==='results'?keys.includes(term):action.category===mode);
      label.hidden=!visible;
      if(visible)count++;
    }
    heading.lastChild.textContent=selected?.title||(mode==='recent'?'最近操作':mode==='chosen'?'已选操作':'搜索结果 · '+count);
    const usage={space:'浏览可选好友动态或说说列表。点赞、评论需同时授权读取好友空间动态和对应操作。发说说需勾选「发表说说」。',notices:'持续关注群公告只需「获取群公告」权限，群号从已接入的群里选择。'};
    info.textContent=usage[mode]||selected?.description||(listing && !count?(mode==='chosen'?'还没有选中操作。':'没有找到相关操作。'):'');
    info.hidden=!info.textContent;
    list.scrollTop=0;
  }
  function browse(key) {
    mode=key;
    search.value='';
    filter();
    if(!key)categories.querySelector('button')?.focus({preventScroll:true});
  }
  search.oninput=event=>{
    event.stopPropagation();
    mode=search.value.trim()?'results':'';
    filter();
  };
  async function loadHistory() {
    browse('recent');
    history.disabled=true;
    log.replaceChildren(make('p','subtle','正在读取…'));
    try {
      const {items}=await readHistory();
      if(!root.isConnected)return;
      const labels={pending:'等待确认',confirmed:'已确认',unknown:'结果未知',failed:'失败'};
      const rows=items.map(({action,at,status})=>{
        const row=stack('qq-history-item',make('span','',names.get(action)||action),make('small','',labels[status]),make('time','',turnTime(at)));
        row.dataset.result=status;
        return row;
      });
      log.replaceChildren(...(rows.length?rows:[make('p','subtle','还没有操作记录。')]));
    } catch(error) {
      if(root.isConnected)log.replaceChildren(make('p','channel-warning',error.message||'读取失败，请再试一次。'));
    } finally {
      history.disabled=false;
    }
  }
  updateCount();
  if(initialCategory && sections.has(initialCategory))browse(initialCategory);
  else filter();
  return {
    browse,
    allows:id=>!rebinding() && master.input.checked && enabled.has(id),
    sync() {
      const changed=rebinding();
      panes.hidden=changed;
      warning.hidden=!changed;
      tone.textContent='默认音色与「表情与语音」共用。'+(voice.value.trim()?'当前为 '+voice.value.trim()+'。':'尚未设置。');
      return changed?'更换账号后重新选择':(master.input.checked?'总开关已开':'总开关已关')+' · 已选 '+enabled.size+' / '+names.size+' 项';
    },
    settings() {
      return rebinding()?{autonomousActions:false,enabledActions:[],qzoneVisibility:4}:
        {autonomousActions:master.input.checked,enabledActions:[...enabled].sort(),qzoneVisibility:Number(visibility.value)};
    },
  };
}

function qqDestination(query) {
  if(/表情包|自动收藏|整理表情|改标签|删除表情/.test(query))return 'media';
  if(/snow|能力|权限|授权|空间|群管理|说说|最近操作|群相册|收藏表情|聊天互动|拍一拍|群资料|群公告|群文件|好友资料/i.test(query))return 'capabilities';
  if(/表情|语音|音色/.test(query))return 'media';
  if(/群|接话|追问|喊名|@|BGE|训练|识别|下载|模型|恢复内置/i.test(query))return 'groups';
  if(/私聊|主会话|直连|回执|续接/.test(query))return 'direct';
  if(/连接|归属|OneBot|本人 QQ|机器人/i.test(query))return 'account';
  return 'overview';
}

// Model actions are independent of the QQ connection draft. Update only
// this section, including when an in-flight task outlives its original view.
function qqAttentionPanel({view,groups,refresh,state,readQQ}) {
  const title=stack('qq-model-title',make('strong','','BGE-small-zh v1.5'),make('small','','模型包 1.0.0'));
  const status=make('span','qq-model-status');
  const info=make('small','qq-model-info');
  const notice=make('p','qq-model-notice');
  notice.setAttribute('role','status');
  const download=mindButton('下载模型','download-attention',()=>installed()?ask(download):update(download.dataset.op),'outline');
  const train=mindButton('一键训练','train-attention',()=>update(train.dataset.op),'outline');
  const reset=mindButton('恢复内置','reset-attention',()=>ask(reset));
  const cancel=mindButton('取消','cancel-attention',()=>ask(null),'outline');
  const confirm=mindButton('','confirm-attention',()=>update(confirming.dataset.op),'primary');
  const actions=stack('qq-model-actions',download,train,cancel,confirm);
  const panel=stack('qq-attention',title,stack('qq-model-current',status,reset),info,notice,actions);
  panel.id='channel-attention';
  groups.append(panel);
  let timer,pending=false,confirming=null,error='';
  const installed=()=>state.attention.installed || state.attention.phase==='ready';
  const working=()=>state.attention.busy || ['preparing','starting'].includes(state.attention.phase);
  const visible=()=>!groups.hidden && panel.isConnected && inSheet(view);
  function pause() {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange',schedule);
  }
  function schedule() {
    pause();
    if(!visible() || pending || !working() || error)return;
    document.addEventListener('visibilitychange',schedule);
    if(!document.hidden)timer=setTimeout(()=>update('list'),3000);
  }
  function ask(target) {
    const focus=target?cancel:confirming;
    confirming=target;
    error='';
    render();
    focus?.focus({preventScroll:true});
  }
  function render() {
    const {phase,message,busy,trained,notice:note}=state.attention;
    panel.dataset.phase=phase;
    panel.toggleAttribute('data-working',!!working());
    status.textContent=busy==='train'?'正在训练接话判断…':busy==='download'?'正在下载模型…':
      phase==='idle'?(installed()?'已下载 · 按需启用':'尚未下载'):message;
    download.textContent=installed()?'重新下载':'下载模型';
    reset.hidden=!trained || !!confirming;
    download.hidden=train.hidden=!!confirming;
    confirm.hidden=cancel.hidden=!confirming;
    for(const button of [download,train,reset,confirm])button.disabled=pending || !!working();
    refresh.disabled=pending && visible();
    info.textContent=trained?
      turnTime(trained.at)+' · 样本 '+trained.samples+' · 验证命中 '+trained.correct+'/'+trained.total:
      '用公开人设和内置例句训练接话判断，不读取聊天记录。';
    const hint=confirming===reset?'将清除这位同伴的训练结果，恢复内置判断。':
      confirming===download?'将重新下载共享模型和运行库，可能消耗较多流量。':
      trained?.stale?'人设已变，已恢复内置判断。重新训练即可适配。':
      !installed() && !working()?'首次训练会下载模型（约 24.5 MB）和运行库。':'';
    confirm.textContent=confirming===reset?'确认恢复':'确认下载';
    notice.textContent=error || (confirming || trained?.stale?hint:[note,hint].filter(Boolean).join(' '));
    notice.hidden=!notice.textContent;
    notice.toggleAttribute('data-warning',Boolean(error || confirming || trained?.stale || phase==='error'));
    schedule();
  }
  async function update(op) {
    if(!visible() || pending || (op!=='list' && working()))return;
    confirming=null;
    error='';
    pending=true;
    render();
    try {
      const data=op==='list'?await portraits.host('channels',{id:view.partner.id,op}):await readQQ(op);
      if(!data.attention)throw Error('模型状态暂不可用，请刷新状态。');
      state.attention=data.attention;
    } catch(e) {
      error=e.message||'请求失败，请刷新状态。';
    } finally {
      pending=false;
      if(panel.isConnected && inSheet(view))render();
    }
  }
  const refreshAll=refresh.onclick;
  refresh.onclick=()=>visible() && (hasDraft(inspector)||working()||error||confirming)?update('list'):refreshAll();
  view.cancel=pause;
  return ()=>{
    confirming=null;
    render();
  };
}

function openChannels(channel,query='') {
  if(!serviceDirectory.some(([key])=>key===channel))channel='qq';
  let page=qqDestination(query);
  let initialCategory=/空间|说说/.test(query)?'space':/群公告/.test(query)?'notices':'';
  let state,connection,login;
  const view=currentSheet={partner:profilePartner,mode:'channels'};
  const root=stack('channel-panel');
  const feedback=make('p','channel-feedback');
  feedback.setAttribute('role','status');
  root.append(feedback);
  const button=(op,label,fn,style='outline')=>mindButton(label,op,fn,style);
  const summary={stopped:'已停用',starting:'连接中',running:'已启用',error:'连接异常'};
  const notices={save:'配置已保存，启用后才会接收消息。',policy:'QQ 设置已保存。',enable:'已启用，请刷新查看连接状态。',
    disable:'连接已停用。',remove:'已移除此渠道的连接。',bind:'已确认你的微信账号。'};
  inspectDialog('channels','消息渠道',[root]);

  function notify(text,error=false) {
    feedback.classList.toggle('delete-status',error);
    feedback.textContent=text;
    if(text)feedback.scrollIntoView({block:'nearest'});
  }
  async function request(op,fields={},anchor) {
    if(!inSheet(view)||root.inert)return;
    const active=document.activeElement;
    view.busy=op!=='list' && op!=='test';
    root.inert=true;
    if(op==='policy')anchor.prepend(feedback);
    else if(anchor)anchor.after(feedback);
    notify(op==='list'?'正在读取渠道状态…':op==='test'?'正在核对机器人账号…':'正在处理…');
    try {
      const data=await portraits.host('channels',{id:view.partner.id,op,
        ...(op!=='list'&&{channel,version:connection?.version||0}),...fields});
      if(!inSheet(view))return;
      if(op==='test') {
        notify('连接成功 · 机器人账号 '+data.accountId+'。测试不会保存修改。');
        return;
      }
      if(op==='qr') {
        login=data;
        render();
        get('channel-qr').scrollIntoView({block:'nearest'});
        return;
      }
      if(op==='scan' && data.phase!=='confirmed') {
        if(data.phase==='expired') {
          login=undefined;
          render();
          notify('二维码已过期，请重新获取。',true);
        } else notify(data.phase==='scanned'?'请在手机上确认登录，再查一次结果。':'等待扫码，请扫码确认后再试。');
        return;
      }
      state={...data,qqCatalog:data.qqCatalog??state?.qqCatalog};
      login=undefined;
      render(op==='policy');
      notify(op==='policy' && !connection.enabled?'QQ 设置已保存，连接仍停用。':op==='scan'?'登录成功。请启用微信，再用自己的微信发一条消息来绑定。':
        op==='native'?(connection.nativeDirect?'已直连主会话，从下一条本人私聊开始生效。':'已切回独立文字回复，主会话历史保留。'):
        op==='share'?(connection.shareDirect?'已开启私聊续接。':'已关闭私聊续接，并清除这个账号的续接摘录。'):notices[op]||'');
    } catch(error) {
      if(!inSheet(view))return;
      notify(error.message||'渠道请求失败，请重试。',true);
      if(!state && !root.querySelector('button'))root.append(button('refresh','重新读取',()=>request('list')));
    } finally {
      view.busy=false;
      root.inert=false;
      if(inSheet(view) && !discard.open) {
        const focus=active.isConnected?active:root.querySelector(op==='native'?'#channel-nativeDirect':op==='share'?'.channel-continuity input':
          op==='policy'?'[data-op=policy]':'[aria-pressed=true]');
        focus?.focus({preventScroll:true});
      }
    }
  }
  function discardAndRequest(op,fields) {
    requestDismiss(inspector,()=>{
      login=undefined;
      render();
      void request(op,fields,op==='native'?root.querySelector('.channel-native'):op==='share'?root.querySelector('.channel-continuity'):null);
    });
  }
  function directOptions(target=root) {
    const enabled=!!connection?.nativeDirect;
    const delivery=channel==='wechat'?'微信私聊可直接发图片、视频和文件，也能收到本轮生成的图片和明确引用的新文件。':channel==='qq'?'QQ 私聊可发图片、视频和文件，也能收到本轮生成的图片。其他成品请在 DSH 查看。表情和语音按 QQ 设置处理。':'此渠道仅回传最终文字。';
    const offline=!state.available || connection?.status!=='running' || !connection.allowDirect || !connection.senderId;
    function option(key,style,title,description) {
      const input=make('input');
      input.type='checkbox';
      input.id='channel-'+key;
      input.checked=!!connection?.[key];
      input.disabled=!input.checked && offline;
      input.setAttribute('role','switch');
      const label=make('label','enable-role',title);
      label.append(input);
      const hint=make('p','subtle',description);
      hint.id=style+'-hint';
      input.setAttribute('aria-describedby',hint.id);
      return [stack(style,label,hint),input];
    }
    const [section,toggle]=option('nativeDirect','channel-native','直连 DSH 主会话',enabled?
      '本人私聊沿用主会话的上下文、模型、技能和工具审批，DSH 保存完整会话。'+delivery:
      offline?(channel==='qq'?'允许本人私聊并启用连接后，可单独授权。授权前不会同步到主会话。':'连接正常后，刷新状态即可设置直连。'):'私聊会像在 DSH 中一样，一问一答显示在这位伙伴的主会话里。');
    const options=stack('channel-direct-options',section);
    target.append(options);
    if(enabled) {
      toggle.onchange=()=>{
        toggle.checked=true;
        discardAndRequest('native',{nativeDirect:false});
      };
      return;
    }
    const cancel=button('cancel-native','取消',()=>{
      confirm.hidden=true;
      toggle.focus({preventScroll:true});
    });
    const confirm=stack('channel-native-confirm',
      make('strong','','仅授权本人私聊 · '+(connection?.senderId||'')),
      make('p','','新消息将进入这位伙伴的 DSH 主会话，沿用完整上下文、模型、技能、工具及审批规则。首次使用时自动创建会话。'),
      make('p','','即使暂停记忆，DSH 仍会保留会话历史。'+delivery+'群聊不受影响。'),
      ...(connection?.shareDirect?[make('p','','原有私聊续接会关闭，已有续接摘录会清除。')]:[]),
      stack('channel-actions',cancel,button('confirm-native','确认直连',()=>discardAndRequest('native',{nativeDirect:true}),'primary')));
    confirm.hidden=true;
    section.append(confirm);
    toggle.onchange=()=>{
      toggle.checked=false;
      confirm.hidden=!confirm.hidden;
      if(!confirm.hidden) {
        cancel.focus({preventScroll:true});
        confirm.scrollIntoView({block:'nearest'});
      }
    };
    const share=!!connection?.shareDirect;
    const [continuity,sharing]=option('shareDirect','channel-continuity','与 DSH 私聊续接',
      '仅此账号与主会话共享最近 4 轮摘录，最长 24 小时。关闭续接、停用连接或暂停记忆时清除。');
    sharing.onchange=()=>{
      sharing.checked=share;
      discardAndRequest('share',{shareDirect:!share});
    };
    if(share)continuity.append(button('history','查看与清除',()=>requestDismiss(inspector,()=>{
      const back=get('inspect-back').backAction;
      openPrivateHistory(()=>{
        setSettingsBack(inspector,back);
        openChannels(channel,channel==='qq'?'私聊':'');
      });
    }),'text-action'));
    options.append(continuity);
  }
  function render(afterPolicy=false) {
    view.cancel?.();
    view.cancel=undefined;
    const scrollTop=afterPolicy?get('inspect-body').scrollTop:0;
    const groupScroll=afterPolicy?root.querySelector('.channel-group-options')?.scrollTop:0;
    connection=state.channels.find(c=>c.channel===channel);
    drafts.delete(inspector);
    const tabs=stack('channel-tabs');
    for(const [key,name] of serviceDirectory) {
      const tab=command(name,()=>{
        if(key!==channel)requestDismiss(inspector,()=>{
          login=undefined;
          channel=key;page='overview';
          render();
          root.querySelector('[aria-pressed=true]').focus({preventScroll:true});
        });
      },'choice');
      tab.dataset.channel=key;
      const saved=state.channels.find(c=>c.channel===key);
      if(saved) {
        tab.dataset.status=saved.status;
        tab.title=name+' · '+summary[saved.status];
      }
      tab.setAttribute('aria-pressed',String(key===channel));
      tabs.append(tab);
    }
    const refresh=button('refresh','刷新状态',()=>discardAndRequest('list'),'text-action');
    const header=stack('channel-header',make('strong','',view.partner.name+' · 消息渠道'),refresh);
    const intro=make('p','subtle','每个平台只为这位伙伴接入一个专属机器人账号。旧版连接不会迁移，请先断开旧端，避免重复回复。');
    root.replaceChildren(header,tabs);
    if(!hasChannelTab(channel)) {
      get('inspect-body').scrollTop=0;
      openService(view,root,channel,refresh);
      return;
    }
    if(channel!=='qq')root.append(intro);
    if(!state.available)root.append(make('p','channel-warning',channel==='qq' && connection && !connection.enabled?
      '宿主服务暂不可用，仍可离线保存 QQ 回复设置。':'宿主缺少凭据库或默认模型服务。当前只可查看、停用或移除连接。'));
    if(identityFor(view.partner).enabled===false)
      root.append(make('p','channel-warning','角色设定已暂停。在「角色开关」启用角色后，伙伴才会回复消息。'));
    const status=stack('channel-status');
    status.dataset.status=connection?.status||'new';
    status.append(make('b','',connection?summary[connection.status]:'未接入'));
    if(connection) {
      status.append(make('span','','机器人 · '+connection.accountId));
      if(connection.message)status.append(make('p','',connection.message));
      if(connection.enabled && state.available && channel!=='wechat' && channel!=='qq')
        status.append(make('small','subtle','需要修改或重连时，请先停用。'));
      const actions=stack('channel-actions');
      if(connection.enabled)actions.append(button('disable','停用',()=>discardAndRequest('disable')));
      else if(state.available)actions.append(button('enable','启用',()=>discardAndRequest('enable'),'primary'));
      const confirm=stack('channel-actions channel-confirm',
        make('p','','移除后将清除这条连接的配置，重新接入需要再次验证。'),
        button('cancel-remove','取消',()=>{confirm.hidden=true;actions.hidden=false}),
        button('confirm-remove','确认移除',()=>discardAndRequest('remove'),'danger-button'));
      confirm.hidden=true;
      actions.append(button('remove','移除',()=>{actions.hidden=true;confirm.hidden=false},'text-action remove'));
      status.append(actions,confirm);
      root.append(status);
      if(channel!=='qq' && connection.enabled && connection.allowDirect && connection.senderId)directOptions();
    } else if(channel==='qq') {
      status.append(make('span','','先填写连接地址和你的 QQ 号'));
      root.append(status);
    } else header.insertBefore(status,refresh);
    root.append(feedback);
    feedback.textContent='';
    if(channel==='wechat')wechat();
    else if(channel==='qq')configureQQ(header,status,refresh);
    else configure();
    if(afterPolicy) {
      root.querySelector('.channel-policy-actions:not([hidden])')?.prepend(feedback);
      const groups=root.querySelector('.channel-group-options');
      if(groups)groups.scrollTop=groupScroll||0;
    }
    get('inspect-body').scrollTop=scrollTop;
  }

  function wechat() {
    const section=stack('wechat-setup');
    root.append(section);
    if(connection) {
      if(connection.senderId)section.append(make('p','','已绑定 · '+connection.senderId));
      else {
        if(connection.candidate) {
          const senderId=connection.candidate;
          section.append(make('p','','这是首位发消息的账号，请核实是本人后再绑定。'),
            make('p','channel-candidate','待绑定 · '+senderId));
          if(connection.enabled && state.available)
            section.append(button('bind','确认是我并绑定',()=>request('bind',{senderId}),'primary'));
        } else section.append(make('p','','启用后，用你自己的微信私聊机器人，发一条文字，再点「刷新状态」。'),
          make('p','subtle','只显示首位发消息的账号。请核对账号，确认绑定后才会回复。'));
      }
      section.append(make('p','subtle','更换账号或绑定有误时，请先移除连接，再扫码登录。'));
      return;
    }
    section.append(make('p','','请用微信扫描二维码，确认登录专属机器人，再回来查看结果。'),
      make('p','subtle','登录后需要启用微信并确认你的私聊账号。'));
    if(!state.available)return;
    if(login) {
      const image=make('img');
      image.id='channel-qr';
      image.alt='微信机器人登录二维码';
      image.src=login.qrImage;
      const actions=stack('channel-actions');
      actions.append(button('scan','我已扫码',()=>request('scan',{loginId:login.loginId},actions),'primary'),
        button('qr','换一张',()=>request('qr'),'text-action'));
      section.append(image,actions);
    } else section.append(button('qr','获取二维码',()=>request('qr'),'primary'));
  }

  function field(parent,key,title,placeholder,locked,type='text') {
    const input=make(type==='textarea'?'textarea':'input');
    const label=make('label','',title);
    label.htmlFor=input.id='channel-'+key;
    if(type==='textarea')input.rows=2;
    else input.type=type;
    input.autocomplete=type==='password'?'new-password':'off';
    input.spellcheck=false;
    input.autocapitalize='none';
    input.placeholder=placeholder;
    input.readOnly=locked;
    const value=key==='token'?'':connection?.[key];
    input.value=Array.isArray(value)?value.join('\n'):value||'';
    parent.append(label,input);
    return input;
  }
  function invalid(input,message) {
    input.after(feedback);
    notify(message||'请填写'+input.labels[0].textContent+'。',true);
    input.focus();
  }
  function configure() {
    const matrix=channel==='matrix',locked=!!connection?.enabled||!state.available;
    const form=stack('channel-fields');
    root.append(form);
    const address=field(form,'baseUrl','服务器地址',matrix?'https://matrix.example.org':'https://chat.example.org',locked,'url');
    const token=locked?null:field(form,'token','机器人访问令牌',connection?'地址不变可留空，沿用已保存的令牌':'Access Token',false,'password');
    const sender=field(form,'senderId','你的用户 ID',matrix?'@name:example.org':'输入用户 ID',locked);
    const target=field(form,'targetId',matrix?'双人房间 ID':'双人私聊频道 ID',matrix?'!room:example.org':'输入频道 ID',locked);
    form.append(make('p','subtle',matrix?'请选择只有你和机器人加入的未加密私聊房间。':'只在你与机器人两人的私聊中回复。'));
    if(locked)return;
    const actions=stack('channel-actions');
    function submit(op) {
      const values={baseUrl:address.value.trim(),token:token.value.trim(),senderId:sender.value.trim(),
        targetId:target.value.trim(),allowDirect:true,groups:[]};
      if(!/^https?:\/\//i.test(values.baseUrl)||!address.validity.valid)return invalid(address,'请填写有效的 HTTP 或 HTTPS 地址。');
      if(!values.token&&!connection)return invalid(token);
      if(!values.senderId)return invalid(sender);
      if(!values.targetId)return invalid(target);
      void request(op,values,actions);
    }
    actions.append(button('test','测试连接',()=>submit('test')),button('save','保存配置',()=>submit('save'),'primary'));
    form.append(actions);
    form.oninput=()=>{feedback.textContent=''};
    rememberDraft(inspector,form);
  }

  // One form across all QQ pages. Navigation changes visibility only.
  // Persisted permissions (direct and share) have separate explicit actions.
  function configureQQ(header,status,refresh) {
    const form=stack('channel-fields qq-fields');
    const active=!!connection?.enabled,running=connection?.status==='running';
    const writable=state.available || (!!connection && !active);
    const locked=active||!state.available;
    const titles={direct:'私聊与主会话',groups:'群聊与自主接话',media:'表情与语音',account:'连接与归属',capabilities:'能力授权'};
    const icons={account:'persona',direct:'dialogue',groups:'network',media:'activity',capabilities:'engine'};
    const overview=stack('qq-menu');
    const pages={overview},hints={};
    const back=button('qq-back','QQ 概览',()=>show('overview'),'text-action');
    back.prepend(make('i','key-arrow'));
    header.prepend(back);
    form.append(overview);
    for(const [key,title] of Object.entries(titles)) {
      if(key==='direct'||key==='account')overview.append(make('h3','',key==='direct'?'会话与回复':'账号与权限'));
      const nav=command('',()=>show(key),'qq-destination');
      nav.dataset.qqPage=key;
      hints[key]=make('small');
      const label=make('span','',title);
      label.append(hints[key]);
      nav.append(mark(icons[key]),label,make('i','key-arrow'));
      overview.append(nav);
      pages[key]=stack('qq-page');
      pages[key].dataset.section=key;
      form.append(pages[key]);
    }
    root.append(form);
    const {account,direct,groups,media,capabilities}=pages;
    function show(key,focus=true) {
      if(feedback.parentNode!==root)form.before(feedback);
      feedback.textContent='';
      page=key;
      for(const [name,el] of Object.entries(pages))el.hidden=name!==key;
      syncAttention?.();
      status.hidden=key!=='overview';
      back.hidden=key==='overview';
      header.querySelector('strong').textContent=titles[key]||view.partner.name+' · 消息渠道';
      sync();
      get('inspect-body').scrollTop=0;
      if(focus)(back.hidden?overview.querySelector('button'):back).focus({preventScroll:true});
    }
    function toggle(parent,key,title,initial=false) {
      const {label,input}=directorySwitch(title,'',connection?.[key]??initial);
      label.querySelector('small').remove();
      input.id='channel-'+key;
      input.disabled=!writable;
      parent.append(label);
      return input;
    }
    function readQQ(op,extras={}) {
      return portraits.host('channels',{id:view.partner.id,channel:'qq',op,version:connection?.version??0,...extras});
    }
    if(connection) {
      const route=!active?'已停用，回复设置可以离线保存。':running?'连接正常，可直接调整回复规则。':'回复规则会在连接正常后生效。';
      status.append(make('small','subtle',route));
    }
    account.append(make('p','subtle',connection?'机器人 QQ · '+connection.accountId+'。'+(active?'修改连接前请先停用。':'保存连接会重新验证账号。'):
      '每位伙伴可接入一个专属机器人。请避免同一机器人重复连接。'));
    const address=field(account,'baseUrl','OneBot v11 正向 Universal WebSocket','ws://127.0.0.1:3001',locked,'url');
    if(!active)account.append(make('p','subtle','可连接 SnowLuma，请填同伴服务器可访问的 ws 或 wss 地址。'));
    const token=locked?null:field(account,'token','机器人访问令牌',connection?'地址不变可留空，沿用已保存的令牌':'未设令牌时可留空',false,'password');
    const sender=field(account,'senderId','你的 QQ 号','绑定你的本人账号',locked);
    sender.inputMode='numeric';
    const credentials=()=>({baseUrl:address.value.trim(),token:token?.value.trim()||'',senderId:sender.value.trim()});
    const accountChanged=()=>!connection || connection.baseUrl!==address.value.trim() ||
      connection.senderId!==sender.value.trim() || !!token?.value.trim();
    const changedSender=()=>!!connection && connection.senderId!==sender.value.trim();
    account.append(make('p','subtle','只绑定你自己的账号。'+(connection?'修改本人号码会重置群接话、互相 @ 和私聊回执。换绑账号或地址会清除 SnowLuma 授权。':'')));

    if(connection?.directMessage)direct.append(make('p','channel-direct-message',connection.directMessage));
    if(connection?.directResult)direct.append(make('p','channel-direct-message','最近后台交付 · '+connection.directResult));
    const allow=toggle(direct,'allowDirect','允许本人私聊（需加好友）',true);
    const grantHint=make('p','channel-direct-message');
    direct.append(grantHint);
    directOptions(direct);
    const mirror=connection?.nativeDirect?null:toggle(direct,'mirrorDirect','保存私聊回执到 DSH');
    if(mirror) {
      const hint=make('p','subtle',!state.linked?'请先在伙伴主页打开主会话，再回来刷新状态。':
        '只显示已送达的折叠回执。想逐条查看对话，请开启「直连 DSH 主会话」。');
      hint.id='channel-mirror-hint';
      mirror.setAttribute('aria-describedby',hint.id);
      direct.append(hint);
    }
    function syncDirect() {
      if(mirror)mirror.disabled=!writable || !allow.checked || (!state.linked&&!mirror.checked);
      const previous=connection?.lastDirectMode;
      const previousMode=previous==='native'?'直连主会话':previous==='share'?'私聊续接':'';
      const saved=connection?.allowDirect && running && writable && !accountChanged();
      const route=direct.querySelector('.channel-direct-options');
      for(const input of route.querySelectorAll('input'))
        input.disabled=!allow.checked || (!input.checked && (!saved ||
          (input.id==='channel-shareDirect' && view.partner.mind?.policy==='paused')));
      const paused=!connection?'先保存连接并启用 QQ。':!saved?'开启本人私聊并保存，连接正常后才能单独授权。':'';
      const memory=view.partner.mind?.policy==='paused' && !connection?.nativeDirect?'记忆已暂停，开启记忆后可设置续接。':'';
      grantHint.textContent=!allow.checked?'关闭私聊并保存会撤销直连和续接。':previousMode && !connection.nativeDirect && !connection.shareDirect?
        '之前使用「'+previousMode+'」。当前未授权，'+(saved?'可在下方重新开启。':'连接正常后可重新开启。'):paused||memory;
      grantHint.hidden=!grantHint.textContent;
    }

    const reply=toggle(groups,'groupReplies','允许群聊回复',true);
    const pause=make('p','channel-warning');
    pause.id='channel-groups-hint';
    pause.setAttribute('role','status');
    reply.setAttribute('aria-describedby',pause.id);
    groups.append(pause);
    const mention=toggle(groups,'mentionSender','群回复时 @ 发言人',true);
    const syncAttention=state.attention && qqAttentionPanel({view,groups,refresh,state,readQQ});
    const ids=field(groups,'groups','指定群号','每行一个，留空关闭群聊',!writable,'textarea');
    const groupIds=()=>[...new Set(ids.value.split(/[\s,，]+/u).filter(Boolean))];
    const validId=id=>/^[1-9]\d{4,15}$/u.test(id)&&Number.isSafeInteger(Number(id));
    const permitted=()=>groupIds().filter(validId).slice(0,100);
    const permissions=stack('channel-group-options');
    const search=directoryField('筛选已选群','',80);
    search.type='search';
    search.placeholder='筛选已选群';
    const guide=make('details','qq-guide');
    guide.append(make('summary','','各接话方式和群会话说明'),
      make('p','subtle','默认只回应你真实 @ 的消息。「本人每条」回应你的每条发言。'),
      make('p','subtle','支持喊名时，直接叫名字或外号都可以。在「人物设定」里设置唤醒外号。'),
      make('p','subtle','「本人上下文」能接着你上一句聊，不用反复 @。「全群参与」也能回复群友。群附件先按上下文判断，进入回复或主动接话时才接收。'),
      ...(state.attention?[make('p','subtle','这两种模式首次启用时会自动下载 BGE，在本地筛选群消息。模型不可用时沿用基础判断。'),
        make('p','subtle','一键训练用角色的公开兴趣和内置例句，学习识别称呼、接续对话、主动参与和旁听。完成后自动应用于这位同伴，BGE 原模型保持不变。')]:[]),
      make('p','subtle','「互相 @」允许伙伴点名，需双方在同一群开启并绑定同一个本人 QQ。'),
      make('p','subtle','每群一条 [QQ] 会话。本人点名和连续对话都可使用已授权的技能和工具，审批在 DSH 完成。群友只用公开资料。DSH 中的发言不转发到 QQ。'));
    const rules=stack('channel-relay',search,
      stack('channel-group-row',make('strong','','群号'),make('span','','接话方式'),make('span','','互相 @')),permissions);
    groups.append(make('p','subtle',running?'新增群默认仅回应本人 @，保存后生效。':'可手动填写群号。连接正常后可从已加入的群选择。'),rules,guide);
    const picker=running && writable?qqGroupPicker(ids,groupIds,()=>readQQ('groups'),renderGroups):null;
    const groupModes=[
      ['mention','仅本人 @',[]],
      ['owner','本人上下文',['attentionGroups']],
      ['community','全群参与',['attentionGroups','communityGroups']],
      ['all','本人每条',['allGroups']],
      ['name','本人喊名',['respondGroups']],
      ['follow','本人追问',['followGroups']],
      ['both','喊名和追问',['respondGroups','followGroups']],
    ];
    // Keep a group's edited rule even if it temporarily leaves the textarea,
    // the picker search results or the visible portion of the list.
    const keys=['relayGroups','attentionGroups','communityGroups','respondGroups','followGroups','allGroups'];
    const edits=new Map();
    function savedRule(id,source) {
      return keys.filter(key=>source?.[key]?.includes(id));
    }
    const rule=id=>edits.get(id)??savedRule(id,changedSender()?undefined:connection);
    function modeFor(toggles) {
      const has=key=>toggles.includes(key);
      return has('allGroups')?'all':has('attentionGroups')?(has('communityGroups')?'community':'owner'):
        has('respondGroups')?(has('followGroups')?'both':'name'):has('followGroups')?'follow':'mention';
    }
    function rowFor(id) {
      const mode=make('select','channel-group-mode');
      mode.dataset.group=id;
      mode.setAttribute('aria-label',id+' 接话方式');
      mode.disabled=!writable;
      for(const [key,title] of groupModes)mode.add(new Option(title,key));
      mode.value=modeFor(rule(id));
      mode.onchange=()=>{
        const fields=groupModes.find(([key])=>key===mode.value)[2];
        edits.set(id,[...fields,...rule(id).filter(k=>k==='relayGroups')]);
        sync();
      };
      const box=make('input');
      box.type='checkbox';
      box.name='relayGroups';
      box.value=id;
      box.setAttribute('aria-label',id+' 允许伙伴互相 @');
      box.checked=rule(id).includes('relayGroups');
      box.disabled=!writable;
      box.onchange=()=>{
        const fields=rule(id).filter(k=>k!=='relayGroups');
        if(box.checked)fields.push('relayGroups');
        edits.set(id,fields);
        sync();
      };
      const relay=make('label','channel-relay-groups');
      relay.append(box);
      const row=stack('channel-group-row',make('span'),mode,relay);
      row.dataset.group=id;
      return row;
    }
    function filterGroups() {
      const term=search.value.trim().toLowerCase();
      for(const row of permissions.children)row.hidden=!row.firstChild.textContent.toLowerCase().includes(term);
    }
    search.oninput=filterGroups;
    function renderGroups(reset=false) {
      picker?.sync();
      const existing=new Map(Array.from(permissions.children,row=>[row.dataset.group,row]));
      ids.rows=Math.min(4,Math.max(2,ids.value.split('\n').length));
      const valid=permitted();
      rules.hidden=!valid.length;
      search.hidden=valid.length<=5;
      if(search.hidden)search.value='';
      permissions.replaceChildren(...valid.map(id=>{
        const name=picker?.names.get(id);
        const title=make('span','channel-group-title',id);
        if(name) {
          title.prepend(make('b','',name));
          title.title=name+' · '+id;
        }
        const row=(!reset && existing.get(id)) || rowFor(id);
        row.firstChild.replaceWith(title);
        return row;
      }));
      filterGroups();
      syncSources();
      sync();
    }
    ids.oninput=()=>renderGroups();
    sender.oninput=()=>{
      if(!connection)return; // Initial setup may start on the group or media page.
      if(mirror)mirror.checked=false;
      edits.clear();
      renderGroups(true);
    };

    const faces=toggle(media,'facesEnabled','允许使用 QQ 系统表情');
    media.append(make('p','subtle','伙伴可以在文字回复中使用 QQ 自带表情。'));
    const stickers=toggle(media,'groupStickersEnabled','群聊自动选用收藏表情包');
    const stickerInfo=make('p','subtle','适用于所有已授权群。仅在群里接话时，伙伴可以从机器人 QQ 收藏里所有带标签的表情包中挑选一张，也可以不发。');
    stickerInfo.id='channel-stickers-info';
    const stickerHint=make('p','subtle');
    stickerHint.id='channel-stickers-hint';
    stickerHint.setAttribute('role','status');
    stickers.setAttribute('aria-describedby',stickerInfo.id+' '+stickerHint.id);
    const grantStickers=button('sticker-permission','去授权',()=>{snow.browse('stickers');show('capabilities')},'text-action');
    const countStickers=button('sticker-count','查看可用数量',readStickerCount,'text-action');
    const stickerHelp=stack('channel-group-heading channel-header',stickerHint,grantStickers,countStickers);
    media.append(stickerInfo,stickerHelp);
    const collect=toggle(media,'collectStickers','自动收藏和整理表情包');
    const collectInfo=make('p','subtle');
    collectInfo.id='channel-collect-info';
    collect.setAttribute('aria-describedby',collectInfo.id);
    media.append(collectInfo);
    const savedStickers=connection?.groupStickersEnabled && connection.autonomousActions && connection.enabledActions?.includes('fetch_custom_face_detail');
    let checkingStickers=false,stickerCount='';
    function syncStickers() {
      const granted=snow.allows('fetch_custom_face_detail');
      const writableFaces=granted && snow.allows('add_custom_face') && snow.allows('modify_custom_face');
      collect.disabled=!writable || !writableFaces;
      if(!writableFaces)collect.checked=false;
      collectInfo.textContent=writableFaces?
        '同伴会从看到的图片里挑选表情包，存入当前 QQ 收藏。自主活动时可以改标签'+
        (snow.allows('delete_custom_face')?'，也可以删除不再需要的表情包。':'。尚未授权删除。'):
        '需要在「收藏表情」中授权获取详情、添加收藏和修改备注。';
      stickers.disabled=!writable || !granted;
      if(!granted)stickers.checked=false;
      stickerHelp.hidden=writableFaces && !stickers.checked;
      grantStickers.hidden=writableFaces || !writable || rebinding();
      countStickers.hidden=!stickers.checked;
      countStickers.disabled=checkingStickers || !stickers.checked || !running || !savedStickers;
      stickerHint.textContent=rebinding()?'更换连接后，请先保存，再为新账号授权。':
        !granted?'先开启「允许调用 QQ 能力」，并勾选「获取自定义表情详情」。':
        !stickers.checked?'':!savedStickers?'保存设置后可查看。':!running?'连接运行后可查看。':
        checkingStickers?'正在查看…':stickerCount;
    }
    async function readStickerCount() {
      if(countStickers.disabled)return;
      checkingStickers=true;
      syncStickers();
      try {
        const {count}=await readQQ('sticker-count');
        if(!Number.isSafeInteger(count) || count<0)throw Error();
        stickerCount=count?count+' 张可用':'暂无可用的收藏表情包。';
      } catch {
        stickerCount='查看失败，请稍后重试。';
      } finally {
        checkingStickers=false;
        if(media.isConnected)syncStickers();
      }
    }
    const voice=toggle(media,'replyVoiceEnabled','应邀发送短语音');
    media.append(make('p','subtle','只有你明确要求时才尝试发语音，最多 240 字。群聊使用所在群，私聊使用下方来源群。音色不可用或超长时回复文字。'));
    const source=make('select');
    const label=make('label','','音色来源群');
    label.htmlFor=source.id='channel-replyVoiceGroupId';
    source.disabled=!writable;
    let sourceId=connection?.replyVoiceGroupId||'';
    const load=button('voices','读取音色',readVoices,'text-action');
    const voiceInfo=make('p','subtle');
    voiceInfo.setAttribute('role','status');
    const voices=make('select');
    voices.setAttribute('aria-label','选择已读取的音色');
    voices.hidden=true;
    media.append(stack('channel-group-heading',label,load),source,voiceInfo,voices);
    const character=field(media,'voiceCharacter','音色 ID','可手动填写，或从列表中选择',!writable);
    character.maxLength=200;
    const voiceNote=make('p','channel-warning');
    media.append(voiceNote);
    let voiceRequest=0;
    function resetVoices() {
      voiceRequest++;
      voices.hidden=true;
      voices.replaceChildren();
      voiceInfo.textContent=!source.value?'私聊需要指定一个已授权的群作为音色来源。':!running?
        '连接运行后可读取已保存群的音色。':!connection.groups.includes(source.value)?
        '请先保存群号，再读取音色。':'从这个群读取音色列表，不发送消息。';
      load.disabled=!running || !writable || !connection.groups.includes(source.value);
    }
    function syncSources() {
      const old=source.value,selected=permitted();
      source.replaceChildren(new Option('未选择',''));
      for(const id of selected)source.add(new Option([picker?.names.get(id),id].filter(Boolean).join(' · '),id));
      source.value=selected.includes(sourceId)?sourceId:'';
      if(source.value!==old || !voiceInfo.textContent)resetVoices();
    }
    source.onchange=()=>{
      sourceId=source.value;
      resetVoices();
    };
    async function readVoices() {
      const number=++voiceRequest;
      const current=()=>number===voiceRequest && media.isConnected;
      load.disabled=true;
      voices.hidden=true;
      voiceInfo.textContent='正在读取音色…';
      try {
        const result=await readQQ('voices',{groupId:source.value});
        if(!current())return;
        voices.replaceChildren(new Option('选择音色',''));
        for(const item of result.voices)voices.add(new Option(item.name||item.id,item.id));
        voices.hidden=!result.voices.length;
        voiceInfo.textContent=voices.hidden?'没有读到可用音色，可手动填写 ID。':
          result.truncated?'仅列出前 100 种音色。':'选择后会填入下方音色 ID。';
      } catch(error) {
        if(current())voiceInfo.textContent=error.message||'读取音色失败，请重试。';
      } finally {
        if(current())load.disabled=false;
      }
    }
    voices.onchange=()=>{
      if(voices.value)character.value=voices.value;
      sync();
    };
    character.oninput=()=>{voices.value=''};
    const rebinding=()=>!!connection && (changedSender() || address.value.trim()!==connection.baseUrl);
    const snow=qqCapabilities({root:capabilities,catalog:state.qqCatalog||{actions:[],categories:[]},
      connection,writable,voice:character,initialCategory,readHistory:()=>readQQ('qq-history'),openMedia:()=>show('media'),rebinding});
    initialCategory='';
    function settings() {
      const groups=groupIds();
      const values={allowDirect:allow.checked,groupReplies:reply.checked,mentionSender:mention.checked,
        groups,facesEnabled:faces.checked,groupStickersEnabled:stickers.checked,collectStickers:collect.checked,replyVoiceEnabled:voice.checked,replyVoiceGroupId:source.value,
        voiceCharacter:character.value.trim(),...snow.settings()};
      if(mirror)values.mirrorDirect=allow.checked && mirror.checked;
      for(const key of keys)values[key]=[];
      for(const id of groups)for(const key of rule(id))values[key].push(id);
      return values;
    }

    const actions=stack('channel-actions channel-policy-actions');
    const test=button('test','测试连接',()=>submit('test'));
    const save=button('save','保存连接',()=>submit('save'),'primary');
    const policy=button('policy','保存 QQ 设置',()=>submit('policy'),'primary');
    actions.append(test,save,policy);
    form.append(actions);
    const read=()=>JSON.stringify([credentials(),settings()]);
    let initial;
    function sync() {
      syncStickers();
      const dirty=initial!==undefined && initial!==read();
      const needConnection=accountChanged();
      actions.hidden=!writable || (!dirty && (page==='overview'||(locked && page==='account')));
      const connectionPage=page==='account'&&!locked;
      test.hidden=!connectionPage;
      save.hidden=!connectionPage&&!needConnection;
      policy.hidden=needConnection || connectionPage;
      if(!connectionPage && needConnection)save.textContent='保存连接和 QQ 设置';
      else save.textContent='保存连接';
      header.toggleAttribute('data-draft',dirty);
      syncDirect();
      pause.hidden=reply.checked;
      pause.textContent=allow.checked?'群聊暂停后仍保留各群接话方式和 @ 设置。':'请至少开启一种回复。要全部暂停，可停用连接。';
      const missing=[!character.value.trim()&&'音色 ID',allow.checked&&!source.value&&'私聊音色来源群'].filter(Boolean);
      voiceNote.hidden=!voice.checked || !missing.length;
      voiceNote.textContent='缺少'+missing.join('、')+'，对应回复会使用文字。';
      const count=groupIds().length;
      const directMode=connection?.nativeDirect?'直连 DSH 主会话':connection?.shareDirect?'与 DSH 私聊续接':
        mirror?.checked?'保存折叠回执':'独立回复';
      hints.account.textContent=connection?'本人 QQ · '+sender.value:'连接机器人并绑定本人 QQ';
      hints.direct.textContent=allow.checked?directMode:'本人私聊已关闭';
      hints.groups.textContent=(reply.checked?'':'已暂停 · ')+(count?count+' 个指定群':'未选择群')+(mention.checked?' · @ 发言人':'');
      hints.media.textContent=[faces.checked&&'系统表情',stickers.checked&&'群聊表情包',collect.checked&&'自动收藏',voice.checked&&'应邀语音'].filter(Boolean).join(' · ')||'纯文字';
      hints.capabilities.textContent=snow.sync();
    }
    function submit(op) {
      const values=settings();
      if(!values.allowDirect && (!values.groupReplies || !values.groups.length)) {
        show('groups');
        return invalid(ids,'关闭私聊后，请开启群聊回复并指定至少一个群。');
      }
      if(values.groups.length>100 || values.groups.some(id=>!validId(id))) {
        show('groups');
        return invalid(ids,'请核对群号，最多选择 100 个群。');
      }
      if(values.voiceCharacter && !/^[\p{L}\p{N}._:-]{1,200}$/u.test(values.voiceCharacter)) {
        show('media');return invalid(character,'音色 ID 支持中英文、数字、点、下划线、冒号和连字符。');
      }
      if(op==='policy') {
        if(accountChanged())return show('account');
        if(!active)values.offline=true;
      } else {
        const auth=credentials();
        if(!/^wss?:\/\//i.test(auth.baseUrl)||!address.validity.valid) {
          show('account');return invalid(address,'请填写有效的 ws 或 wss 地址。');
        }
        if(!validId(auth.senderId)) {
          show('account');return invalid(sender,'请填写本人的 QQ 号。');
        }
        Object.assign(values,auth,{targetId:''});
      }
      void request(op,values,actions);
    }
    renderGroups();
    initial=read();
    drafts.set(inspector,{root:form,read,initial});
    form.oninput=()=>{feedback.textContent='';sync()};
    form.onchange=sync;
    show(page,false);
  }
  void request('list');
}
