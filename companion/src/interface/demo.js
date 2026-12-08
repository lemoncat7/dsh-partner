'use strict';

const appearances = {
  female: { color:'#cfbddf', spaceTheme:'violet' },
  male: { color:'#b5c7dc', spaceTheme:'blue' },
  child: { color:'#cad8ae', spaceTheme:'olive' },
};
const get = id => document.getElementById(id);
const galleryView = get('gallery-view');
const profile = get('profile');
const deck = get('deck');
const cards = get('cards');
const create = get('create');
const createFirst = get('create-first');
const pin = get('pin');
const cardCurrent = get('card-current');
const cardTotal = get('card-total');
const galleryTicks = get('gallery-ticks');
const galleryNote = get('gallery-note');
const galleryPlace = get('gallery-place');
const galleryIntro = get('gallery-intro');
const galleryPortrait = get('gallery-portrait');
const selectionStatus = get('selected');
const editor = get('editor');
const editForm = get('edit-form');
const picker = makePortraitPicker();
const inspector = get('inspect');
const deleteDialog = get('delete-partner');
const deleteConfirm = get('delete-confirm');
const deleteCancel = get('delete-cancel');
const deleteStatus = get('delete-status');
const tabs = [...get('profile-tabs').querySelectorAll('button')];
const cardNodes = new Map();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let visibleSlots = new Map();
let displayedIndex = -1;
let displayedFirstSlot;
let deckPosition = 0;
let drag;
let deckFrame = 0;
let deckGeometry;
let coasting = false;
let suppressClick = false;
let numberAnimation;
let galleryAppearance;
let visibleAppearance;
let portraitRevision = 0;

let saved = {};
try { saved = JSON.parse(initialState) || {}; } catch {}
const reviewFocus = saved.reviewFocus;
delete saved.reviewFocus;
const preferences = saved.preferences && typeof saved.preferences === 'object' ? saved.preferences : {};
const cleanText = (value, fallback, max) => typeof value === 'string' ? value.trim().slice(0,max) || fallback : fallback;
const isReviewPartner = id => id.startsWith('new-review-');
const partners = [];
function restorePartner(item) {
  const group = item?.group === 'boy' || item?.group === 'girl' ? 'child' : item?.group;
  if (!item || typeof item.id !== 'string' || !item.id.startsWith('new-') || !Object.hasOwn(appearances,group)) return;
  const level = isReviewPartner(item.id) && Number.isInteger(item.reviewLevel) &&
    item.reviewLevel >= 1 && item.reviewLevel <= 5 ? item.reviewLevel : 1;
  return {id:item.id,level,version:item.version,storedPortrait:item.portrait,...partnerAppearance(group,item),
    name:cleanText(item.name,'新伙伴',20),role:cleanText(item.role,'',32),bio:cleanText(item.bio,'',180)};
}
for (const item of saved.created || []) {
  const partner=restorePartner(item);
  if (partner && !partners.some(p=>p.id===partner.id)) partners.push(partner);
}
const oldFirst = partners.findIndex(partner => partner.id === saved.first);
if (oldFirst > 0) partners.unshift(partners.splice(oldFirst,1)[0]);

let selected = partners.find(partner => partner.id === reviewFocus) || partners[0];
let profilePartner = null;
let editTarget = null;
let editorPartnerId;
let activeTab = 'overview';
let memoryFilter = '全部';
let activityFilter = '全部';
let pendingChat;
let pendingDeletion;

function enterProfile() {
  if (!profile.hidden || !selected) return;
  companionMotion.open(galleryView,profile,cardNodes.get(selected),() => openProfile(selected));
}

function leaveProfile(animate = true) {
  if (profile.hidden) return;
  const card = cardNodes.get(selected);
  const show = () => {
    profile.hidden = true;
    galleryView.hidden = false;
    profilePartner = null;
    window.scrollTo(0,0);
    (card || createFirst).focus({preventScroll:true});
  };
  if (animate) companionMotion.close(galleryView,profile,card,show);
  else {
    companionMotion.stop();
    show();
  }
}

