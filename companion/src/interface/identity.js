'use strict';

const identityFields=['drive','roleText','instructions','initialRelation','address','voice','boundary','groupPersona','chatStyle'];
const fieldFor=key=>key==='lore'?get('lore-hint'):get('partner-'+key);
const scroller=editor.querySelector('.edit-content');
const profileFeedback=get('profile-feedback');
let feedbackTimer;
function clearFeedback() {
  clearTimeout(feedbackTimer);
  profileFeedback.hidden=true;
  const row=inspector.querySelector('[data-saved]');
  if (row) row.removeAttribute('data-saved');
}
function showFeedback(message,row) {
  clearFeedback();
  if (row) {
    row.dataset.saved=message;
  } else {
    profileFeedback.textContent=message;
    profileFeedback.hidden=false;
  }
  feedbackTimer=setTimeout(clearFeedback,2200);
}
function showSection(section) {
  for (const item of scroller.children) item.hidden=item!==section;
  get('editor-title').textContent=section.dataset.focused || section.dataset.title || (editTarget?'编辑资料':'创建伙伴');
  scroller.scrollTop=0;
}
function focusField(key) {
  const field=fieldFor(key);
  showSection(field.closest('section'));
  field.focus({preventScroll:true});
  if (field.getBoundingClientRect().bottom>scroller.getBoundingClientRect().bottom) {
    field.scrollIntoView({block:'center'});
  }
}
function openEditor(partner,key='name',back,title) {
  clearFeedback();
  setSettingsBack(editor,back);
  editTarget=partner;
  get('legacy-import').hidden=!!partner;
  editorPartnerId=partner?.id || 'new-'+portraits.uid();
  editForm.reset();
  fieldFor('name').setCustomValidity('');
  fieldFor('name').value=partner?.name || '';
  fieldFor('role').value=legacyRole(partner);
  fieldFor('description').value=partner?.bio || '';
  fieldFor('group').value=partner?.group || 'female';
  const identity=identityFor(partner);
  for (const field of identityFields) fieldFor(field).value=identity[field] || '';
  fieldFor('enabled').checked=identity.enabled!==false;
  for (const field of styleSwitches) fieldFor(field).checked=identity[field]??(field==='narration');
  fieldFor('length').value=identity.length || 'adaptive';
  get('legacy-style').hidden=!identity.voice&&!identity.chatStyle;
  // The profile opens the full form. A directory shortcut edits just its own controls.
  const persona=get('section-persona');
  const selected=fieldFor(key);
  const basic=get('section-basic');
  const relation=get('section-address');
  // Use the same fields on the creation form and in the relationship shortcut.
  basic.after(relation);
  const oneField=title && basic.contains(selected);
  if (!title && key==='name') {
    basic.append(relation);
    relation.hidden=false;
  }
  const portraitFields=basic.querySelector('.appearance-fields');
  portraitFields.hidden=oneField && key!=='name';
  get('role-fields').hidden=oneField && key==='name';
  get('legacy-role').hidden=!oneField || !fieldFor('role').value;
  get('legacy-drive').hidden=!oneField || !identity.drive;
  if (oneField) basic.dataset.focused=title;
  else delete basic.dataset.focused;
  persona.dataset.focused=title || '';
  for (const item of persona.children) {
    const existingBoundary=key==='instructions' && identity.boundary &&
      (item.id==='partner-boundary'||item.htmlFor==='partner-boundary');
    item.hidden=!existingBoundary && !item.contains(selected) && item.htmlFor!==selected.id;
  }
  const section=selected.closest('section');
  get('try-role').hidden=['enabled','description'].includes(key)||(key==='name'&&oneField);
  showSection(section);
  loreArea.replaceChildren();
  if (!get('world-list').closest('[hidden]')) for(const item of identity.lore || []) loreEditor(item);
  countLore();
  if (!portraitFields.closest('[hidden]')) picker.open(partner);
  else {
    picker.reset();
    get('portrait-picker').hidden=true;
    get('save').disabled=false;
  }
  get('editor-error').hidden=true;
  get('save').textContent=partner?'保存':'创建伙伴';
  rememberDraft(editor,section);
  editor.showModal();
  focusField(key);
}

