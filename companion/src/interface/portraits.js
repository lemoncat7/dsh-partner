'use strict';

const portraits = (() => {
  const pending = new Map();
  const sources = new Map();

  function uid() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),byte => byte.toString(16).padStart(2,'0')).join('');
  }

  function host(action,data) {
    const request = uid();
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        pending.delete(request);
        reject(Error(action==='recent'||action==='history'?'读取记忆摘录超时，请重试。':'服务器响应超时，请重试。'));
      },action==='trial'?65000:action==='tts'&&data.op==='preview'?185000:action==='bilibili'?50000:30000);
      pending.set(request,message => {
        clearTimeout(timer);
        if (message.error) reject(Error(message.error));
        else resolve(message);
      });
      window.parent.postMessage({type:'dsh-companions:portrait',request,action,...data},'*');
    });
  }

  window.addEventListener('message',event => {
    if (event.source !== window.parent || event.data?.type !== 'dsh-companions:portrait-result') return;
    const done = pending.get(event.data.request);
    if (done) {
      pending.delete(event.data.request);
      done(event.data);
    }
  });

  function url(id) {
    const existing = sources.get(id);
    if (existing) return existing.promise;
    const source = {};
    source.promise = host('get',{id}).then(({image}) => {
      source.url = URL.createObjectURL(image);
      return source.url;
    }).catch(error => {
      if (sources.get(id) === source) sources.delete(id);
      throw error;
    });
    sources.set(id,source);
    return source.promise;
  }

  function forget(id) {
    const source = sources.get(id);
    sources.delete(id);
    source?.promise.then(value => URL.revokeObjectURL(value),() => {});
  }

  const assets = Object.fromEntries(Object.entries(portraitGroups).map(([pool,count]) => [
    pool, Array.from({length:count},(_,index) => pool + '-' + String(index + 1).padStart(2,'0')),
  ]));
  const pools = {female:assets.female,male:assets.male,child:[...assets.boy,...assets.girl]};

  function legacy(group,id) {
    let hash = 2166136261;
    for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0),16777619);
    // Before individual artwork was saved, the old child type resolved through the boys' catalogue.
    const pool = assets[group === 'child' ? 'boy' : group];
    return pool[(hash >>> 0) % pool.length];
  }

  function belongs(group,id) {
    return pools[group].includes(id);
  }

  function draw(group) {
    const pool = pools[group];
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function uploaded(id) { return typeof id === 'string' && /^upload-[0-9a-f]{32}$/.test(id); }

  return {url,cached:id=>sources.get(id)?.url,host,uid,legacy,draw,belongs,uploaded,forget};
})();

// Measure the silhouette within its own bounds so transparent padding around a photo
// does not turn a rectangular upload into a high-rank cutout.
function analyzePortraitAlpha(image) {
  const {data,width,height} = image;
  let left=width, right=-1, top=height, bottom=-1, visible=0;
  const margins = [];
  for (let y=0; y<height; y++) {
    let first=width, last=-1;
    for (let x=0; x<width; x++) {
      if (data[(y*width+x)*4+3] <= 24) continue;
      first=Math.min(first,x); last=x; visible++;
    }
    if (last < 0) continue;
    left=Math.min(left,first); right=Math.max(right,last);
    top=Math.min(top,y); bottom=y;
    margins.push(last-first+1);
  }
  if (visible < 32) throw Error('图片几乎全透明，请选择含有人物的图片。');
  const w=right-left+1, h=bottom-top+1;
  const shaped = margins.filter(span => span < w*.88).length;
  const cutout = visible < w*h*.92 && shaped >= h*.21 && margins.reduce((sum,span)=>sum+w-span,0) >= w*h*.085;
  return {left,top,w,h,cutout};
}