function make(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function artwork(id, className) {
  const img = make('img',className);
  img.alt = '';
  img.decoding = 'async';
  img.draggable = false;
  img.dataset.portrait = id;
  const cached = portraits.cached(id);
  if (cached) img.src = cached;
  else {
    img.src = bundledImages.get('unassigned');
    void portraits.url(id).then(src => { img.src=src; },() => { img.dataset.failed=''; });
  }
  return img;
}

function silhouette(partner) {
  const figure = make('span','silhouette ' + partner.group);
  figure.style.setProperty('--figure-tone',partner.color);
  figure.style.setProperty('--figure-mask','url("' + bundledImages.get('unassigned') + '")');
  return figure;
}

function partnerAppearance(group, item) {
  const {color} = appearances[group];
  if (item.appearance === 'upload' && portraits.uploaded(item.portrait)) {
    return {group,color,appearance:'upload',portrait:item.portrait,cutout:item.cutout === true};
  }
  const portrait = portraits.belongs(group,item.portrait) ? item.portrait : portraits.legacy(item.group,item.id);
  return {group,color,appearance:'random',portrait,cutout:true};
}

function serializePartner({id,group,name,role,bio,appearance,portrait,cutout,level}) {
  return {id,group,name,role,bio,appearance,portrait,cutout,reviewLevel:isReviewPartner(id) ? level : undefined};
}

function releaseUnusedUpload(id) {
  if (portraits.uploaded(id) && !partners.some(partner=>partner.portrait===id)) portraits.forget(id);
}

function setCardArt(card, partner) {
  const appearance = partner.portrait;
  const surface = card.firstElementChild;
  if (!surface.firstChild) {
    const frame = make('span','card-frame');
    const top = rankLayer('frameTop');
    const figure = make('span','card-figure');
    const bottom = rankLayer('engraving');
    surface.append(frame,make('span','rank-halo'),top,figure,bottom,make('span','rank-line'));
  }
  if (surface.dataset.appearance !== appearance || surface.querySelector('img[data-failed]')) {
    surface.dataset.appearance = appearance;
    surface.querySelector('.card-figure').replaceChildren(artwork(appearance,'card-portrait'));
  }
  const frameKey = partner.group + partner.level;
  if (surface.dataset.frame !== frameKey) {
    surface.dataset.frame = frameKey;
    drawRankFrame(surface,partner);
  }
  card.dataset.level = String(partner.level);
  card.toggleAttribute('data-portrait',Boolean(partner.portrait));
  card.toggleAttribute('data-cutout',partner.cutout);
  card.style.setProperty('--accent',partner.color);
}

function rankLayer(className) {
  const layer = document.createElementNS('http://www.w3.org/2000/svg','svg');
  layer.setAttribute('viewBox','0 0 450 610');
  layer.setAttribute('class',className);
  return layer;
}

function setCardLabel(card, partner, active) {
  const caption = card.querySelector('.card-caption');
  const name = caption.querySelector('strong');
  const level = caption.querySelector('.level');
  const levelText = 'Lv. ' + partner.level;
  if (name.textContent !== partner.name) name.textContent = partner.name;
  if (level.textContent !== levelText) level.textContent = levelText;
  card.setAttribute('aria-label',(active ? '进入' : '选择') + partner.name + '，亲密度 ' + partner.level + ' 级');
}

function registerPartner(partner) {
  const card = make('button','card');
  card.type = 'button';
  card.dataset.partner = partner.id;
  card.dataset.slot = 'off';
  card.setAttribute('aria-hidden','true');
  card.tabIndex = -1;
  const art = make('span','card-art');
  art.setAttribute('aria-hidden','true');
  const caption = make('span','card-caption');
  caption.setAttribute('aria-hidden','true');
  caption.append(make('strong','',partner.name),make('span','level','Lv. ' + partner.level));
  card.append(art,caption);
  card.onclick = () => {
    if (deck.classList.contains('moving')) return;
    if (selected === partner) enterProfile();
    else cycle(visibleSlots.get(card),true);
  };
  cards.append(card);
  cardNodes.set(partner,card);
}

function wrapIndex(index) {
  return ((index % partners.length) + partners.length) % partners.length;
}

function updateGalleryControls() {
  const empty = partners.length === 0;
  deck.dataset.count = partners.length;
  deck.style.setProperty('--seam',partners.length / 2);
  create.hidden = empty;
  createFirst.hidden = !empty;
  galleryNote.hidden = empty;
  get('gallery-guide').hidden = empty;
  if (empty) deck.removeAttribute('aria-describedby');
  else deck.setAttribute('aria-describedby','card-guide');
  get('card-gesture').textContent = partners.length > 1 ? '拖动换卡，点中间进入' : '点击卡片进入';
  get('card-shortcuts').textContent = partners.length > 1 ? '。也可用方向键换卡，回车进入。' : '。也可按回车进入。';
}

function showGalleryPortrait(partner) {
  const appearance = partner.portrait;
  if (galleryAppearance === appearance) return;
  galleryAppearance = appearance;
  const revision = ++portraitRevision;
  if (visibleAppearance === appearance) return;

  async function reveal() {
    let image;
    try {
      await portraits.url(appearance);
      if (revision !== portraitRevision) return;
      image = artwork(appearance);
      await image.decode();
    } catch { image = silhouette(partner); }
    if (revision !== portraitRevision) return;
    visibleAppearance = image instanceof HTMLImageElement ? appearance : undefined;
    if (!visibleAppearance) galleryAppearance = undefined;
    while (galleryPortrait.childElementCount > 1) galleryPortrait.firstElementChild.remove();
    const previous = galleryPortrait.lastElementChild;
    const layer = make('div','gallery-portrait-layer');
    if (image.classList.contains('silhouette')) layer.classList.add('silhouette-layer');
    layer.append(image);
    if (previous && !reducedMotion.matches) {
      previous.classList.add('receding');
      setTimeout(() => previous.remove(),330);
    } else {
      previous?.remove();
    }
    galleryPortrait.append(layer);
  }

  void reveal();
}

function updatePager(index) {
  if (displayedIndex !== index) {
    cardCurrent.textContent = index + 1;
    numberAnimation?.cancel();
    if (displayedIndex >= 0 && !reducedMotion.matches && typeof cardCurrent.animate === 'function') {
      const delta = index - displayedIndex;
      const direction = Math.sign(Math.abs(delta) > partners.length / 2 ? -delta : delta);
      numberAnimation = cardCurrent.animate(
        [{transform:'translateY(' + direction * .45 + 'em)',opacity:.56},{transform:'translateY(0)',opacity:1}],
        {duration:195,easing:'cubic-bezier(.22,.8,.25,1)'},
      );
    }
  }
  const total = String(partners.length);
  if (cardTotal.textContent !== total) cardTotal.textContent = total;
}

function updateGalleryPreview(partner) {
  const intro = preferences[partner.id]?.identity?.drive || partner.bio;
  if (galleryIntro.textContent !== intro) galleryIntro.textContent = intro;
  if (!galleryPlace.textContent) galleryPlace.textContent = '角色设定';
  galleryNote.toggleAttribute('data-empty',!intro);
  showGalleryPortrait(partner);
}

function layoutCards(position, moving = false) {
  const anchor = Math.round(position);
  const activeIndex = wrapIndex(anchor);
  const offset = position - anchor;
  // Each card gets one slot. At the seam of an even deck, use the nearer side.
  const first = partners.length === 2 && !offset
    ? -activeIndex
    : Math.max(-3,Math.ceil(offset - partners.length / 2));
  if (moving && displayedIndex === activeIndex && displayedFirstSlot === first) return;
  const last = Math.min(3,first + partners.length - 1);
  const nextSlots = new Map();
  for (let slot = first; slot <= last; slot++) {
    const partner = partners[wrapIndex(activeIndex + slot)];
    const card = cardNodes.get(partner);
    const oldSlot = visibleSlots.get(card);
    if (oldSlot !== slot) {
      card.toggleAttribute('data-wrap',oldSlot !== undefined && Math.abs(slot - oldSlot) > 3);
      card.dataset.slot = slot;
    } else if (card.hasAttribute('data-wrap')) {
      card.removeAttribute('data-wrap');
    }
    if (!moving) card.style.setProperty('--slot',slot);
    if (!card.firstElementChild.dataset.appearance || (oldSlot === undefined && card.querySelector('img[data-failed]'))) setCardArt(card,partner);
    nextSlots.set(card,slot);
  }
  for (const card of visibleSlots.keys()) {
    if (nextSlots.has(card)) continue;
    card.dataset.slot = 'off';
    card.style.removeProperty('transform');
    card.style.removeProperty('opacity');
  }
  visibleSlots = nextSlots;
  updatePager(activeIndex);
  displayedIndex = activeIndex;
  displayedFirstSlot = first;
}

function select(partner, focusCard) {
  selected = partner;
  galleryView.style.setProperty('--gallery-accent',partner.color);
  const activeIndex = partners.indexOf(partner);
  deckPosition = activeIndex;
  layoutCards(activeIndex);
  if (cardNodes.get(partner).querySelector('img[data-failed]')) setCardArt(cardNodes.get(partner),partner);
  updateGalleryPreview(partner);
  for (const item of partners) {
    const card = cardNodes.get(item);
    const active = item === partner;
    const distance = Math.abs(visibleSlots.get(card) ?? Infinity);
    const visible = distance <= 2 && (partners.length !== 4 || distance < 2);
    card.tabIndex = active ? 0 : -1;
    card.setAttribute('aria-hidden',String(!visible));
    setCardLabel(card,item,active);
  }
  pin.hidden = activeIndex === 0;
  selectionStatus.textContent = partner.name + '，第 ' + (activeIndex + 1) + ' 张，共 ' + partners.length + ' 张';
  if (focusCard) cardNodes.get(partner).focus({ preventScroll: true });
}

function cycle(direction, focusCard = false) {
  stopDeck();
  const target = partners.indexOf(selected) + direction;
  if (reducedMotion.matches || partners.length >= 7) {
    select(partners[wrapIndex(target)],focusCard);
    return;
  }
  deck.classList.add('moving');
  coastTo(target,0,focusCard);
}

function preferenceForm(form, changes, saved) {
  const status=make('p','delete-status');
  status.setAttribute('role','alert');
  status.hidden=true;
  form.append(status);
  form.onsubmit=async event=>{
    event.preventDefault();
    if (form.inert) return;
    const partner=profilePartner;
    const values=changes();
    form.inert=true;
    status.hidden=true;
    try {
      await portraits.host('preferences',{id:partner.id,changes:values});
      localEpoch++;
      const options=currentOptions(partner);
      for (const [key,value] of Object.entries(values)) {
        options[key]=key==='corrections' || key==='channels' ? {...options[key],...value}:value;
      }
      if (profilePartner===partner && form.isConnected) saved();
    } catch (error) {
      status.textContent=error.message;
      status.hidden=false;
    } finally { form.inert=false; }
  };
}

const memoryKinds = ['全部','共同经历','偏好','约定'];
const activityKinds = ['全部','进行中','对话','记忆'];
const memoryModes = { review: '确认后收录', automatic: '自动收录', paused: '暂停收录' };
const spaceThemes = { violet:'暮紫', blue:'深海蓝', olive:'青苔绿' };

function sampleFor(partner = profilePartner) {
  return profileSamples[partner.id] || {};
}

function currentOptions(partner = profilePartner) {
  return preferences[partner.id] ??= {};
}

function spaceThemeFor(partner) {
  const theme = preferences[partner.id]?.spaceTheme;
  return Object.hasOwn(spaceThemes,theme) ? theme : appearances[partner.group].spaceTheme;
}

function makeButton(label, method, className = 'text-action') {
  const button = make('button',className,label);
  button.type = 'button';
  button.onclick = method;
  return button;
}

function record(title, copy, date, heading = 'h3') {
  const item = make('article','record');
  const label = make(heading,'',title);
  if (date) label.append(make('time','',date));
  item.append(label,make('p','',copy));
  return item;
}

function paneHeading(title, button) {
  const header = make('header','pane-heading');
  header.append(make('h3','',title));
  if (button) header.append(button);
  return header;
}

function factGrid(data) {
  const list = make('dl','fact-grid');
  for (const [label,value] of data) {
    const row = make('div');
    row.append(make('dt','',label),make('dd','',value));
    list.append(row);
  }
  return list;
}

function profileSetting(field, partner = profilePartner) {
  return preferences[partner.id]?.identity?.[field] ?? sampleFor(partner)[field] ?? '';
}

function memoryText(memory) {
  return currentOptions().corrections?.[memory.id] ?? memory.detail;
}

function inspectDialog(title, nodes) {
  get('inspect-title').textContent = title;
  get('inspect-body').replaceChildren(...nodes);
  if (!inspector.open) inspector.showModal();
}

function renderCurrentTab() {
  updateMood();
  const renders = { overview: renderOverview, activity: renderActivity, memory: renderMemory, identity: renderIdentity, channels: renderChannels };
  get(activeTab).replaceChildren(...renders[activeTab]());
}

function chooseTab(id, focus = false) {
  const contentTop = get('profile-content').getBoundingClientRect().top + window.scrollY;
  const stickyOffset = get('profile-bar').offsetHeight;
  const contentScroll = Math.max(0,contentTop - stickyOffset);
  const restoreScroll = window.scrollY > contentScroll;
  activeTab = id;
  for (const tab of tabs) {
    const picked = tab.getAttribute('aria-controls') === id;
    tab.setAttribute('aria-selected',String(picked));
    tab.tabIndex = picked ? 0 : -1;
    get(tab.getAttribute('aria-controls')).hidden = !picked;
    if (picked && focus) tab.focus({ preventScroll: true });
  }
  renderCurrentTab();
  if (restoreScroll) window.scrollTo(0,contentScroll);
}

function updateProfile(partner) {
  const heading = get('profile-name');
  heading.textContent = partner.name;
  heading.classList.toggle('long-name',[...partner.name].length > 7);
  const bio = get('profile-bio');
  bio.textContent = partner.bio;
  bio.hidden = !partner.bio;
  get('affinity').textContent = '亲密度 Lv.' + partner.level;
  get('profile-sample').hidden = !Object.hasOwn(profileSamples,partner.id);
  get('talk').firstChild.textContent = nativeLinks.includes(partner.id) ? '继续对话' : '开始对话';
  get('portrait-art').replaceChildren(artwork(partner.portrait));
  get('chat-status').hidden = true;
  get('talk').disabled = Boolean(pendingChat);
  profile.style.setProperty('--accent',partner.color);
  profile.dataset.spaceTheme = spaceThemeFor(partner);
}

function updateMood() {
  const mood = get('profile-mood');
  const sample = sampleFor();
  mood.hidden = !sample.mood || currentOptions().mood === false;
  if (mood.hidden) return;
  mood.textContent = sample.mood;
  mood.setAttribute('aria-label','伙伴情绪 · ' + sample.mood);
  mood.onclick = () => inspectDialog('伙伴情绪',[
    record(sample.mood,sample.moodNote),
    make('p','inspect-note','示例角色状态，可在配置中隐藏。'),
  ]);
}

function openProfile(partner) {
  profilePartner = partner;
  galleryView.hidden = true;
  profile.hidden = false;
  memoryFilter = '全部';
  activityFilter = '全部';
  updateProfile(partner);
  chooseTab('overview');
  window.scrollTo(0,0);
  get('profile-name').focus({preventScroll:true});
}

function showProgress(run) {
  inspectDialog(run.title,[
    factGrid([['状态','进行中'],['最近更新',run.updated]]),record('当前进度',run.detail),
  ]);
}

function runCard(run) {
  const card = record(run.title,run.detail,run.updated);
  card.append(makeButton('查看进展 ↗',() => showProgress(run)));
  return card;
}

function renderOverview() {
  const {run, activity = [], memories = []} = sampleFor();
  const feature = make('section','overview-panel overview-feature');
  const actions = make('div','overview-actions');
  if (run) {
    feature.append(make('p','overview-kicker running','进行中'),make('h3','',run.title),make('p','',run.detail));
    actions.append(makeButton('查看进展 ↗',() => showProgress(run)),make('time','',run.updated));
  } else if (memories.length) {
    const latest = memories[0];
    feature.append(make('p','overview-kicker','最近记忆'),make('h3','',latest.title),make('p','',memoryText(latest)));
    actions.append(makeButton('查看来源 ↗',() => showMemorySource(latest)));
  } else {
    const returning = nativeLinks.includes(profilePartner.id);
    feature.append(
      make('p','overview-kicker',returning ? '对话' : '初次见面'),
      make('h3','',returning ? '已关联 DSH 会话' : '认识这位伙伴'),
      make('p','',returning ? '从上方继续对话，接着之前的内容聊。' : '身份里可以补充角色动机、说话方式和相处约定。'),
    );
    actions.append(makeButton('查看身份 ↗',() => chooseTab('identity',true)));
  }
  feature.append(actions);

  const recent = make('section','overview-panel overview-activity');
  const recentHeader = make('header');
  recentHeader.append(make('h3','','最近互动'),makeButton('全部记录 ↗',() => chooseTab('activity',true)));
  recent.append(recentHeader);
  if (activity.length) {
    const list = make('ul','room-recent');
    for (const entry of activity.slice(0,2)) {
      const item = make('li');
      item.append(make('span','',entry.title),make('time','',entry.time));
      list.append(item);
    }
    recent.append(list);
  } else {
    recent.append(make('p','overview-empty','还没有互动记录。'));
  }
  const memory = make('div','overview-memory');
  memory.append(make('p','',memories.length ? memories.length + ' 条共同记忆' : '暂无记忆'),
    makeButton('查看记忆 ↗',() => chooseTab('memory',true)));
  recent.append(memory);
  const layout = make('div','overview-layout');
  layout.append(feature,recent);
  return [layout];
}

function filterGroup(items, value, label, onChoose) {
  const group = make('div','memory-filters');
  group.setAttribute('role','group');
  group.setAttribute('aria-label',label);
  for (const item of items) {
    const button = makeButton(item,() => {
      onChoose(item);
      [...get(activeTab).querySelectorAll('.memory-filters button')].find(node => node.textContent === item)?.focus();
    },'');
    button.setAttribute('aria-pressed',String(item === value));
    group.append(button);
  }
  return group;
}

function renderActivity() {
  const sample = sampleFor();
  const nodes = [
    paneHeading('活动记录'),
    filterGroup(activityKinds,activityFilter,'记录类型',value => { activityFilter = value; renderCurrentTab(); }),
  ];
  if (sample.run && ['全部','进行中'].includes(activityFilter)) nodes.push(runCard(sample.run));
  const events = (sample.activity || []).filter(event => activityFilter === '全部' || event.kind === activityFilter);
  if (events.length) {
    const days = new Map();
    for (const entry of events) {
      if (!days.has(entry.time)) days.set(entry.time,[]);
      days.get(entry.time).push(entry);
    }
    const timeline = make('ol','space-timeline');
    for (const [date,entries] of days) {
      const day = make('li','space-day');
      const posts = make('div','space-posts');
      day.append(make('time','space-date',date),posts);
      for (const entry of entries) {
        const post = record(entry.title,entry.detail,'','h4');
        post.classList.add('space-post');
        post.querySelector('h4').before(make('span','space-post-type',entry.kind));
        const memory = (sample.memories || []).find(entryMemory => entryMemory.id === entry.memory);
        if (memory) post.append(makeButton('查看来源 ↗',() => showMemorySource(memory)));
        posts.append(post);
      }
      timeline.append(day);
    }
    nodes.push(timeline);
  }
  if (nodes.length === 2) nodes.push(record('暂无记录','这个伙伴还没有这类记录。'));
  return nodes;
}

function showMemorySource(memory) {
  inspectDialog('记忆来源',[
    record(memory.title,memoryText(memory)),
    make('p','inspect-copy','DSH 主会话 · ' + memory.date),
    make('blockquote','sample-quote','“' + memory.quote + '”'),
  ]);
}

function editMemory(memory) {
  const form = make('form','inline-form');
  const label = make('label','','记忆内容');
  label.htmlFor = 'memory-edit-value';
  const field = make('textarea');
  field.id = label.htmlFor;
  field.rows = 3;
  field.required = true;
  field.oninput=()=>field.setCustomValidity(field.value.trim() ? '' : '请输入记忆内容。');
  field.maxLength = 240;
  field.value = memoryText(memory);
  const confirm = make('button','primary','保存修正');
  confirm.type = 'submit';
  form.append(label,field,confirm);
  preferenceForm(form,()=>({corrections:{[memory.id]:field.value.trim()}}),()=>{
    inspector.close();
    renderCurrentTab();
    document.getElementById('memory-' + memory.id)?.focus();
    get('profile-feedback').textContent = '记忆已修正';
  });
  inspectDialog('修正记忆',[
    make('p','inspect-note','修正将用于后续相处，仍可查看原句。'),form,
  ]);
  field.focus();
}

function renderMemory() {
  const options = currentOptions();
  const nodes = [
    paneHeading('共同记忆',makeButton('记忆设置',openConfiguration,'outline')),
    filterGroup(memoryKinds,memoryFilter,'记忆类型',value => { memoryFilter = value; renderCurrentTab(); }),
  ];
  const memories = (sampleFor().memories || []).filter(entry => memoryFilter === '全部' || entry.kind === memoryFilter);
  const list = make('div','memory-list');
  for (const entry of memories) {
    const item = record(entry.title,memoryText(entry),'','h4');
    item.classList.add('memory-item');
    item.querySelector('h4').append(make('span','memory-kind',entry.kind));
    const actions = make('div','memory-actions');
    const source = makeButton('查看来源 ↗',() => showMemorySource(entry));
    source.id = 'memory-' + entry.id;
    actions.append(source,makeButton('修正',() => editMemory(entry)),make('span','memory-source',options.corrections?.[entry.id] ? entry.date + ' · 已修正' : entry.date));
    item.append(actions);
    list.append(item);
  }
  if (!memories.length) list.append(record('暂无这类记忆','这里可以查看共同经历、偏好和约定。'));
  nodes.push(list);
  return nodes;
}

function renderIdentity() {
  const partner = profilePartner;
  const nodes = [
    paneHeading('身份设定',makeButton('编辑身份',() => openEditor(partner),'outline')),
    factGrid([
      ['设定简介',partner.bio || partner.role || '待补充'],
      ['角色动机',profileSetting('drive') || '待补充'],
      ['说话方式',profileSetting('voice') || '待补充'],
      ['相处约定',profileSetting('boundary') || '待补充'],
    ]),
  ];
  return nodes;
}

function optionList(label, id, options, selected) {
  const caption = make('label','',label);
  caption.htmlFor = id;
  const select = make('select');
  select.id = id;
  for (const [value, title] of Object.entries(options)) {
    const option = make('option','',title);
    option.value = value;
    select.append(option);
  }
  select.value = selected;
  return [caption,select];
}

function channelSettings(type) {
  const settings = currentOptions();
  const existing = settings.channels?.[type.id] ?? sampleFor().channels?.[type.id];
  const form = make('form','inline-form');
  const [scopeLabel,scope] = optionList('接收范围','channel-scope',{'指定联系人':'指定联系人','指定工作空间':'指定工作空间'},existing?.scope || '指定联系人');
  const isolation = { '独立会话':'独立会话' };
  if (type.id !== 'qq') isolation['延续主会话'] = '延续主会话';
  const [modeLabel,mode] = optionList('会话方式','channel-mode',isolation,existing?.continuity || '独立会话');
  const button = make('button','primary',existing ? '保存草稿' : '添加配置草稿');
  button.type = 'submit';
  form.append(scopeLabel,scope,modeLabel,mode,button);
  preferenceForm(form,()=>({channels:{[type.id]:{scope:scope.value,continuity:mode.value}}}),()=>{
    inspector.close();
    renderCurrentTab();
    document.getElementById('channel-' + type.id)?.focus();
    get('profile-feedback').textContent = type.name + '配置草稿已保存';
  });
  inspectDialog(type.name + '渠道',[
    make('p','inspect-note','这里演示绑定范围与会话方式，正式连接会使用 DSH 里已有的账号。'),form,
  ]);
}

function renderChannels() {
  const connected = {...sampleFor().channels,...currentOptions().channels};
  const list = make('div','channel-list');
  const kinds = [{id:'dsh',name:'DSH',icon:'DSH'},...channelTypes];
  for (const type of kinds) {
    const native = type.id === 'dsh';
    const attachment = connected[type.id];
    const cell = make('article','record channel-item');
    const copy = make('div');
    const title = make('h4','',type.name);
    title.append(make('span','channel-state',native ? '主会话' : attachment ? '配置草稿' : '待配置'));
    const text = native ? '从伙伴主页继续对话' : attachment ? attachment.scope + ' · ' + attachment.continuity : '设置绑定范围与会话方式';
    copy.append(title,make('p','',text));
    cell.append(make('span','channel-icon',type.icon),copy);
    const action = makeButton(native ? '打开' : attachment ? '管理' : '设置',native ? openNativeConversation : () => channelSettings(type),'outline');
    action.id = 'channel-' + type.id;
    action.setAttribute('aria-label',type.name + ' ' + action.textContent);
    cell.append(action);
    list.append(cell);
  }
  return [paneHeading('渠道连接'),list];
}

function openConfiguration() {
  const partner = profilePartner;
  const options = currentOptions();
  const form = make('form','inline-form');
  const [themeLabel,theme] = optionList('小屋主题','space-theme',spaceThemes,spaceThemeFor(partner));
  const [modeLabel,mode] = optionList('记忆收录','memory-mode',memoryModes,options.memoryMode || 'review');
  const moodLabel = make('label','choice');
  const mood = make('input');
  mood.type = 'checkbox';
  mood.checked = options.mood !== false;
  moodLabel.append(mood,'在小屋显示伙伴情绪');
  const submit = make('button','primary','保存配置');
  submit.type = 'submit';
  form.append(themeLabel,theme,moodLabel,modeLabel,mode,submit);
  const initial={mood:mood.checked,memoryMode:mode.value,spaceTheme:theme.value};
  preferenceForm(form,()=>Object.fromEntries(Object.entries({mood:mood.checked,memoryMode:mode.value,spaceTheme:theme.value})
    .filter(([key,value])=>initial[key]!==value)),()=>{
    profile.dataset.spaceTheme = spaceThemeFor(partner);
    inspector.close();
    renderCurrentTab();
    get('profile-feedback').textContent = '配置已保存';
  });
  const features = make('details');
  features.append(make('summary','','扩展能力（预留）'),factGrid([
    ['工具与权限','为这个伙伴接入工具、Skill 和知识库。'],
    ['定时与提醒','设置主动联系、提醒和后台活动。'],
    ['语音与外观','管理立绘、生成服务和语音。'],
  ]));
  const removal = make('div','partner-removal');
  removal.append(makeButton('删除伙伴',() => askToDelete(partner),'delete-link'));
  inspectDialog('伙伴配置',[form,features,removal]);
}

function setDeleteStatus(message, busy = false) {
  deleteStatus.textContent = message;
  deleteStatus.hidden = !message;
  deleteConfirm.disabled = busy;
  deleteCancel.disabled = busy;
}

function askToDelete(partner) {
  get('delete-description').textContent = '将移除「' + partner.name + '」的卡片、身份和配置。已建立的对话可在 DSH 会话列表查看。';
  setDeleteStatus('');
  deleteConfirm.onclick = () => {
    if (pendingDeletion) return;
    const request = String(Date.now()) + '-' + Math.random().toString(36).slice(2,9);
    const timer = setTimeout(() => {
      if (pendingDeletion?.request !== request) return;
      pendingDeletion = undefined;
      setDeleteStatus('未收到保存结果，请重试。');
      deleteConfirm.focus();
    },5000);
    pendingDeletion = {partner,request,timer};
    setDeleteStatus('正在删除…',true);
    window.parent.postMessage({type:'dsh-companions:remove',id:partner.id,request},'*');
  };
  deleteDialog.showModal();
}

function clearGallery() {
  selected = undefined;
  deckPosition = 0;
  displayedIndex = -1;
  galleryAppearance = visibleAppearance = undefined;
  portraitRevision++;
  numberAnimation?.cancel();
  galleryPortrait.replaceChildren();
  galleryView.style.removeProperty('--gallery-accent');
  cardCurrent.textContent = cardTotal.textContent = selectionStatus.textContent = '';
  pin.hidden = true;
}

function removePartner(partner) {
  const index = partners.indexOf(partner);
  if (index < 0) return;
  localEpoch++;
  partners.splice(index,1);
  releaseUnusedUpload(partner.portrait);
  const card = cardNodes.get(partner);
  card.remove();
  cardNodes.delete(partner);
  visibleSlots.delete(card);
  delete preferences[partner.id];
  delete saved.edits?.[partner.id];
  updateGalleryControls();

  const neighbor = partners[Math.min(index,partners.length - 1)];
  if (neighbor) {
    select(neighbor,false);
  } else {
    clearGallery();
  }
  deleteDialog.close();
  inspector.close();
  get('inspect-body').replaceChildren();
  get('portrait-art').replaceChildren();
  leaveProfile(false);
  get('feedback').textContent = '已删除「' + partner.name + '」';
}

deleteDialog.addEventListener('cancel',event => {
  if (pendingDeletion) event.preventDefault();
});

function openNativeConversation() {
  if (!profilePartner || pendingChat) return;
  const partner = profilePartner;
  const request = String(Date.now()) + '-' + Math.random().toString(36).slice(2,9);
  pendingChat = request;
  get('talk').disabled = true;
  const status = get('chat-status');
  status.hidden = false;
  status.textContent = '正在打开 DSH 会话…';
  const role = partner.role === partner.name || partner.role === '新伙伴' ? '' : partner.role;
  const identity = { id: partner.id, name: partner.name, role, bio: partner.bio,
    drive: profileSetting('drive'), voice: profileSetting('voice'), boundary: profileSetting('boundary') };
  window.parent.postMessage({type:'dsh-companions:talk',request,identity},'*');
  setTimeout(() => {
    if (pendingChat !== request) return;
    reportChatFailure('打开会话超时，可以重试。');
  }, 22_000);
}

function reportChatFailure(message) {
  pendingChat = undefined;
  get('talk').disabled = false;
  get('chat-status').hidden = false;
  get('chat-status').textContent = message;
}

window.addEventListener('message',event => {
  if (event.source !== window.parent) return;
  if (event.data?.type === 'dsh-companions:remove-result' && pendingDeletion &&
      event.data.request === pendingDeletion.request) {
    const {partner,timer} = pendingDeletion;
    pendingDeletion = undefined;
    clearTimeout(timer);
    if (typeof event.data.error === 'string') {
      setDeleteStatus(event.data.error);
      deleteConfirm.focus();
    } else {
      setDeleteStatus('');
      removePartner(partner);
    }
    return;
  }
  if (!pendingChat || event.data?.type !== 'dsh-companions:talk-result' ||
      event.data.request !== pendingChat) return;
  // Success leaves this panel and opens the native Conversation.
  if (typeof event.data.error === 'string') reportChatFailure(event.data.error);
});

function openEditor(partner) {
  editTarget = partner;
  editorPartnerId = partner?.id || 'new-'+portraits.uid();
  editor.toggleAttribute('data-profile',Boolean(partner));
  editForm.reset();
  get('partner-name').setCustomValidity('');
  get('editor-title').textContent = partner ? '编辑身份' : '创建伙伴';
  get('partner-name').value = partner?.name || '';
  get('partner-description').value = partner?.bio || '';
  get('partner-group').value = partner?.group || 'female';
  picker.open(partner);
  get('editor-error').hidden = true;
  if (partner) {
    get('partner-drive').value = profileSetting('drive');
    get('partner-voice').value = profileSetting('voice');
    get('partner-boundary').value = profileSetting('boundary');
  }
  get('role-setting').hidden = !partner;
  get('save').textContent = partner ? '保存' : '创建伙伴';
  editor.showModal();
}

createFirst.querySelector('.card-frame').append(silhouette({group:'male',color:'#d4c7dc'}));
for (const partner of partners) registerPartner(partner);
updateGalleryControls();
if (selected) select(selected,false);
create.onclick = createFirst.onclick = () => {
  stopDeck();
  openEditor(null);
};
window.addEventListener('online',() => {
  for (const img of document.querySelectorAll('#gallery-view:not([hidden]) .card:not([data-slot="off"]) img[data-failed], #profile:not([hidden]) #portrait-art img[data-failed]')) {
    img.replaceWith(artwork(img.dataset.portrait,img.className));
  }
  if (selected && !galleryView.hidden && !visibleAppearance) showGalleryPortrait(selected);
});
get('settings').onclick = openConfiguration;
get('talk').onclick = openNativeConversation;
get('back').onclick = () => leaveProfile();
profile.addEventListener('keydown',event => {
  if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    leaveProfile();
  }
});
pin.onclick = async () => {
  const partner=selected;
  if (!partner || partners[0]===partner || pin.disabled) return;
  pin.disabled=true;
  try {
    await portraits.host('pin',{id:partner.id});
    const index=partners.indexOf(partner);
    if (index<0) return;
    localEpoch++;
    partners.unshift(...partners.splice(index,1));
    select(partner,true);
    get('feedback').textContent='已将'+partner.name+'设为第一张';
  } catch (error) { showSyncError(error.message); }
  finally { pin.disabled=false; void refreshIfReady(); }
};
for (const tab of tabs) tab.onclick = () => chooseTab(tab.getAttribute('aria-controls'));
get('profile-tabs').addEventListener('keydown',event => {
  const index = tabs.findIndex(tab => tab.getAttribute('aria-controls') === activeTab);
  let next;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabs.length - 1;
  else return;
  event.preventDefault();
  chooseTab(tabs[next].getAttribute('aria-controls'),true);
});
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});
editor.addEventListener('cancel',event => { if (picker.isSaving()) event.preventDefault(); });
editor.addEventListener('close',() => { picker.reset(); editTarget = null; });
get('partner-name').oninput = event => event.target.setCustomValidity('');
editForm.onsubmit = async event => {
  event.preventDefault();
  if (get('save').disabled || picker.isSaving()) return;
  const nameInput = get('partner-name');
  const name = nameInput.value.trim();
  if (!name) {
    nameInput.setCustomValidity('请输入名字。');
    nameInput.reportValidity();
    return;
  }
  const bio = get('partner-description').value.trim();
  const group = get('partner-group').value;
  const chosen = picker.forSave();
  if (!chosen) return;
  const partner = {...(editTarget || {id:editorPartnerId,level:1,role:''}),
    name,bio,...partnerAppearance(group,chosen)};
  const identity = editTarget ? {
    drive:get('partner-drive').value.trim(),
    voice:get('partner-voice').value.trim(),
    boundary:get('partner-boundary').value.trim(),
  } : undefined;
  const errorBox = get('editor-error');
  errorBox.hidden = true;
  picker.setSaving(true);
  editForm.inert = true;
  try {
    const result=await portraits.host('save-partner',{entry:serializePartner(partner),creating:!editTarget,
      version:editTarget?.version,identity,image:chosen.image});
    partner.version=result.version;
    localEpoch++;
  } catch (error) {
    invalidateRoster();
    errorBox.textContent = error.message || '卡面未保存，请重试。';
    errorBox.hidden = false;
    return;
  } finally {
    editForm.inert = false;
    picker.setSaving(false);
  }
  partner.storedPortrait = partner.portrait;
  if (editTarget) {
    const oldPortrait = editTarget.portrait;
    Object.assign(editTarget,partner);
    currentOptions(editTarget).identity = identity;
    setCardArt(cardNodes.get(editTarget),editTarget);
    select(editTarget,false);
    updateProfile(editTarget);
    releaseUnusedUpload(oldPortrait);
    editor.close();
    renderCurrentTab();
    get('identity').querySelector('button')?.focus();
  } else {
    partners.push(partner);
    registerPartner(partner);
    updateGalleryControls();
    editor.close();
    select(partner,true);
    companionMotion.reveal(cardNodes.get(partner));
  }
};
window.addEventListener('keydown',event => {
  if (partners.length < 2 || galleryView.hidden || galleryView.inert || editor.open || drag ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const onCard = document.activeElement?.classList.contains('card');
  const focusCard = onCard || document.activeElement === pin;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    cycle(event.key === 'ArrowLeft' ? -1 : 1,focusCard);
  } else if (focusCard && (event.key === 'Home' || event.key === 'End')) {
    event.preventDefault();
    stopDeck();
    select(event.key === 'Home' ? partners[0] : partners.at(-1),true);
  }
});

