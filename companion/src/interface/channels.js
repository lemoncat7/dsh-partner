'use strict';

function openChannels(channel) {
  let state,connection,login;
  const view=currentSheet={partner:profilePartner,mode:'channels'};
  const root=stack('channel-panel');
  const feedback=make('p','channel-feedback');
  feedback.setAttribute('role','status');
  root.append(feedback);
  const button=(op,label,fn,style='outline')=>mindButton(label,op,fn,style);
  const summary={stopped:'已停用',starting:'连接中',running:'已启用',error:'连接异常'};
  const notices={save:'配置已保存，启用后才会接收消息。',policy:'回复设置已保存。',enable:'已启用，请刷新查看连接状态。',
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
      state=data;
      login=undefined;
      render(op==='policy');
      notify(op==='scan'?'登录成功。请启用微信，再用自己的微信发一条消息来绑定。':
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
  function directOptions() {
    const enabled=!!connection.nativeDirect;
    const offline=!state.available || connection.status!=='running';
    function option(key,style,title,description) {
      const input=make('input');
      input.type='checkbox';
      input.id='channel-'+key;
      input.checked=!!connection[key];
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
      '本人私聊沿用主会话的上下文、模型、技能和工具审批，DSH 保存完整会话。只回传最终文字，不影响群聊。':
      offline?'连接正常后，刷新状态即可设置直连。':'私聊会像在 DSH 中一样，一问一答显示在这位伙伴的主会话里。');
    const options=stack('channel-direct-options',section);
    root.append(options);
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
      make('strong','','仅授权本人私聊 · '+connection.senderId),
      make('p','','新消息将进入这位伙伴的 DSH 主会话，沿用完整上下文、模型、技能、工具及审批规则。首次使用时自动创建会话。'),
      make('p','','即使暂停记忆，DSH 仍会保留会话历史。渠道只收到最终文字，群聊不受影响。'),
      ...(connection.shareDirect?[make('p','','原有私聊续接会关闭，已有续接摘录会清除。')]:[]),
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
    const share=!!connection.shareDirect;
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
        openChannels(channel);
      });
    }),'text-action'));
    options.append(continuity);
  }
  function render(afterPolicy=false) {
    const scrollTop=afterPolicy?get('inspect-body').scrollTop:0;
    const groupScroll=afterPolicy?root.querySelector('.channel-group-options')?.scrollTop:0;
    connection=state.channels.find(c=>c.channel===channel);
    drafts.delete(inspector);
    const tabs=stack('channel-tabs');
    for(const [key,name] of channelDirectory) {
      const tab=command(name,()=>{
        if(key!==channel)requestDismiss(inspector,()=>{
          login=undefined;
          channel=key;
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
    const header=stack('channel-header',make('strong','',view.partner.name+' · 文字回复'),refresh);
    const intro=make('p','subtle','每个平台只为这位伙伴接入一个专属机器人账号。旧版连接不会迁移，请先断开旧端，避免重复回复。');
    root.replaceChildren(header,tabs);
    if(channel!=='qq'||!connection)root.append(intro);
    if(!state.available)root.append(make('p','channel-warning','宿主缺少凭据库或默认模型服务。当前只可查看、停用或移除连接。'));
    if(identityFor(view.partner).enabled===false)
      root.append(make('p','channel-warning','角色设定已暂停。在「角色开关」启用角色后，伙伴才会回复消息。'));
    const status=stack('channel-status');
    status.dataset.status=connection?.status||'new';
    status.append(make('b','',connection?summary[connection.status]:'未接入'));
    if(connection) {
      status.append(make('span','','机器人 · '+connection.accountId));
      if(connection.message)status.append(make('p','',connection.message));
      if(connection.enabled && state.available && channel!=='wechat')
        status.append(make('small','subtle',channel==='qq'?'私聊和群聊设置可直接保存。更换账号或地址需先停用。':'需要修改或重连时，请先停用。'));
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
      if(connection.enabled && connection.allowDirect && connection.senderId)directOptions();
    } else header.insertBefore(status,refresh);
    root.append(feedback);
    feedback.textContent='';
    if(channel==='wechat')wechat();
    else configure();
    if(afterPolicy) {
      root.querySelector('.channel-policy-actions')?.prepend(feedback);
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

  function configure() {
    const qq=channel==='qq',matrix=channel==='matrix';
    const active=qq&&connection?.enabled;
    const locked=!!connection?.enabled||!state.available;
    const policyLocked=!state.available;
    const form=stack('channel-fields');
    root.append(form);
    const loginFields=active?make('details','channel-account'):form;
    if(active) {
      loginFields.append(make('summary','','连接与账号 · '+connection.senderId));
      form.append(loginFields);
    }
    function field(id,title,placeholder,type='text') {
      const input=make(type==='textarea'?'textarea':'input');
      const label=make('label','',title);
      label.htmlFor=input.id='channel-'+id;
      if(type==='textarea')input.rows=2;
      else input.type=type;
      input.autocomplete=type==='password'?'new-password':'off';
      input.spellcheck=false;
      input.autocapitalize='none';
      input.placeholder=placeholder;
      input.readOnly=id==='groups'?policyLocked:locked;
      const value=id==='token'?'':connection?.[id];
      input.value=Array.isArray(value)?value.join('\n'):value||'';
      (id==='groups'?form:loginFields).append(label,input);
      return input;
    }
    const address=field('baseUrl',qq?'OneBot v11 正向 Universal WebSocket':'服务器地址',
      qq?'ws://127.0.0.1:3001':matrix?'https://matrix.example.org':'https://chat.example.org','url');
    if(qq&&!active)form.append(make('p','subtle','可连接 SnowLuma，填写同伴服务器能访问的 ws 或 wss 地址。'));
    const token=locked?null:field('token','机器人访问令牌',connection?'地址不变可留空，沿用已保存的令牌':qq?'未设令牌时可留空':'Access Token','password');
    const sender=field('senderId',qq?'你的 QQ 号':'你的用户 ID',qq?'绑定你的本人账号':matrix?'@name:example.org':'输入用户 ID');
    let target,direct,mirror,groups,permissions,mentionSender,groupReplies;
    function toggle(key,title,initial=false) {
      const input=make('input');
      input.type='checkbox';
      input.id='channel-'+key;
      input.checked=connection?.[key]??initial;
      input.disabled=policyLocked;
      input.setAttribute('role','switch');
      const label=make('label','enable-role',title);
      label.append(input);
      form.append(label);
      return input;
    }
    const groupModes=[
      ['mention','仅本人 @',[]],
      ['owner','本人上下文',['attentionGroups']],
      ['community','全群参与',['attentionGroups','communityGroups']],
      ['name','本人喊名',['respondGroups']],
      ['follow','本人追问',['followGroups']],
      ['both','喊名和追问',['respondGroups','followGroups']],
    ];
    const groupIds=()=>groups?[...new Set(groups.value.split(/[\s,，]+/u).filter(Boolean))]:[];
    function groupFields() {
      const fields=active?{relayGroups:[],attentionGroups:[],communityGroups:[],respondGroups:[],followGroups:[]}:{};
      const add=(key,id)=>(fields[key]??=[]).push(id);
      for(const input of permissions.querySelectorAll('input:checked'))add('relayGroups',input.value);
      for(const mode of permissions.querySelectorAll('select')) {
        const [, ,keys]=groupModes.find(([key])=>key===mode.value);
        for(const key of keys)add(key,mode.dataset.group);
      }
      return fields;
    }
    if(qq) {
      sender.inputMode='numeric';
      form.append(make('h3','','私聊回复'));
      if(connection?.directMessage)form.append(make('p','channel-direct-message',connection.directMessage));
      direct=toggle('allowDirect','允许本人私聊（需加好友）',true);
      const options=root.querySelector('.channel-direct-options');
      if(options)form.append(options);
      if(!connection?.nativeDirect)mirror=toggle('mirrorDirect','保存私聊回执到 DSH');
      const hint=make('p','subtle');
      hint.id='channel-mirror-hint';
      mirror?.setAttribute('aria-describedby',hint.id);
      if(mirror)form.append(hint);
      function syncMirror() {
        if(options)options.hidden=!direct.checked;
        if(!mirror)return;
        if(!direct.checked)mirror.checked=false;
        mirror.disabled=policyLocked || !direct.checked || (!state.linked&&!mirror.checked);
        hint.textContent=!direct.checked?'请先允许本人私聊。':!state.linked?
          '主会话尚未关联。请先在伙伴主页点「打开会话」，再回来刷新状态。':
          '已送达并通过隐私检查的私聊会以折叠回执显示。想逐条查看对话，请开启「直连 DSH 主会话」。';
      }
      if(mirror)mirror.onchange=syncMirror;
      syncMirror();
      form.append(make('h3','','群聊回复'));
      groupReplies=toggle('groupReplies','允许群聊回复',true);
      const pause=make('p','channel-warning');
      pause.id='channel-groups-hint';
      pause.setAttribute('role','status');
      groupReplies.setAttribute('aria-describedby',pause.id);
      form.append(pause);
      function showPause() {
        pause.hidden=groupReplies.checked;
        pause.textContent=direct.checked?
          (connection?.groupReplies===false?'群聊回复已暂停。':'保存后暂停群聊回复。')+'群号、接话方式和 @ 设置都会保留，仍可编辑。':
          '私聊和群聊至少需要开启一项。要全部暂停，请停用连接。';
      }
      groupReplies.onchange=showPause;
      direct.onchange=()=>{syncMirror();showPause()};
      showPause();
      mentionSender=toggle('mentionSender','群回复时 @ 发言人',true);
      groups=field('groups','指定群号','每行一个，留空关闭群聊','textarea');
      form.append(make('p','subtle','每行一个群号，只接入指定群。新增群默认仅回应本人 @。'));
      permissions=stack('channel-group-options');
      const panel=stack('channel-relay',
        stack('channel-group-row',make('strong','','群号'),make('span','','接话方式'),make('span','','互相 @')),
        permissions,
        make('p','subtle','「本人上下文」只接你的话。「全群参与」会参考群内公开文字，也能回复群友。两者都由模型判断是否接话。'),
        make('p','subtle','「互相 @」允许伙伴彼此点名，需双方在同一群开启并绑定同一个本人 QQ。'),
        make('p','subtle','每个群共用一条 [QQ] 会话。本人在群里点名可用该会话的技能和工具，审批在 DSH 完成。群友只用公开资料。你在 DSH 页面的发言不会转发到 QQ。'));
      form.append(panel);
      function renderGroups(initial=false) {
        const saved=initial?connection:groupFields();
        groups.rows=Math.min(4,Math.max(2,groups.value.split('\n').length));
        const valid=groupIds().filter(value=>/^[1-9]\d{4,15}$/u.test(value)&&Number.isSafeInteger(Number(value))).slice(0,100);
        panel.hidden=!valid.length;
        permissions.replaceChildren(...valid.map(id=>{
          const has=key=>saved?.[key]?.includes(id);
          const mode=make('select','channel-group-mode');
          mode.dataset.group=id;
          mode.setAttribute('aria-label',id+' 接话方式');
          mode.disabled=policyLocked;
          const rules=make('optgroup');
          rules.label='仅按本人指令';
          for(const [key,title,keys] of groupModes) {
            const option=make('option','',title);
            option.value=key;
            (keys.length && !keys.includes('attentionGroups')?rules:mode).append(option);
          }
          mode.append(rules);
          mode.value=has('attentionGroups')?(has('communityGroups')?'community':'owner'):
            has('respondGroups')?(has('followGroups')?'both':'name'):has('followGroups')?'follow':'mention';
          const check=make('input');
          check.type='checkbox';
          check.name='relayGroups';
          check.value=id;
          check.setAttribute('aria-label',id+' 允许伙伴互相 @');
          check.checked=!!has('relayGroups');
          check.disabled=policyLocked;
          const relay=make('label','channel-relay-groups');
          relay.append(check);
          return stack('channel-group-row',make('span','',id),mode,relay);
        }));
      }
      renderGroups(true);
      groups.oninput=()=>renderGroups();
      sender.oninput=()=>{
        if(mirror)mirror.checked=false;
        for(const input of permissions.querySelectorAll('input:checked'))input.checked=false;
        for(const mode of permissions.querySelectorAll('select'))mode.value='mention';
      };
    } else {
      target=field('targetId',matrix?'双人房间 ID':'双人私聊频道 ID',matrix?'!room:example.org':'输入频道 ID');
      form.append(make('p','subtle',matrix?'请选择只有你和机器人加入的未加密私聊房间。':'只在你与机器人两人的私聊中回复。'));
    }
    if(policyLocked || (locked&&!active))return;
    const actions=stack(active?'channel-actions channel-policy-actions':'channel-actions');
    function submit(op) {
      const values={allowDirect:direct?.checked??true,groups:groupIds()};
      if(!active)Object.assign(values,{baseUrl:address.value.trim(),token:token.value.trim(),
        senderId:sender.value.trim(),targetId:target?.value.trim()||''});
      if(mirror && (active || state.linked || connection?.mirrorDirect))values.mirrorDirect=mirror.checked;
      if(permissions)Object.assign(values,{groupReplies:groupReplies.checked,mentionSender:mentionSender.checked},groupFields());
      if(!values.allowDirect && values.groupReplies===false) {
        groupReplies.focus();
        return;
      }
      const scheme=qq?/^wss?:\/\//i:/^https?:\/\//i;
      const invalid=!active&&(!scheme.test(values.baseUrl)||!address.validity.valid)?address:
        !qq&&!values.token&&!connection?token:
        !active&&!values.senderId?sender:target&&!values.targetId?target:
        !values.allowDirect&&!values.groups.length?groups:null;
      if(invalid) {
        feedback.classList.add('delete-status');
        feedback.textContent=invalid===groups?'关闭私聊后，至少需要一个指定群号。':
          invalid===address?'请填写有效的 '+(qq?'ws 或 wss':'HTTP 或 HTTPS')+' 地址。':'请填写'+invalid.labels[0].textContent+'。';
        invalid.after(feedback);
        invalid.focus();
        return;
      }
      void request(op,values,actions);
    }
    if(active)actions.append(button('policy','保存回复设置',()=>submit('policy'),'primary'));
    else actions.append(button('test','测试连接',()=>submit('test')),button('save','保存配置',()=>submit('save'),'primary'));
    form.append(actions);
    form.oninput=()=>{feedback.textContent=''};
    rememberDraft(inspector,form);
  }

  void request('list');
}