async function preparePortraitUpload(file) {
  if (!file || !file.size || file.size > 18*1024*1024) throw Error('请选择 18 MB 以内的 PNG、WebP 或 JPEG 图片。');
  const header = new Uint8Array(await file.slice(0,12).arrayBuffer());
  const tag = String.fromCharCode(...header);
  const jpeg = header[0]===255 && header[1]===216 && header[2]===255;
  if (!jpeg && !tag.startsWith('\x89PNG\r\n\x1a\n') && !(tag.startsWith('RIFF') && tag.endsWith('WEBP'))) {
    throw Error('请选择 PNG、WebP 或 JPEG 图片。');
  }
  const source = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = source;
    try { await img.decode(); } catch { throw Error('图片打不开，请重新导出后上传。'); }
    const {naturalWidth:w,naturalHeight:h} = img;
    if (!w || !h || w*h > 32000000) throw Error('图片过大，请缩小到 3200 万像素以内。');
    const scale = Math.min(1,960/Math.max(w,h));
    let canvas = document.createElement('canvas');
    canvas.width = Math.max(1,Math.round(w*scale));
    canvas.height = Math.max(1,Math.round(h*scale));
    const ctx = canvas.getContext('2d',{willReadFrequently:!jpeg});
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    let cutout = false;
    if (!jpeg) {
      const shape = analyzePortraitAlpha(ctx.getImageData(0,0,canvas.width,canvas.height));
      cutout = shape.cutout;
      if (cutout) {
        const cropped = document.createElement('canvas');
        const x=Math.max(0,shape.left-2), y=Math.max(0,shape.top-2);
        cropped.width=Math.min(canvas.width-x,shape.w+shape.left-x+2);
        cropped.height=Math.min(canvas.height-y,shape.h+shape.top-y+2);
        cropped.getContext('2d').drawImage(canvas,-x,-y);
        canvas=cropped;
      }
    }
    const image = await new Promise((resolve,reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(Error('浏览器无法转换这张图片。'));
    },'image/webp',.85));
    return {portrait:'upload-'+portraits.uid(),appearance:'upload',cutout,image};
  } finally { URL.revokeObjectURL(source); }
}

// A private photo never enters the gallery, IndexedDB or the portrait cache.
// Reuse the upload conversion so metadata is stripped before it leaves the editor.
function makeOwnerPhotoPicker(updateSave) {
  const fold=get('owner-reference'), preview=get('owner-preview'), status=get('owner-status');
  const upload=get('owner-upload'), choose=get('owner-select'), remove=get('owner-remove');
  let id,stored=false,revision=0,url,loading=false,processing=false,change;
  function clearPreview() {
    if (url) URL.revokeObjectURL(url);
    url=undefined;
    preview.hidden=true;
    preview.removeAttribute('src');
  }
  function display(photo) {
    clearPreview();
    preview.src=url=URL.createObjectURL(photo);
    preview.hidden=false;
  }
  function paint() {
    const present=change===undefined?stored:!!change;
    get('owner-state').textContent=change===null?'待移除':change?'待保存':stored?'已设置':'选填';
    choose.textContent=present?'替换照片':'选择照片';
    choose.disabled=remove.disabled=processing;
    remove.hidden=!present && change!==null;
    remove.textContent=change===null?'撤销移除':'移除';
    updateSave();
  }
  function reset(partner) {
    ++revision;
    clearPreview();
    id=partner?.id;
    stored=!!id && preferences[id]?.hasOwnerPhoto===true;
    loading=processing=false;
    change=undefined;
    status.textContent=upload.value='';
    fold.open=false;
    paint();
  }
  async function load() {
    if (!fold.open || !stored || !id || change!==undefined || url || loading || processing) return;
    const current=++revision;
    loading=true;
    status.textContent='正在读取…';
    try {
      const {image}=await portraits.host('owner-photo',{id});
      if (current!==revision) return;
      display(image);
      status.textContent='';
    } catch {
      if (current===revision) status.textContent='读取失败，重新展开即可重试。';
    } finally {
      if (current===revision) loading=false;
    }
  }
  fold.ontoggle=load;
  choose.onclick=()=>upload.click();
  remove.onclick=()=>{
    ++revision;
    loading=false;
    clearPreview();
    change=stored && change!==null?null:undefined;
    status.textContent='';
    paint();
    void load();
  };
  upload.onchange=async()=>{
    const file=upload.files?.[0];
    if (!file) return;
    upload.value='';
    const current=++revision;
    loading=false;
    processing=true;
    status.textContent='正在处理图片…';
    paint();
    try {
      const {image}=await preparePortraitUpload(file);
      if (current!==revision) return;
      change=image;
      display(image);
      status.textContent='';
    } catch(error) {
      if (current===revision) status.textContent=error.message;
    } finally {
      if (current===revision) {
        processing=false;
        paint();
      }
    }
  };
  return {reset,pending:()=>processing,value:()=>change};
}