function measureDeck() {
  const style = getComputedStyle(deck);
  const value = name => Number.parseFloat(style.getPropertyValue(name));
  const width = cardNodes.get(selected).offsetWidth;
  return {
    width,near:width * value('--near'),far:width * value('--far'),
    nearY:value('--near-y'),nearShrink:value('--near-shrink'),
    farShrink:value('--far-shrink'),farOpacity:value('--far-opacity'),
  };
}

function paintDeck(position) {
  deckPosition = position;
  const offset = Math.round(position) - position;
  const {near,far,nearY,nearShrink,farShrink,farOpacity} = deckGeometry ??= measureDeck();
  const count = partners.length;
  // Only transforms and opacity change on each frame. The art stays in its own layer.
  layoutCards(position,true);
  for (const [card,slot] of visibleSlots) {
    const relative = slot + offset;
    const nearStep = Math.max(-1,Math.min(1,relative));
    const farStep = relative - nearStep;
    const nearProgress = Math.abs(nearStep);
    const farProgress = Math.abs(farStep);
    const x = near * nearStep + (far - near) * farStep;
    const y = nearY * nearProgress + (37 - nearY) * farProgress;
    const tilt = 8 * nearStep + 6 * farStep;
    const scale = 1 - nearShrink * nearProgress - farShrink * farProgress;
    const distanceOpacity = 1 - .07 * nearProgress - (.93 - farOpacity) * Math.min(1,farProgress)
      - farOpacity * Math.max(0,farProgress - 1);
    const seamOpacity = count <= 5 ? (count / 2 - Math.abs(relative)) * 2 : 1;
    card.style.transform = `translate(-50%,-50%) translate3d(${x}px,${y}px,0) rotate(${tilt}deg) scale(${scale})`;
    card.style.opacity = Math.max(0,Math.min(distanceOpacity,seamOpacity));
  }
  galleryTicks.style.transform = 'translateX(' + offset * 8 + 'px)';
}

