'use strict';

const identityFields=['drive','roleText','instructions','initialRelation','address','voice','boundary','chatStyle'];
const fieldFor=key=>key==='lore'?get('lore-hint'):get('partner-'+key);
const wakeAliasInput=fieldFor('wakeAliases');
wakeAliasInput.oninput=()=>{
  if (!wakeAliasInput.hasAttribute('aria-invalid')) return;
  wakeAliasInput.removeAttribute('aria-invalid');
  get('editor-error').hidden=true;
};
const legacyToggle=get('role-legacy-toggle');
function showLegacyRole(open) {
  get('role-legacy').hidden=!open;
  legacyToggle.setAttribute('aria-expanded',String(open));
  legacyToggle.textContent=open?'收起旧群聊设定':'查看旧群聊设定';
}
legacyToggle.onclick=()=>showLegacyRole(get('role-legacy').hidden);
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
function focusField(key) {
  const field=fieldFor(key);
  const fold=field.closest('details');
  if (fold) fold.open=true;
  field.focus({preventScroll:true});
  const bounds=field.getBoundingClientRect(),viewport=scroller.getBoundingClientRect();
  if (bounds.top<viewport.top || bounds.bottom>viewport.bottom) {
    field.scrollIntoView({block:'center'});
  }
}
const customReply=fieldFor('chatStyleEnabled');
function showReplyMode(){
  get('reply-details').hidden=!customReply.checked;
  get('reply-mode').textContent=customReply.checked?'描述伙伴说话时的口吻和节奏':'使用 Anima Brain 默认表达，保留已填内容';
}
function showHabitCount(){
  const mind=editTarget?.mind;
  get('reply-habits-count').textContent=mind?.policy==='paused'?'记忆已暂停':(mind?.habits||0)+' 条';
  const grid=get('reply-categories');
  if(!grid.childElementCount)for(const key of ['response','example']){
    const button=command('',()=>openReplyHabits(key),'reply-category');
    button.dataset.replyKind=key;
    button.setAttribute('aria-haspopup','dialog');
    button.append(make('span','',habitKinds[key][0]),make('small','reply-count'));
    grid.append(button);
  }
  for(const button of grid.children){
    const count=mind?.habitCounts?.[button.dataset.replyKind];
    button.querySelector('.reply-count').textContent=count?count+' 条':'＋';
  }
}
customReply.onchange=showReplyMode;
function openReplyHabits(key){
  if(!editTarget || editTarget!==profilePartner)return;
  void openMind('habits',undefined,key);
  setSettingsBack(inspector,()=>inspector.close(),'返回表达方式');
  inspector.addEventListener('close',showHabitCount,{once:true});
}
get('reply-habits').onclick=()=>openReplyHabits();
function openEditor(partner,key='name',back) {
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
  wakeAliasInput.removeAttribute('aria-invalid');
  wakeAliasInput.value=(identity.wakeAliases||[]).join('，');
  get('role-address-title').textContent=partner?'专属关系':'专属称呼与关系';
  // Preserve the original group text as a read-only fallback. Only roleText is edited.
  get('role-legacy-text').textContent=identity.groupPersona||'';
  legacyToggle.hidden=!identity.groupPersona;
  showLegacyRole(false);
  for (const field of identityFields) fieldFor(field).value=identity[field] || '';
  fieldFor('enabled').checked=identity.enabled!==false;
  fieldFor('forceBackground').checked=identity.forceBackground!==false;
  for (const field of styleSwitches) fieldFor(field).checked=identity[field]??(field==='narration');
  fieldFor('length').value=identity.length || 'adaptive';
  get('legacy-style').hidden=!identity.voice;
  customReply.checked=identity.chatStyleEnabled??Boolean(identity.chatStyle);
  showReplyMode();
  if(fieldFor(key).closest('#expression'))showHabitCount();
  if(key==='chatStyle' && !customReply.checked) key='chatStyleEnabled';
  // Creation reuses the same fields. Editing only exposes one section.
  const section=fieldFor(key).closest('section');
  for (const item of scroller.children) {
    item.hidden=partner?item!==section:!['section-basic','section-role','section-address'].includes(item.id);
  }
  get('editor-title').textContent=partner?section.dataset.title:'创建伙伴';
  get('profile-extras').hidden=!partner;
  get('legacy-role').hidden=!fieldFor('role').value;
  get('legacy-drive').hidden=!identity.drive;
  get('legacy-boundary').hidden=!identity.boundary;
  get('address-fields').open=!!partner;
  get('address-fields').querySelector('summary').hidden=!!partner;
  for (const id of ['agreements','world-list']) {
    get(id).hidden=!partner;
    get(id).open=false;
  }
  get('try-role').hidden=!!partner && ['section-basic','section-persona'].includes(section.id);
  fieldFor('roleText').rows=partner?7:4;
  updateAgreementState();
  loreArea.replaceChildren();
  if (!get('world-list').closest('[hidden]')) for(const item of identity.lore || []) loreEditor(item);
  countLore();
  originalLore=draftValue(loreArea);
  if (!get('section-basic').hidden) picker.open(partner);
  else {
    picker.reset();
    get('portrait-picker').hidden=true;
    get('save').disabled=false;
  }
  get('editor-error').hidden=true;
  get('save').textContent=partner?'保存':'创建伙伴';
  rememberDraft(editor,partner?section:scroller);
  editor.showModal();
  scroller.scrollTop=0;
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
async function savePartner(partner,identity,creating=false,image,ownerPhoto) {
  const result=await portraits.host('save-partner',{entry:serializePartner(partner),creating,
    version:partner.version,identity,image,ownerPhoto});
  localEpoch++;
  partner.version=result.version;
  (preferences[partner.id] ??= {}).identity={...identityFor(partner),...identity};
  if (ownerPhoto!==undefined) preferences[partner.id].hasOwnerPhoto=!!ownerPhoto;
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
    await savePartner(partner,draft.changes,!editTarget,chosen.image,picker.ownerPhoto());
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
function updateAgreementState() {
  const filled=fieldFor('instructions').value.trim() || fieldFor('boundary').value.trim();
  get('agreement-state').textContent=filled?'已设置':'选填';
}
get('agreements').addEventListener('input',updateAgreementState);
const loreArea=get('lore-items');
let originalLore;
function countLore() {
  get('lore-count').textContent=loreArea.childElementCount?loreArea.childElementCount+' 条':'选填';
  get('add-lore').disabled=loreArea.childElementCount>=40;
}
function loreEditor(item) {
  const row=make('div','world-row');
  const fields={};
  for(const [key,prompt,max] of [['title','标题',100],['keywords','关键词，用逗号分隔',640],['content','关联的背景和兴趣',2000]]){
    const value=make(key==='content'?'textarea':'input');
    value.dataset.key=key;
    value.value=key==='keywords'?item?.keywords.join('，')||'':item?.[key]||'';
    // Old imports may contain punctuation inside a single keyword.
    if (key==='keywords' && item) {
      value.defaultValue=value.value;
      value.originalKeywords=item.keywords;
    }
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
    const field=row.querySelector('[data-key=keywords]');
    const keywords=field.originalKeywords && field.value===field.defaultValue
      ? field.originalKeywords
      : [...new Set(value('keywords').split(/[,，、\n]/u).map(s=>s.trim()).filter(Boolean))];
    if (!title&&!content&&!keywords.length) continue;
    if (!title||!content||!keywords.length||keywords.length>8||keywords.some(word=>word.length>80)){
      get('world-list').open=true;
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
  if (!wakeAliasInput.closest('[hidden]') && wakeAliasInput.value!==(prior.wakeAliases||[]).join('，')) {
    try {
      changes.wakeAliases=wakeRules.normalizeWakeAliases(wakeAliasInput.value.split(/[,，、]/u).map(s=>s.trim()).filter(Boolean));
    } catch (error) {
      wakeAliasInput.setAttribute('aria-invalid','true');
      get('editor-error').textContent=error.message;
      get('editor-error').hidden=false;
      focusField('wakeAliases');
      return;
    }
  }
  for (const key of identityFields) {
    const field=fieldFor(key);
    if (key==='chatStyle' ? get('expression').hidden : field.closest('[hidden]')) continue;
    const value=field.value.trim();
    if (value!==(prior[key]||'').replace(/\r\n?/g,'\n') || (!editTarget && key==='roleText')) changes[key]=value;
  }
  if (!editTarget) changes.length='adaptive';
  if (!get('world-list').closest('[hidden]') && draftValue(loreArea)!==originalLore) {
    const lore=readLore();
    if (!lore) return;
    changes.lore=lore;
  }
  if (!fieldFor('enabled').closest('[hidden]')) changes.enabled=fieldFor('enabled').checked;
  const background=fieldFor('forceBackground');
  if (!background.closest('[hidden]') && background.checked!==(prior.forceBackground!==false)) changes.forceBackground=background.checked;
  if (!get('expression').closest('[hidden]')) {
    changes.length=fieldFor('length').value;
    changes.chatStyleEnabled=customReply.checked;
    for (const field of styleSwitches) changes[field]=fieldFor(field).checked;
  }
  return {identity:{...prior,...changes},changes};
}

const trial=get('trial');
const trialInput=get('trial-input');
const trialAudience=get('trial-audience');
const trialResult=get('trial-result');
const trialSubmit=get('trial-submit');
const trialHabits=get('trial-habits');
trialHabits.onchange=clearTrialResult;
let trialDraft;
let runningTrial;
function clearTrialResult() {
  trialResult.hidden=true;
  trialResult.replaceChildren();
  trialResult.classList.remove('delete-status');
}
function trialBusy(busy) {
  trialInput.readOnly=busy;
  trialHabits.disabled=busy;
  trialAudience.inert=busy;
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
get('try-role').onclick=()=>openTrial('direct');
function openTrial(audience) {
  const draft=editorDraft();
  if(!draft)return;
  const name=fieldFor('name').value.trim() || '伙伴';
  trialDraft={name,group:fieldFor('group').value,identity:draft.identity,
    role:fieldFor('role').value.trim(),bio:fieldFor('description').value.trim()};
  trialInput.value='';
  trialBusy(false);
  trialHabits.checked=false;
  chooseTrialAudience(audience);
  trial.showModal();
}
const trialScenes={
  direct:{
    title:'角色试聊',label:'你想对伙伴说',help:'使用当前草稿，可先试聊再保存。',
    samples:[['求安慰','今天有点累，只想让你陪我一会儿。'],['聊日常','刚到家，今天过得怎么样？'],['想办法','明天要上台了，我有点紧张，能给我个建议吗？']]
  },
  group:{
    title:'群聊试答',label:'群友对伙伴说',help:'只使用可公开的人物设定，不带入私聊偏好、专属称呼和关系。',
    samples:[['聊计划','周末有什么好玩的？'],['群里求助','有人可以帮我想想办法吗？']]
  },
  ambient:{
    title:'主动接话试聊',label:'群友随口说',help:'模拟一条已通过本地筛选的群消息。伙伴可以接话，也可以旁听。不带入群聊历史和伙伴的真实心情。',
    samples:[['分享近况','今天总算把那台旧相机修好了。'],['聊日常','下楼买个菜，回来淋了一身雨。']]
  }
};
for(const button of trialAudience.children)button.onclick=()=>chooseTrialAudience(button.dataset.audience);
function chooseTrialAudience(audience) {
  if(!trialDraft || runningTrial || trialDraft.audience===audience)return;
  trialDraft.audience=audience;
  const {title,label,help,samples}=trialScenes[audience];
  for(const button of trialAudience.children)button.setAttribute('aria-pressed',String(button.dataset.audience===audience));
  get('trial-title').textContent=title;
  get('trial-label').textContent=label;
  get('trial-habit-option').hidden=audience!=='direct'||!editTarget?.mind?.habits||editTarget.mind.policy==='paused';
  get('trial-help').textContent=help+'调用一次 DSH 默认模型，不读取对话历史，不写入记忆，也不发送到渠道。';
  const preset=value=>{trialInput.value=trialInput.defaultValue=value};
  get('trial-examples').replaceChildren(...samples.map(([label,value])=>command(label,()=>{
    preset(value);
    clearTrialResult();
    trialInput.focus();
  },'outline')));
  if(!trialInput.value || trialInput.value===trialInput.defaultValue)preset(samples[0][1]);
  clearTrialResult();
}
trialSubmit.onclick=async()=>{
  if(runningTrial)return stopTrial();
  const prompt=trialInput.value.trim();
  if(!trialDraft||!prompt){trialInput.focus();return}
  const data=runningTrial={...trialDraft,prompt,
    ...(!get('trial-habit-option').hidden && trialHabits.checked && {habitsFor:editTarget.id})};
  trialBusy(true);
  clearTrialResult();
  trialResult.hidden=false;
  trialResult.textContent='正在试答…';
  try{
    const {reply}=await portraits.host('trial',data);
    if(runningTrial!==data||!trial.open)return;
    if(data.audience==='ambient' && reply==='')trialResult.textContent='这轮没有接话。';
    else trialResult.replaceChildren(make('strong','',data.name),make('p','',reply));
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