function makePortraitPicker() {
  const group = get('partner-group'), mode = get('partner-appearance');
  const preview = get('card-preview'), status = get('card-status'), file = get('card-upload');
  const uploadPanel = get('portrait-picker'), retry = get('card-retry');
  let random, upload, localUrl, rev=0, fileRev=0, original, ready=false, processing=false, saving=false;
  const owner=makeOwnerPhotoPicker(updateSave);

  function forSave() {
    if (mode.value === 'upload') return upload;
    if (original?.appearance === 'random' && portraits.belongs(group.value,original.portrait)) {
      return original;
    }
    if (!random || !portraits.belongs(group.value,random.portrait)) {
      random = {appearance:'random',portrait:portraits.draw(group.value),cutout:true};
    }
    return random;
  }

  function updateSave() {
    const existing = upload && upload.portrait === original?.portrait;
    get('save').disabled = saving || owner.pending() || (mode.value === 'upload' && (processing || (!ready && !existing)));
  }

  async function paint() {
    const token = ++rev;
    uploadPanel.hidden = mode.value !== 'upload';
    retry.hidden = true;
    preview.hidden = true;
    preview.removeAttribute('src');
    ready=false;
    updateSave();
    if (uploadPanel.hidden) return;
    if (processing || !upload) {
      status.textContent = processing ? '正在处理图片…' : '请选择人物图片。';
      return;
    }
    status.textContent = '正在载入卡面…';
    try {
      const src = localUrl || await portraits.url(upload.portrait);
      if (token !== rev) return;
      preview.src = src;
      await preview.decode();
      if (token !== rev) return;
      preview.hidden = false;
      ready = true;
      status.textContent = upload.cutout ? '透明立绘' : '完整图片 · 框内展示';
    } catch (error) {
      if (token !== rev) return;
      status.textContent = error.message || '图片加载失败。';
      retry.hidden = false;
    }
    updateSave();
  }

  function reset(partner) {
    ++rev; ++fileRev;
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl=undefined; random=undefined; upload=undefined; original=undefined;
    preview.removeAttribute('src');
    file.value='';
    ready=false; processing=false; saving=false;
    owner.reset(partner);
  }
  function open(partner) {
    reset(partner);
    original=partner;
    mode.value=partner?.appearance==='upload' ? 'upload' : 'random';
    if (mode.value === 'upload') upload=partner;
    void paint();
  }
  retry.onclick=() => { if (upload) portraits.forget(upload.portrait); void paint(); };
  mode.onchange=paint;
  file.onchange=async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    const token=++fileRev;
    processing=true;
    void paint();
    let message;
    try {
      const value=await preparePortraitUpload(selected);
      if (token !== fileRev) return;
      if (localUrl) URL.revokeObjectURL(localUrl);
      localUrl=URL.createObjectURL(value.image);
      upload=value;
    } catch (error) {
      if (token !== fileRev) return;
      file.value='';
      message=error.message;
    } finally {
      if (token === fileRev) {
        processing=false;
        await paint();
        if (message && token === fileRev && mode.value === 'upload') status.textContent=message;
      }
    }
  };
  return {open,reset,forSave,setSaving(value) {saving=value;updateSave();},isSaving:()=>saving,
    ownerPhoto:owner.value,
    hasUpload:()=>owner.pending() || owner.value()!==undefined || (mode.value==='upload' && (processing || Boolean(localUrl)))};
}