function clearDeckFrame() {
  cancelAnimationFrame(deckFrame);
  deckFrame = 0;
  coasting = false;
}

function settleDeck(index, focusCard) {
  clearDeckFrame();
  for (const card of visibleSlots.keys()) {
    card.style.removeProperty('transform');
    card.style.removeProperty('opacity');
  }
  deckGeometry = undefined;
  galleryTicks.style.removeProperty('transform');
  select(partners[wrapIndex(index)],focusCard);
  deck.classList.remove('tracking','dragging','moving');
  void refreshIfReady();
}

function stopDeck() {
  const pointer = drag?.id;
  drag = undefined;
  deck.classList.remove('tracking');
  if (pointer !== undefined && deck.hasPointerCapture(pointer)) deck.releasePointerCapture(pointer);
  if (deck.classList.contains('moving')) {
    suppressClick = true;
    settleDeck(Math.round(deckPosition),document.activeElement?.classList.contains('card'));
  } else {
    deckGeometry = undefined;
  }
}

function coastTo(target, velocity, focusCard = true) {
  const start = deckPosition;
  const travel = target - start;
  if (reducedMotion.matches || Math.abs(travel) < .005) {
    settleDeck(target,focusCard);
    return;
  }
  // Match the release slope, then decelerate continuously into the chosen slot.
  const speed = Math.sign(travel) === Math.sign(velocity) ? Math.abs(velocity) : 0;
  const distance = Math.abs(travel);
  const duration = speed ? Math.max(380,Math.min(1450,2.7 * distance / speed)) : 210;
  const exponent = speed ? Math.max(1.4,Math.min(3.5,speed * duration / distance)) : 3;
  const started = performance.now();
  coasting = true;
  function step(now) {
    const progress = Math.max(0,Math.min(1,(now - started) / duration));
    if (progress === 1) {
      settleDeck(target,focusCard);
      return;
    }
    paintDeck(start + travel * (1 - (1 - progress) ** exponent));
    deckFrame = requestAnimationFrame(step);
  }
  deckFrame = requestAnimationFrame(step);
}