editor.addEventListener('close',()=>{ if (!editor.open) {picker.reset(); editTarget=null;} });
fieldFor('name').oninput=event=>event.target.setCustomValidity('');
function finishEdit(message) {
  const back=get('editor-back').backAction;
  if (back) back(message);
  else {
    editor.close();
    showFeedback(message);
  }
}
async function savePartner(partner,identity,creating=false,image) {
  const result=await portraits.host('save-partner',{entry:serializePartner(partner),creating,
    version:partner.version,identity,image});
  localEpoch++;
  partner.version=result.version;
  (preferences[partner.id] ??= {}).identity={...identityFor(partner),...identity};
}
editForm.onsubmit=async event=>{
  event.preventDefault();
  if (get('save').disabled || picker.isSaving()) return;
  if (editTarget && !hasDraft(editor)) return finishEdit('未修改');
  const name=fieldFor('name').value.trim();
  if (!name) {
    focusField('name');
    fieldFor('name').setCustomValidity('请输入名字。');
    fieldFor('name').reportValidity();
    return;
  }
  const chosen=fieldFor('name').closest('[hidden]')?editTarget:picker.forSave();
  if (!chosen) return;
  const group=fieldFor('group').value;
  const partner={...(editTarget || {id:editorPartnerId,level:1,role:'',bio:''}),name,...partnerAppearance(group,chosen)};
  if (!fieldFor('role').closest('[hidden]')) partner.role=fieldFor('role').value.trim();
  if (!fieldFor('description').closest('[hidden]')) partner.bio=fieldFor('description').value.trim();
  const draft=editorDraft();
  if(!draft)return;
  const errorBox=get('editor-error');
  errorBox.hidden=true;
  picker.setSaving(true);
  editForm.inert=true;
  try {
    await savePartner(partner,draft.changes,!editTarget,chosen.image);
  } catch (error) {
    invalidateRoster();
    errorBox.textContent=error.message || '保存失败，请重试。';
    errorBox.hidden=false;
    return;
  } finally {
    editForm.inert=false;
    picker.setSaving(false);
  }
  partner.storedPortrait=partner.portrait;
  if (editTarget) {
    const oldPortrait=editTarget.portrait;
    Object.assign(editTarget,partner);
    setCardArt(cardNodes.get(editTarget),editTarget);
    select(editTarget,false);
    updateProfile(editTarget);
    releaseUnusedUpload(oldPortrait);
    finishEdit('已保存');
  } else {
    partners.push(partner);
    registerPartner(partner);
    updateGalleryControls();
    editor.close();
    select(partner,true);
    companionMotion.reveal(cardNodes.get(partner));
  }
};

const styleSwitches=['narration','segmentedReplies'];
const loreArea=get('lore-items');
function countLore() {
  get('lore-count').textContent=String(loreArea.childElementCount);
  get('add-lore').disabled=loreArea.childElementCount>=40;
}
function loreEditor(item) {
  const row=make('div','world-row');
  const fields={};
  for(const [key,prompt,max] of [['title','标题',100],['keywords','关键词，用逗号分隔',640],['content','关联的背景和兴趣',2000]]){
    const value=make(key==='content'?'textarea':'input');
    value.dataset.key=key;
    value.value=key==='keywords'?item?.keywords.join('，')||'':item?.[key]||'';
    value.maxLength=max;
    value.placeholder=prompt;
    value.setAttribute('aria-label',prompt);
    fields[key]=value;
    row.append(value);
  }
  const controls=make('div','note-actions');
  const toggle=command('',()=>{
    const enabled=toggle.getAttribute('aria-pressed')!=='true';
    toggle.setAttribute('aria-pressed',String(enabled));
    toggle.textContent=enabled?'已启用':'已停用';
  },'text-action');
  toggle.setAttribute('aria-pressed',String(item?.enabled===false));
  toggle.click();
  controls.append(toggle,command('移除',()=>{row.remove();countLore()},'text-action remove'));
  row.append(controls);
  loreArea.append(row);
  countLore();
  if (!item) fields.title.focus();
}
function readLore() {
  const items=[];
  for(const row of loreArea.children){
    const value=key=>row.querySelector('[data-key='+key+']').value.trim();
    const title=value('title'),content=value('content');
    const keywords=[...new Set(value('keywords').split(/[,，、\n]/u).map(s=>s.trim()).filter(Boolean))];
    if (!title&&!content&&!keywords.length) continue;
    if (!title||!content||!keywords.length||keywords.length>8||keywords.some(word=>word.length>80)){
      showSection(get('section-persona'));
      row.scrollIntoView({block:'center'});
      get('editor-error').textContent='请补全背景和标题，关键词为 1 至 8 个。';
      get('editor-error').hidden=false;
      return;
    }
    items.push({title,keywords,content,enabled:row.querySelector('[aria-pressed]').getAttribute('aria-pressed')==='true'});
  }
  return items;
}
get('add-lore').onclick=()=>loreEditor();

