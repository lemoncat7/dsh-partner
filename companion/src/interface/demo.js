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
const recentChats = new Map();
const inspector = get('inspect');
const deleteDialog = get('delete-partner');
const deleteConfirm = get('delete-confirm');
const deleteCancel = get('delete-cancel');
const deleteStatus = get('delete-status');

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
    item.reviewLevel >= 1 && item.reviewLevel <= 5 ? item.reviewLevel : item.mind?.level || 1;
  return {id:item.id,level,mind:item.mind,version:item.version,storedPortrait:item.portrait,...partnerAppearance(group,item),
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
let pendingChat;
let pendingDeletion;

function enterProfile() {
  if (!profile.hidden || !selected) return;
  companionMotion.open(galleryView,profile,cardNodes.get(selected),keepGallery => openProfile(selected,keepGallery));
}

function leaveProfile(animate = true) {
  if (profile.hidden) return;
  clearFeedback();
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
    surface.append(frame,make('span','rank-halo'),top,figure,bottom);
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
  if (name.textContent !== partner.name) {
    name.textContent = partner.name;
    const length = Array.from(partner.name).length;
    name.dataset.size=length<=3?'short':length<=5?'medium':'long';
  }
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
  const title=make('span','inscription');
  title.append(make('strong',''));
  const rank=make('span','bond-rank');
  const gems=make('i','gems');
  for (let n=0;n<5;n++) gems.append(make('i','gem'));
  rank.append(make('span','level'),gems);
  const inset=make('span','legend');
  inset.append(title,rank);
  caption.append(inset);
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
    layer.dataset.form=partner.group;
    layer.toggleAttribute('data-photo',!partner.cutout);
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
  const identity = preferences[partner.id]?.identity;
  const intro = cleanExcerpt(identity?.roleText).slice(0,120) || identity?.drive || partner.bio || '';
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
    if (!moving) {
      card.style.setProperty('--slot',slot);
      card.lastElementChild.firstElementChild.style.removeProperty('translate');
    }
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

function setDeleteStatus(message, busy = false) {
  deleteStatus.textContent = message;
  deleteStatus.hidden = !message;
  deleteConfirm.disabled = busy;
  deleteCancel.disabled = busy;
}

function askToDelete(partner) {
  get('delete-description').textContent = '将移除「' + partner.name + '」的卡片、身份、渠道连接及凭据、心情与全部相处记忆。已建立的对话可在 DSH 会话列表查看。';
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
  recentChats.delete(partner.id);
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

function openNativeConversation(room) {
  if ((!profilePartner && !room) || pendingChat) return;
  const request = String(Date.now()) + '-' + Math.random().toString(36).slice(2,9);
  pendingChat = request;
  const direct=room?.id==='room-public';
  if(room && !direct) {
    currentSheet.busy=true;
    get('inspect-body').inert=true;
  }
  get('talk').disabled = get('rooms').disabled = get('home-rooms').disabled = true;
  const status = direct ? get('profile-feedback') : get(room?'room-status':'chat-status');
  clearFeedback();
  status.hidden = false;
  status.textContent = direct?'正在打开群聊…':'正在打开 DSH 会话…';
  const identity = room ? {id:room.id,version:room.version} : {id:profilePartner.id};
  window.parent.postMessage({type:'dsh-companions:talk',request,identity},'*');
  setTimeout(() => {
    if (pendingChat !== request) return;
    reportChatFailure('打开会话超时，可以重试。');
  }, 22_000);
}

function reportChatFailure(message) {
  pendingChat = undefined;
  if (currentSheet?.mode==='rooms') {
    currentSheet.busy=false;
    get('inspect-body').inert=false;
  }
  get('talk').disabled = get('rooms').disabled = get('home-rooms').disabled = false;
  if (!profileFeedback.hidden) showFeedback(message);
  else {
    const status = get('room-status') || get('chat-status');
    status.hidden = false;
    status.textContent = message;
  }
  void refreshIfReady();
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
get('settings').onclick = () => openConfiguration();
get('edit-identity').onclick = () => openEditor(profilePartner);
get('talk').onclick = () => openNativeConversation();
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
    // Slide lettering with the artwork instead of jumping at each rounded slot.
    card.lastElementChild.firstElementChild.style.translate = 'calc(' + nearStep + ' * var(--caption-shift))';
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

// With instant snapping the compositor can still consume the next tap to
// stop a native fling. Cancel only horizontal swipes handled by the deck.
function consumeDeckSwipe(event) {
  if (drag?.active && event.touches.length===1 && event.cancelable) event.preventDefault();
}
function syncDeckTouchMode(){
  if (reducedMotion.matches) deck.addEventListener('touchmove',consumeDeckSwipe,{passive:false});
  else deck.removeEventListener('touchmove',consumeDeckSwipe);
}
syncDeckTouchMode();
reducedMotion.addEventListener('change',syncDeckTouchMode);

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
  for (const id of recentChats.keys()) if (!nativeLinks.includes(id)) recentChats.delete(id);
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
    else {
      updateProfile(profilePartner);
    }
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
  if (event.source!==window.parent) return;
  if (event.data?.type==='dsh-companions:invalidate') invalidateRoster();
});
document.addEventListener('close',()=>queueMicrotask(refreshIfReady),true);
window.addEventListener('pointerup',()=>queueMicrotask(refreshIfReady));
window.addEventListener('pointercancel',()=>queueMicrotask(refreshIfReady));
get('sync-retry').onclick=invalidateRoster;