function recordDragSample(state,event) {
  const samples = state.samples;
  const last = samples.at(-1);
  if (last?.x === event.clientX) return;
  const previous = samples.at(-2);
  if (previous && Math.abs(event.clientX-last.x) > 2 && (last.x-previous.x)*(event.clientX-last.x) < 0) {
    samples.splice(0,samples.length-1);
  }
  samples.push({x:event.clientX,time:event.timeStamp});
  while (samples.length > 2 && (samples.length > 32 || event.timeStamp - samples[1].time > 120)) {
    samples.shift();
  }
}

function releaseVelocity(state,event) {
  recordDragSample(state,event);
  const samples = state.samples;
  const last = samples.at(-1);
  const idle = Math.max(0,event.timeStamp-last.time);
  const retained = Math.min(1,Math.max(0,(245-idle)/155));
  const elapsed = Math.max(16,last.time-samples[0].time);
  return retained * Math.max(-.017,Math.min(.017,(samples[0].x-last.x) / elapsed / state.step));
}

deck.addEventListener('pointerdown',event => {
  if (partners.length < 2 || !event.isPrimary || event.button !== 0 || event.target.closest('#pin')) return;
  if (drag) stopDeck();
  const interrupted = coasting;
  if (interrupted) clearDeckFrame();
  suppressClick = interrupted;
  deckGeometry ??= measureDeck();
  if (!reducedMotion.matches) deck.classList.add('tracking');
  drag = {
    id:event.pointerId, x:event.clientX, y:event.clientY,
    start:deckPosition, position:deckPosition, active:false,
    step:deckGeometry.width * .5,
    samples:[],
  };
  recordDragSample(drag,event);
});
window.addEventListener('pointermove',event => {
  if (drag?.id !== event.pointerId) return;
  if (!event.buttons) { endDrag(event); return; }
  const dx = event.clientX - drag.x;
  recordDragSample(drag,event);
  if (!drag.active) {
    const dy = Math.abs(event.clientY - drag.y);
    if (Math.max(Math.abs(dx),dy) < 8) return;
    if (Math.abs(dx) <= dy * 1.25) { stopDeck(); return; }
    drag.active = true;
    deck.classList.add('dragging','moving');
  }
  if (!deck.hasPointerCapture(event.pointerId)) deck.setPointerCapture(event.pointerId);
  drag.position = drag.start - dx / drag.step;
  if (reducedMotion.matches || deckFrame) return;
  deckFrame = requestAnimationFrame(() => {
    deckFrame = 0;
    paintDeck(drag.position);
  });
});