// Preview and save use the same visible fields. A preview never allocates a
// portrait or changes the editor's original draft comparison.
function editorDraft() {
  const prior=identityFor(editTarget);
  // Other sheets may carry older values. Submit only the open sheet's fields.
  const changes={};
  for (const key of identityFields) {
    const field=fieldFor(key);
    if (field.closest('[hidden]')) continue;
    const value=field.value.trim();
    if (value || prior[key]!==undefined || key==='roleText') changes[key]=value;
  }
  if (!editTarget) changes.length='adaptive';
  if (!get('world-list').closest('[hidden]')) {
    const lore=readLore();
    if (!lore) return;
    changes.lore=lore;
  }
  if (!fieldFor('enabled').closest('[hidden]')) changes.enabled=fieldFor('enabled').checked;
  if (!get('expression').closest('[hidden]')) {
    changes.length=fieldFor('length').value;
    for (const field of styleSwitches) changes[field]=fieldFor(field).checked;
  }
  return {identity:{...prior,...changes},changes};
}

const trial=get('trial');
const trialInput=get('trial-input');
const trialResult=get('trial-result');
const trialSubmit=get('trial-submit');
let trialDraft;
let runningTrial;
function clearTrialResult() {
  trialResult.hidden=true;
  trialResult.replaceChildren();
  trialResult.classList.remove('delete-status');
}
function trialBusy(busy) {
  trialInput.readOnly=busy;
  get('trial-examples').inert=busy;
  trialSubmit.textContent=busy?'停止':'试一句';
}
function stopTrial() {
  if (!runningTrial)return;
  runningTrial=undefined;
  void portraits.host('trial-stop',{}).catch(()=>{});
  trialBusy(false);
  clearTrialResult();
}
trial.addEventListener('close',()=>{
  if(trial.open)return;
  stopTrial();
  trialInput.value='';
  trialDraft=undefined;
  clearTrialResult();
});
trialInput.oninput=clearTrialResult;
get('try-role').prepend(mark('dialogue'));
get('try-role').onclick=()=>{
  const draft=editorDraft();
  if(!draft)return;
  const group=!get('section-groupPersona').hidden;
  const name=fieldFor('name').value.trim() || '伙伴';
  trialDraft={name,group:fieldFor('group').value,identity:draft.identity,
    role:fieldFor('role').value.trim(),bio:fieldFor('description').value.trim(),
    audience:group?'group':'direct'};
  get('trial-title').textContent=group?'群聊试答':'角色试聊';
  get('trial-help').textContent=(group?'只用公开人设。':'使用当前草稿。')+
    '每次调用一次 DSH 默认模型，不读写记忆，不创建会话，也不发送到渠道。';
  const samples=group?[['聊计划','周末有什么好玩的？'],['群里求助','有人可以帮我想想办法吗？']]:
    [['求安慰','今天有点累，只想让你陪我一会儿。'],['聊日常','刚到家，今天过得怎么样？'],['想办法','明天要上台了，我有点紧张，能给我个建议吗？']];
  get('trial-examples').replaceChildren(...samples.map(([label,value])=>command(label,()=>{
    trialInput.value=value;
    clearTrialResult();
    trialInput.focus();
  },'outline')));
  trialInput.value=samples[0][1];
  clearTrialResult();
  trialBusy(false);
  trial.showModal();
};
trialSubmit.onclick=async()=>{
  if(runningTrial)return stopTrial();
  const prompt=trialInput.value.trim();
  if(!trialDraft||!prompt){trialInput.focus();return}
  const data=runningTrial={...trialDraft,prompt};
  trialBusy(true);
  clearTrialResult();
  trialResult.hidden=false;
  trialResult.textContent='正在试答…';
  try{
    const {reply}=await portraits.host('trial',data);
    if(runningTrial!==data||!trial.open)return;
    trialResult.replaceChildren(make('strong','',data.name),make('p','',reply));
  }catch(e){
    if(runningTrial!==data||!trial.open)return;
    trialResult.classList.add('delete-status');
    trialResult.textContent=e.message;
  }finally{
    if(runningTrial===data){
      runningTrial=undefined;
      trialBusy(false);
      trialResult.scrollIntoView({block:'nearest'});
    }
  }
};
