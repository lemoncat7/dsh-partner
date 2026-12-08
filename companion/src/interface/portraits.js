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
        reject(Error('卡面请求超时，请重试。'));
      },30000);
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

  function key(group,n) { return group + '-' + String(n).padStart(2,'0'); }

  function legacy(group,id) {
    let hash = 2166136261;
    for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0),16777619);
    return key(group,(hash >>> 0) % portraitGroups[group] + 1);
  }

  function belongs(group,id) {
    if (typeof id !== 'string') return false;
    const n = Number(id.slice(-2));
    return n >= 1 && n <= portraitGroups[group] && id === key(group,n);
  }

  function draw(group,previous) {
    const count = portraitGroups[group];
    const exclude = belongs(group,previous) ? Number(previous.slice(-2)) : 0;
    let n = 1 + Math.floor(Math.random() * (count - (exclude ? 1 : 0)));
    if (exclude && n >= exclude) n++;
    return key(group,n);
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
  if (visible < 32) throw Error('图片几乎全透明，请换一张含人物的图片。');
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

function makePortraitPicker() {
  const group = get('partner-group'), mode = get('partner-appearance');
  const preview = get('card-preview'), status = get('card-status'), file = get('card-upload');
  const reroll = get('card-reroll'), retry = get('card-retry');
  let random, upload, localUrl, rev=0, fileRev=0, original, ready=false, saving=false;

  function chosen() { return mode.value === 'upload' ? upload : random; }
  function existing() { return original && chosen()?.portrait === original.portrait; }
  function updateSave() { get('save').disabled = saving || (!ready && !existing()); }

  async function paint() {
    const token = ++rev;
    const value = chosen();
    reroll.hidden = mode.value !== 'random';
    file.hidden = mode.value !== 'upload';
    retry.hidden = true;
    preview.hidden = true;
    preview.removeAttribute('src');
    ready=false;
    updateSave();
    if (!value) {
      status.textContent = '请选择人物图片。';
      return;
    }
    status.textContent = '正在载入卡面…';
    try {
      const src = value.image ? localUrl : await portraits.url(value.portrait);
      if (token !== rev) return;
      preview.src = src;
      await preview.decode();
      if (token !== rev) return;
      preview.hidden = false;
      ready = true;
      const pool = group.value === 'boy' || group.value === 'girl' ? 'child' : 'adult';
      const number = value.portrait.slice(-2);
      status.textContent = value.appearance === 'random'
        ? portraitStyles[pool][Number(number)-1] + ' · ' + number + ' / ' + portraitGroups[group.value]
        : value.cutout ? '透明立绘' : '完整图片 · 框内展示';
    } catch (error) {
      if (token !== rev) return;
      status.textContent = error.message || '图片加载失败。';
      retry.hidden = false;
    }
    updateSave();
  }

  function pickRandom() {
    random = {appearance:'random',portrait:portraits.draw(group.value,random?.portrait),cutout:true};
    return paint();
  }
  function reset() {
    ++rev; ++fileRev;
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl=undefined; random=undefined; upload=undefined; original=undefined;
    preview.removeAttribute('src');
    file.value='';
    ready=false; saving=false;
  }
  function open(partner) {
    reset();
    original=partner;
    mode.value=partner?.appearance==='upload' ? 'upload' : 'random';
    if (partner) {
      const value = {appearance:partner.appearance,portrait:partner.portrait,cutout:partner.cutout};
      if (mode.value==='upload') upload=value;
      else random=value;
    }
    if (mode.value==='random' && !random) void pickRandom();
    else void paint();
  }
  reroll.onclick=pickRandom;
  retry.onclick=() => { if (chosen()) portraits.forget(chosen().portrait); void paint(); };
  group.onchange=() => {
    random=undefined;
    if (mode.value === 'random') void pickRandom();
  };
  mode.onchange=() => {
    if (mode.value==='random' && !random) void pickRandom();
    else void paint();
  };
  file.onchange=async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    const token=++fileRev;
    ++rev;
    ready=false;
    get('save').disabled=true;
    status.textContent='正在处理图片…';
    try {
      const value=await preparePortraitUpload(selected);
      if (token !== fileRev) return;
      if (localUrl) URL.revokeObjectURL(localUrl);
      localUrl=URL.createObjectURL(value.image);
      upload=value;
      if (mode.value==='upload') await paint();
    } catch (error) {
      if (token !== fileRev || mode.value !== 'upload') return;
      file.value='';
      await paint();
      if (token === fileRev && mode.value === 'upload') status.textContent=error.message;
    }
  };
  return {open,reset,chosen,setSaving(value) {saving=value;updateSave();},isSaving:()=>saving};
}