function endDrag(event) {
  if (drag?.id !== event.pointerId) return;
  const released = drag;
  drag = undefined;
  deck.classList.remove('tracking');
  if (!deck.classList.contains('moving')) {
    deckGeometry = undefined;
    return;
  }
  clearDeckFrame();
  deck.classList.remove('dragging');
  suppressClick = true;
  if (event.type === 'pointercancel' || !released.active) {
    coastTo(Math.round(deckPosition),0);
    return;
  }
  const position = released.start - (event.clientX - released.x) / released.step;
  if (reducedMotion.matches) {
    settleDeck(Math.round(position),true);
    return;
  }
  paintDeck(position);
  const velocity = releaseVelocity(released,event);
  const glide = velocity * 460;
  let target = Math.round(position + glide);
  if (Math.abs(glide) > .3 && (target-position)*Math.sign(glide) < Math.abs(glide)*.45) target += Math.sign(glide);
  coastTo(target,velocity);
}

window.addEventListener('pointerup',endDrag);
window.addEventListener('pointercancel',endDrag);
window.addEventListener('pointerdown',event => {
  galleryView.toggleAttribute('data-touch-input',event.pointerType === 'touch');
},{capture:true,passive:true});
window.addEventListener('keydown',() => galleryView.removeAttribute('data-touch-input'),true);
window.addEventListener('pointerout',event => {
  if (drag?.id === event.pointerId && !event.relatedTarget && !deck.hasPointerCapture(event.pointerId)) stopDeck();
});
window.addEventListener('blur',stopDeck);
window.addEventListener('resize',stopDeck);
reducedMotion.addEventListener('change',() => {
  if (reducedMotion.matches) {
    numberAnimation?.cancel();
    stopDeck();
  }
});
document.addEventListener('visibilitychange',() => {
  if (document.hidden) stopDeck();
});
deck.addEventListener('click',event => {
  if (!event.detail || !suppressClick) return;
  suppressClick = false;
  event.stopPropagation();
},true);

