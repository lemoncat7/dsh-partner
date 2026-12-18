'use strict';

function bilibiliSettings({show,body,run,note,back}) {
  let data;
  const call=(op,fields={},done=overview)=>run(op,{revision:data.revision,...fields},done);
  const guarded=fn=>()=>requestDismiss(inspector,fn);
  const button=(op,label,fn)=>mindButton(label,'bili-'+op,guarded(fn));
  const accountLabels={qrcode:'请用哔哩哔哩扫码',waiting:'等待扫码',scanned:'请在手机上确认',expired:'二维码已过期',done:'已登录',logged_out:'已退出'};
  function records(rows) {
    const list=stack('service-history');
    const labels={pending:'处理中',unknown:'结果待核实',confirmed:'已确认',failed:'失败'};
    for(const item of rows) {
      const label=data.actions.find(a=>a.id===item.action)?.title||item.action;
      const time=mindTime.format(new Date(item.at));
      list.append(serviceRow(label,time+(item.jobId?' · '+item.jobId:''),make('span','subtle',labels[item.status]||'待核实')));
    }
    if(!rows.length)list.append(make('p','subtle','还没有操作记录。'));
    return list;
  }
  function legacy(result) {
    const list=result.legacy||[];
    show(serviceHeading('导入旧伙伴权限',back(()=>overview(data))));
    if(!list.length) {
      body.append(make('p','subtle','没有找到已配置 B 站的旧伙伴。'));
      return;
    }
    const box=stack('service-block'),details=stack('service-import');
    const choice=serviceField(box,'legacyId','旧伙伴',list[0].id,{items:list.map(c=>[c.id,c.name])});
    const submit=mindButton('导入权限','bili-import',()=>call('import',{legacyId:choice.value},next=>{
      overview(next);
      note('已导入授权偏好。新渠道保持关闭，使用账号操作前请单独扫码。');
    }),'primary');
    choice.onchange=()=>{
      const row=list.find(r=>r.id===choice.value);
      details.replaceChildren(make('p','subtle','已选 '+row.enabledActions.length+' 项 · 登录能力'+(row.privateActions?'开':'关')+' · 自主活动'+(row.autonomousActions?'开':'关')),
        make('p','channel-warning','覆盖本页的权限选择，关闭新渠道。旧账号和登录信息留在原插件。'),
        stack('channel-actions',submit),serviceHeading('旧伙伴最近操作'),records(row.history||[]));
    };
    choice.onchange();
    body.append(box,details);
  }
  function overview(next) {
    const lastCode=data?.account?.qrImage;
    data=next;
    const account=data.account||{};
    if(lastCode && ['waiting','scanned'].includes(account.status))account.qrImage=lastCode;
    const linked=!!data.accountId;
    const label=accountLabels[account.status]|| (linked?'已绑定':'未登录');
    const card=serviceRow(label,account.name|| (linked?'UID '+data.accountId:'公开浏览无需登录'));
    if(!linked)card.lastChild.append(button('login','扫码登录',()=>call('login')));
    if(linked) {
      card.lastChild.prepend(button('status','检查登录',()=>call('status')));
      serviceConfirm(card.lastChild,'退出登录','移除同伴保存的登录，关闭登录能力。',guarded(()=>call('logout')));
    }
    const login=stack('service-login',card);
    if(account.qrImage) {
      const image=make('img','service-qr');
      image.alt='哔哩哔哩登录二维码';
      image.src=account.qrImage;
      login.append(image);
    }
    if(['waiting','qrcode','scanned'].includes(account.status))login.append(stack('channel-actions',
      mindButton('查询扫码结果','bili-check',guarded(()=>call('login_check')),'outline')));

    const enabled=directorySwitch('启用 B 站','主会话、直连私聊和本人参与的 QQ 群会话按下方授权使用 B 站。',data.enabled);
    const privateActions=directorySwitch('允许登录后操作','需要单独扫码。评论、发布与投稿会使用当前账号。',data.privateActions);
    const autonomous=directorySwitch('允许自主活动','闲时可浏览热门，并按授权点赞、评论。视频搜索在「主动活动」单独开启。',data.autonomousActions);
    const policy=stack('service-policy',enabled.label,privateActions.label,autonomous.label);
    const summary=make('span','service-meter');
    const choices=stack('service-categories');
    const checks=[];
    function update() {
      const count=checks.filter(n=>n.checked).length;
      summary.textContent=count+' / '+checks.length;
      for(const group of choices.children) {
        const total=group.querySelectorAll('input').length;
        group.querySelector('small').textContent=group.querySelectorAll(':checked').length+' / '+total;
      }
      advice.textContent=autonomous.input.checked && !checks.some(n=>['hot','search'].includes(n.value)&&n.checked)?
        '请授权热门或搜索。只有逛热门时才可自动互动。':privateActions.input.checked&&!linked?
        '尚未登录。需要账号的能力将在扫码登录后生效。':'';
    }
    for(const category of data.categories) {
      const section=make('details','service-category');
      const title=make('summary','',category.title);
      title.append(make('small'));
      const grid=stack('service-permissions');
      for(const action of data.actions.filter(a=>a.category===category.id)) {
        const box=make('input');
        box.type='checkbox';
        box.value=action.id;
        box.checked=data.enabledActions.includes(action.id);
        box.onchange=update;
        checks.push(box);
        const row=make('label');
        row.append(box,make('span','',action.title));
        if(action.write||action.login)row.append(make('small',action.write?'writes':'',action.write?'写入':'登录'));
        grid.append(row);
      }
      section.append(title,grid);
      if(category.id==='upload')section.append(make('p','subtle','上传生成草稿，正式投稿需另行授权。任务编号不代表发布成功。'));
      section.ontoggle=()=>{
        if(section.open)for(const other of choices.children)if(other!==section)other.open=false;
      };
      choices.append(section);
    }
    const advice=make('p','channel-warning');
    privateActions.input.onchange=autonomous.input.onchange=update;
    const selection=stack('service-block',policy,advice,serviceHeading('能力授权',summary),choices);
    const history=make('details','service-category');
    history.append(make('summary','','最近操作 · '+data.history.length),records(data.history));
    const save=mindButton('保存设置','bili-save',()=>call('save',{
      enabled:enabled.input.checked,privateActions:privateActions.input.checked,autonomousActions:autonomous.input.checked,
      enabledActions:checks.filter(n=>n.checked).map(n=>n.value),
    },saved=>{overview(saved);note('B 站设置已保存。')}),'primary');
    show(login,selection,history,stack('channel-actions service-footer',button('legacy','从旧伙伴导入',()=>call('legacy',{},legacy)),save));
    update();
    rememberDraft(inspector,selection);
  }
  return ()=>run('view',{},overview);
}
