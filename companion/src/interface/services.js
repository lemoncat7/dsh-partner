'use strict';

// The tabs share navigation, progress, errors and unsaved edits. A tab
// performs one local read on entry. Remote calls require explicit actions.
function openService(view,root,service,refresh) {
  const body=stack('service-body');
  body.dataset.service=service;
  const message=make('p','channel-feedback');
  message.setAttribute('role','status');
  const panel=stack('service-wrap',message,body);
  root.append(panel);
  let clean,pending=false;
  function release(){ clean?.();clean=undefined }
  view.cancel=release;
  function current(){return panel.isConnected && inSheet(view)}
  function show(...nodes) {
    release();
    drafts.delete(inspector);
    body.replaceChildren(...nodes);
    message.textContent='';
    get('inspect-body').scrollTop=0;
  }
  function note(text,failed=false) {
    message.textContent=text;
    message.classList.toggle('delete-status',failed);
    if(text)message.scrollIntoView({block:'nearest'});
  }
  async function run(op,fields,done,api=service) {
    if(!current() || pending)return;
    const write=!['view','list','legacy','status','preview'].includes(op);
    const focus=document.activeElement;
    pending=true;
    view.busy=write;
    body.inert=true;
    refresh.disabled=true;
    note(op==='preview'?'正在合成试听…':write?'正在处理…':'正在读取…');
    try {
      const data=await portraits.host(api,{...(api!=='legacy'&&{id:view.partner.id}),op,...fields});
      if(!current())return;
      note('');
      done(data);
    } catch(error) {
      if(current())note(error.message||'请求失败，请刷新重试。',true);
    } finally {
      pending=false;
      if(current()) {
        view.busy=false;
        refresh.disabled=false;
        body.inert=false;
        if(focus?.isConnected && !discard.open)focus.focus({preventScroll:true});
      }
    }
  }
  const back=fn=>mindButton('返回','service-back',()=>requestDismiss(inspector,fn));
  const tab={show,body,run,note,back,release,onLeave:fn=>{release();clean=fn}};
  const reload=service==='bilibili'?bilibiliSettings(tab):speechSettings(tab);
  refresh.onclick=()=>requestDismiss(inspector,reload);
  reload();
}

function serviceField(parent,key,label,value='',options={}) {
  const {kind='text',items,limit=200,hint,wide=false}=options;
  const input=make(items?'select':kind==='textarea'?'textarea':'input');
  if(items)for(const [id,title] of items)input.append(new Option(title,id));
  else {
    if(input.tagName==='INPUT')input.type=kind;
    input.autocomplete=kind==='password'?'new-password':'off';
    if(hint)input.placeholder=hint;
    input.maxLength=limit;
    input.spellcheck=false;
  }
  input.name=key;
  input.value=value??'';
  const field=make('label','service-field'+(wide?' wide':''));
  field.append(make('span','',label),input);
  parent.append(field);
  return input;
}

function serviceHeading(title,...actions) {
  return stack('service-heading',make('h3','',title),...actions);
}

function serviceConfirm(parent,label,explain,submit) {
  const open=mindButton(label,'confirm-open',()=>{
    details.hidden=false;
    open.hidden=true;
    cancel.focus();
  });
  const cancel=mindButton('取消','confirm-cancel',()=>{
    open.hidden=false;
    details.hidden=true;
    open.focus();
  },'outline');
  const details=stack('channel-actions channel-confirm',make('p','',explain),cancel,
    mindButton('确认'+label,'confirm-action',submit,'outline'));
  details.hidden=true;
  parent.append(open,details);
}

function serviceRow(title,description,...actions) {
  const copy=stack('service-copy',make('strong','',title),make('p','subtle',description));
  return stack('service-row',copy,stack('service-buttons',...actions));
}