let wheelTime = -Infinity;
let wheelDistance = 0;
let wheelTurned = false;
deck.addEventListener('wheel',event => {
  if (partners.length < 2 || event.ctrlKey || drag) return;
  const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
  if (!horizontal && document.scrollingElement.scrollHeight > window.innerHeight + 1) return;
  const delta = horizontal ? event.deltaX || event.deltaY : event.deltaY;
  if (!delta) return;
  event.preventDefault();
  if (event.timeStamp - wheelTime > 150) {
    wheelDistance = 0;
    wheelTurned = false;
  }
  wheelTime = event.timeStamp;
  if (wheelTurned) return;
  wheelDistance += delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1);
  if (Math.abs(wheelDistance) < 36) return;
  wheelTurned = true;
  cycle(Math.sign(wheelDistance),document.activeElement?.classList.contains('card'));
},{passive:false});


let dirty=false,refreshing=false,localEpoch=0;
function showSyncError(message) {
  get('sync-message').textContent=message;
  get('sync-error').hidden=false;
}
function applySnapshot(state) {
  const previous=new Map(partners.map(p=>[p.id,p]));
  for (const key of Object.keys(preferences)) delete preferences[key];
  Object.assign(preferences,state.preferences);
  nativeLinks.splice(0,nativeLinks.length,...state.links);
  const ordered=[];
  const oldFirst=partners[0];
  for (const row of state.created) {
    const next=restorePartner(row);
    if (!next) continue;
    const old=previous.get(next.id);
    if (old) {
      const update=old.portrait!==next.portrait || old.level!==next.level || old.group!==next.group || old.cutout!==next.cutout;
      Object.assign(old,next);
      previous.delete(next.id);
      const card=cardNodes.get(old);
      if (card.firstElementChild.dataset.appearance && (update || card.querySelector('img[data-failed]'))) setCardArt(card,old);
      ordered.push(old);
    } else { registerPartner(next); ordered.push(next); }
  }
  partners.splice(0,partners.length,...ordered);
  for (const removed of previous.values()) {
    const card=cardNodes.get(removed);
    card.remove();
    visibleSlots.delete(card);
    cardNodes.delete(removed);
    releaseUnusedUpload(removed.portrait);
  }
  updateGalleryControls();
  const focus=partners.includes(selected) && (selected!==oldFirst || profilePartner) ? selected : partners[0];
  if (focus) select(focus,false);
  else clearGallery();
  if (profilePartner) {
    if (!partners.includes(profilePartner)) leaveProfile(false);
    else { updateProfile(profilePartner); renderCurrentTab(); }
  }
  saved.revision=state.revision;
}
function syncBusy() {
  return Boolean(document.querySelector('dialog[open]') || drag || deck.classList.contains('moving') || pin.disabled || pendingChat);
}
async function refreshIfReady() {
  if (!dirty || refreshing || syncBusy()) return;
  dirty=false;
  refreshing=true;
  const epoch=localEpoch;
  try {
    const {state}=await portraits.host('state',{});
    if (epoch!==localEpoch || syncBusy()) dirty=true;
    else if (!dirty && state.revision!==saved.revision) applySnapshot(state);
    get('sync-error').hidden=true;
  } catch (error) { showSyncError(error.message); }
  finally { refreshing=false; }
  if (dirty && !syncBusy()) void refreshIfReady();
}
function invalidateRoster() { dirty=true; void refreshIfReady(); }
window.addEventListener('message',event=>{
  if (event.source===window.parent && event.data?.type==='dsh-companions:invalidate') invalidateRoster();
});
document.addEventListener('close',()=>queueMicrotask(refreshIfReady),true);
window.addEventListener('pointerup',()=>queueMicrotask(refreshIfReady));
window.addEventListener('pointercancel',()=>queueMicrotask(refreshIfReady));
get('sync-retry').onclick=invalidateRoster;
