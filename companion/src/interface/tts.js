'use strict';

function speechSettings({body,show,run,note,back,onLeave,release}) {
  const types={breezeblue:'BreezeBlue',openai:'OpenAI 兼容',http:'自定义 HTTP'};
  const platforms={qq:'QQ',wechat:'微信'};
  let data;
  const home=()=>overview(data);
  const heading=title=>serviceHeading(title,back(home));
  function save(op,fields,label) {
    run(op,fields,next=>{
      overview(next);
      note(label);
    });
  }
  function imported(source) {
    show(heading('导入旧伙伴语音'));
    if(!source.items?.length){body.append(make('p','subtle','没有找到旧伙伴。'));return}
    const items=source.items.map(row=>[row.id,row.name]);
    const preferred=source.items.find(c=>c.name===profilePartner.name)||source.items[0];
    const choice=serviceField(body,'legacyId','旧伙伴',preferred.id,{items});
    body.append(make('p','subtle','复制语音服务和对应音色，保留已有设置。导入后请检查各渠道开关。'),
      stack('channel-actions',mindButton('导入服务','tts-import',()=>run('import',{legacyId:choice.value},next=>{
        overview(next);
        note('已新增 '+next.imported+' 个服务。'+(next.missingKeys?'有 '+next.missingKeys+' 个服务需要补填密钥。':'已有配置未覆盖。'));
      }),'primary')));
  }
  function preview(profile) {
    show(heading('试听 · '+profile.name));
    const sample=serviceField(body,'text','试听文字','你好，今天过得怎么样？',{kind:'textarea',limit:200});
    const player=stack('service-player');
    const tryVoice=mindButton('合成试听','tts-play',()=>{
      const text=sample.value.trim();
      if(!text){note('请填写试听文字。',true);return}
      release();
      player.replaceChildren();
      run('preview',{profileId:profile.id,text},result=>{
        const bytes=Uint8Array.from(atob(result.base64),c=>c.charCodeAt(0));
        const url=URL.createObjectURL(new Blob([bytes],{type:result.mediaType}));
        const audio=make('audio');
        audio.controls=true;
        audio.src=url;
        onLeave(()=>{audio.pause();audio.removeAttribute('src');URL.revokeObjectURL(url)});
        player.append(audio);
        audio.play().catch(()=>{});
      });
    },'primary');
    body.append(make('p','subtle','点击后将文字发送给此语音服务，可能计费。只在本页试听。'),stack('channel-actions',tryVoice),player);
  }
  function editor(profile) {
    const base={
      breezeblue:['BreezeBlue','https://api.breeze.blue','breeze-tts-2'],
      openai:['OpenAI','https://api.openai.com/v1','tts-1'],
      http:['自定义 HTTP','',''],
    };
    const p=profile||{provider:'breezeblue',name:base.breezeblue[0],endpoint:base.breezeblue[1],model:base.breezeblue[2]};
    const form=stack('service-grid');
    const fields={};
    const add=(key,title,opts={},value=p[key])=>fields[key]=serviceField(form,key,title,value,opts);
    const provider=add('provider','接口类型',{items:Object.entries(types)});
    const name=add('name','服务名称',{limit:80});
    const endpoint=add('endpoint','服务地址',{wide:true,limit:2000,kind:'url'});
    const secret=add('apiKey','API 密钥',{wide:true,limit:4096,kind:'password',hint:p.credentialConfigured?'留空沿用已保存的密钥':'请输入服务密钥'});
    const model=add('model','模型',{limit:100});
    add('voice','音色 ID',{hint:'服务提供的音色标识'});
    add('format','音频格式',{items:[['wav','WAV'],['mp3','MP3']]},p.format||'wav');
    const speed=add('speed','语速',{kind:'number'},p.speed??1);
    Object.assign(speed,{min:'0.5',max:'2',step:'0.05'});
    add('language','语言',{limit:20},p.language??'zh');
    add('instructions','风格指令',{wide:true,limit:2000,kind:'textarea',hint:'可选，依服务支持情况生效'});
    const custom=stack('service-grid wide');
    function http(key,title,value,options) {
      return fields[key]=serviceField(custom,key,title,p.provider==='http'?p[key]??value:value,options);
    }
    http('authHeader','鉴权请求头','Authorization',{limit:80});
    http('authPrefix','鉴权前缀','Bearer ',{limit:30});
    http('bodyTemplate','JSON 模板 · 必须含 {{text}}','{"text":"{{text}}","voice":"{{voice}}","model":"{{model}}"}',{kind:'textarea',wide:true,limit:20000});
    const response=http('responseMode','响应格式','binary',{items:[['binary','音频文件'],['base64','JSON · Base64']]});
    const path=http('responsePath','音频字段路径','audio',{limit:200});
    response.onchange=()=>path.parentElement.hidden=response.value!=='base64';
    response.onchange();
    function update() {
      custom.hidden=provider.value!=='http';
      endpoint.previousElementSibling.textContent=custom.hidden?'服务地址':'完整 POST 地址';
    }
    let previous=p.provider;
    provider.onchange=()=>{
      const key=provider.value;
      if(name.value===base[previous][0])name.value=base[key][0];
      endpoint.value=base[key][1];
      model.value=base[key][2];
      secret.value='';
      previous=key;
      update();
    };
    update();
    form.append(custom);
    const submit=mindButton('保存服务','tts-save',()=>{
      const values=Object.fromEntries(Object.entries(fields).filter(([,field])=>!custom.hidden||!custom.contains(field))
        .map(([key,input])=>[key,input===speed?Number(input.value):input.value]));
      if(p.id)Object.assign(values,{id:p.id,expectedUpdatedAt:p.updatedAt});
      save('save',{profile:values},'语音服务已保存。');
    },'primary');
    const actions=stack('channel-actions service-footer');
    if(profile)serviceConfirm(actions,'删除服务','移除此语音服务。使用中的渠道请先停用或切换服务。',()=>
      save('remove',{profileId:p.id,expectedUpdatedAt:p.updatedAt},'语音服务已移除。'));
    actions.append(submit);
    show(heading(profile?'编辑语音服务':'添加语音服务'),form,actions);
    rememberDraft(inspector,form);
  }
  function routeStatus(c) {
    if(!c.connected)return '未绑定';
    if(!c.enabled)return '已关闭';
    if(c.channelEnabled===false)return '渠道已停用';
    if(c.direct)return c.group?'私聊和群聊':'仅私聊';
    if(c.group)return '仅群聊';
    return c.direct===false?'待开启直连':'已启用';
  }
  function configure(c) {
    const form=stack('service-block');
    const toggle=directorySwitch('启用通用语音','由同伴按对话需要决定是否合成，可能产生服务费用。',c.enabled);
    toggle.input.disabled=!c.connected&&!c.enabled;
    form.append(toggle.label);
    if(!c.connected)form.append(make('p','channel-warning','请先在「'+platforms[c.channel]+'」中绑定账号。'));
    else if(c.channelEnabled===false)form.append(make('p','channel-warning','请先在「'+platforms[c.channel]+'」中启用渠道。'));
    else if(c.direct===false)form.append(make('p','channel-warning','私聊语音需要在「'+platforms[c.channel]+'」中允许本人私聊并直连 DSH 主会话。'));
    form.append(make('p','subtle',c.channel==='qq'?
      'QQ 发送语音条。授权群内仅响应绑定本人的请求。与 QQ 自带语音同时开启时，优先使用这里的音色。':
      '微信会把合成的语音作为音频附件发回当前私聊。'));
    const choice=serviceField(form,'profileId','语音服务',c.profileId||data.profiles[0]?.id||'',{
      items:[['','未选择'],...data.profiles.map(p=>[p.id,p.name+(p.missingKey?' · 待补密钥':'')])],
    });
    const voice=serviceField(form,'voice','此渠道的音色',c.voice||'',{hint:'留空使用服务默认音色'});
    const saveButton=mindButton('保存渠道','tts-configure',()=>save('configure',{
      channel:c.channel,version:c.version,enabled:toggle.input.checked,profileId:choice.value,voice:voice.value,
    },'已保存'+platforms[c.channel]+'的语音设置。'),'primary');
    show(heading(platforms[c.channel]+' · 语音回复'),form,stack('channel-actions',saveButton));
    rememberDraft(inspector,form);
  }
  function overview(result) {
    data=result;
    const services=stack('service-list');
    const routes=stack('service-list');
    const add=mindButton('添加服务','tts-new',()=>editor(),'outline');
    const copy=mindButton('从旧伙伴导入','tts-legacy',()=>run('list',{},imported,'legacy'));
    for(const p of data.profiles) {
      const listen=mindButton('试听','tts-preview',()=>preview(p));
      listen.disabled=!!p.missingKey;
      services.append(serviceRow(p.name,[types[p.provider],p.voice,p.missingKey?'待补密钥':p.format.toUpperCase()].filter(Boolean).join(' · '),
        listen,mindButton('编辑','tts-edit',()=>editor(p))));
    }
    if(!data.profiles.length)services.append(make('p','subtle','先添加一个服务，或从旧伙伴导入。保存后即可试听。'));
    for(const c of data.channels) {
      const p=data.profiles.find(item=>item.id===c.profileId);
      const summary=[routeStatus(c),p?.name,c.voice].filter(Boolean).join(' · ');
      const action=mindButton('设置','tts-'+c.channel,()=>configure(c));
      action.disabled=!data.profiles.length;
      routes.append(serviceRow(platforms[c.channel],summary,action));
    }
    show(serviceHeading('语音服务',copy),services,stack('channel-actions',add),
      serviceHeading('使用渠道'),routes,make('p','subtle','服务跟随当前同伴，QQ 和微信可分别选音色。QQ 自带语音仍在「QQ」里设置。'));
  }
  return ()=>run('list',{},overview);
}
