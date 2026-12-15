'use strict';
const companionMotion = (() => {
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const supported=()=>!reduced.matches && document.visibilityState==='visible' && typeof Element.prototype.animate==='function';
  const ease='cubic-bezier(.18,.73,.21,1)';
  const sail='cubic-bezier(.34,.08,.17,1)';
  const move=(x,y,s=1)=>'translate3d('+x+'px,'+y+'px,0) scale('+s+')';
  let cancel;

  function stop(){
    const clean=cancel;
    cancel=null;
    clean?.();
  }

  // One completion handler, even when the animation timings change.
  function sequence(cleanup) {
    const runs=[];
    let end=0, last;
    const complete=()=>{if(cancel===dispose) stop()};
    const dispose=()=>{
      for (const run of runs) {run.onfinish=null;run.cancel()}
      cleanup?.();
    };
    cancel=dispose;
    return (element,frames,duration,delay=0,easing=ease)=>{
      const run=element.animate(frames,{duration,delay,easing,fill:'both'});
      runs.push(run);
      if (duration+delay>end) {
        end=duration+delay;
        if(last)last.onfinish=null;
        last=run;run.onfinish=complete;
      }
      return run;
    };
  }
  function reveal(view) {
    stop();
    if(supported()) sequence()(view,[{opacity:.64},{opacity:1}],170);
  }

  // Object-fit:contain has different anchors on the card and on the horizon.
  function extent(img,onCard,fallback) {
    if (!img) return null;
    const w=img.naturalWidth || fallback?.naturalWidth, h=img.naturalHeight || fallback?.naturalHeight;
    const rect=img.getBoundingClientRect();
    if(!w||!h||!rect.width||!rect.height) return null;
    const fit=Math.min(rect.width/w,rect.height/h);
    const width=w*fit, height=h*fit;
    return {x:rect.left+(rect.width-width)*.5,y:rect.top+(onCard?rect.height-height:0),width,height};
  }

  // Two mirrored sections converge once behind the travelling portrait.
  function lights(layer,origin,animate,back,width) {
    const x=origin.x+origin.width*.5, y=origin.y+origin.height*.57;
    const reach=Math.min(width*.59,origin.height*1.4);
    const add=(name)=>{
      const part=document.createElement('i');
      part.className=name;
      part.style.left=x+'px';part.style.top=y+'px';
      layer.append(part);
      return part;
    };
    for(const side of [-1,1]){
      const wing=add('strike');
      wing.style.width=reach+'px';
      wing.style.setProperty('--side',side);
      animate(wing,[
        {opacity:0,transform:move(side*reach*.34,0,.8)},
        {opacity:back ? .53 : 1,transform:move(0,0),offset:.34},
        {opacity:back ? .3 : .92,transform:move(0,0,1.03),offset:.46},
        {opacity:0,transform:move(side*reach*.16,0,1.19)}
      ],back?238:336,back?158:12,'linear');
    }
    if(back)return;
    for (const [dx,dy] of [[-.53,-.14],[.42,-.33],[-.33,.27],[.65,.18],[-.73,.2],[.29,.44]]){
      const shard=add('brass');
      const fly=(k,s)=>move(dx*reach*k,dy*reach*k,s)+' rotate('+(dx*139+k*90)+'deg)';
      animate(shard,[
        {opacity:0,transform:fly(.25,.45)},
        {opacity:1,transform:fly(.54,1),offset:.27},
        {opacity:0,transform:fly(1,.25)}
      ],249+Math.abs(dx)*120,124,'ease-out');
    }
  }
  function crossing(gallery,profile,card,show,back) {
    stop();
    if(!card || !supported()) {show();return}
    const cardImage=card.querySelector('.card-figure img');
    const profileImage=()=>profile.querySelector('#portrait-art > img');
    const origin=(back?profile:gallery).getBoundingClientRect();
    const heroBox=back?profileImage()?.getBoundingClientRect():null;
    const width=origin.width;
    const before=back?extent(profileImage(),false):extent(cardImage,true);
    // Take the deck out of flow before measuring the destination. Its painted
    // cards must stay mounted until their exit finishes, even for one layout.
    if(!back){
      gallery.style.setProperty('--gallery-top',origin.top+'px');
      gallery.style.setProperty('--gallery-width',width+'px');
      gallery.classList.add('gallery-leaving');
      gallery.inert=true;
    }else{
      gallery.classList.add('gallery-returning');
    }
    show(!back);
    const portrait=profileImage();
    const resting=heroBox || portrait?.getBoundingClientRect();
    const after=back?extent(cardImage,true,portrait):extent(portrait,false,cardImage);
    const cardBounds=back?after:before, heroBounds=back?before:after;
    // Capture the carousel pose once. Move the button, stock, portrait and
    // lettering as one surface, keeping the slot's scale, tilt and opacity.
    const sides=Array.from(gallery.querySelectorAll('.card:not([data-slot="off"])'))
      .filter(node=>node!==card)
      .map(node=>{
        const {transform,opacity}=getComputedStyle(node);
        const slot=Number(node.dataset.slot);
        const retreat=move(Math.sign(slot)*Math.min(width*.15,144),18,.83)+' rotate('+slot*6+'deg)';
        const end=(transform==='none'?'':transform+' ')+retreat;
        return {node,frames:[{opacity,transform},{opacity:0,transform:end}]};
      });
    const canFly=card.hasAttribute('data-cutout') && cardBounds && heroBounds &&
      cardImage?.dataset.portrait===portrait?.dataset.portrait &&
      !cardImage.hasAttribute('data-failed') && (!back || origin.top>=-2);
    const layer=document.createElement('div');
    layer.className='portrait-flight';
    layer.setAttribute('aria-hidden','true');
    const animate=sequence(()=>{
      layer.remove();
      profile.classList.remove('arriving','returning');
      if (back){
        gallery.classList.remove('gallery-returning');
        profile.inert=false;
        profile.style.removeProperty('--leave-top');
      } else {
        gallery.hidden=true;
        gallery.inert=false;
        gallery.classList.remove('gallery-leaving');
        gallery.style.removeProperty('--gallery-top');
        gallery.style.removeProperty('--gallery-width');
      }
    });
    let fadeStage;
    if(!back){
      profile.classList.add('arriving');
      fadeStage=animate(gallery.querySelector('.cove'),[{opacity:1},{opacity:0}],415,0,'ease-in-out');
    }else{
      profile.classList.add('returning');
      profile.inert=true;
      profile.style.setProperty('--leave-top',origin.top+'px');
      fadeStage=animate(profile.querySelector('.profile-background'),[{opacity:1},{opacity:0}],260,0,'ease-in-out');
      animate(profile.querySelector('.shore'),[{transform:'none',opacity:1},{transform:move(0,9),opacity:0}],165,0,'ease-in');
      if(!canFly && portrait)animate(portrait,[{opacity:1},{opacity:0}],161);
    }

    // The portrait echo belongs to the selection screen, never to the moving subject.
    const echo=gallery.querySelector('.gallery-portrait');
    const echoFrames=[{opacity:getComputedStyle(echo).opacity},{opacity:0}];
    animate(echo,back?echoFrames.reverse():echoFrames,back?171:110,back?281:0,'ease-out');
    const fade=(node,frames,duration,delay=0)=>{
      animate(node,back?frames.reverse():frames,duration,delay,back?ease:'cubic-bezier(.32,.14,.43,1)');
    };
    const fadeAway=(node,duration,delay=0,transform='none')=>{
      if(node.hidden)return;
      fade(node,[{opacity:1,transform:'none'},{opacity:0,transform}],duration,delay);
    };
    const plate=gallery.querySelector('.deck-ground');
    const plateFrames=[{opacity:getComputedStyle(plate).opacity},{opacity:0}];
    animate(plate,back?plateFrames.reverse():plateFrames,back?280:165,back?131:0);
    for(const el of gallery.querySelectorAll('.bar,.gallery-note,.gallery-guide,.pin')){
      fadeAway(el,back?280:165,back?131:0);
    }
    for(const {node,frames} of sides){
      fade(node,frames,back?365:306,back?92:0);
    }
    // Leave the selected frame in the deck. Only a cutout may cross the sky.
    const frameExit=[
      {opacity:1,transform:'none'},
      {opacity:.84,transform:move(0,6,.971),offset:.34},
      {opacity:0,transform:move(0,35,.83)}
    ];
    if(back)animate(card.firstElementChild,[frameExit[2],frameExit[0]],330,68);
    else animate(card.firstElementChild,frameExit,340,0,'ease-in-out');
    fadeAway(card.lastElementChild,back?235:179,back?161:0,move(0,10));
    if(cardBounds) lights(layer,cardBounds,animate,back,width);
    if(canFly){
      // FLIP the real, final-size image. Only this node draws the character,
      // including the last frame, so the face never dissolves into a second copy.
      const ratio=cardBounds.width/heroBounds.width;
      const x=cardBounds.x-resting.left-(heroBounds.x-resting.left)*ratio;
      const y=cardBounds.y-resting.top-(heroBounds.y-resting.top)*ratio;
      const arc=[{transform:move(x,y,ratio)},{transform:move(0,0)}];
      animate(cardImage,[{opacity:0},{opacity:0}],back?481:426);
      animate(portrait,back?arc.reverse():arc,back?396:536,back?62:8,sail);
    }else if(!back && portrait){
      animate(portrait,[{opacity:0},{opacity:1}],410,188);
    }
    const veil=[{opacity:0},{opacity:1}];
    animate(profile.querySelector('.bank'),back?veil.reverse():veil,back?160:330,back?0:183,'ease-out');
    document.body.append(layer);
    if(!back){
      // Keep the user in control while the individual rows settle.
      const arrive=(sel,time,duration,x,y)=>{
        const el=typeof sel==='string'?profile.querySelector(sel):sel;
        if(el&&!el.hidden)animate(el,[{opacity:0,transform:move(x,y)},{opacity:1,transform:'none'}],duration,time);
      };
      arrive('.shore-nav',186,301,0,-6);
      const phone=width<=740;
      arrive('.portrait-info',phone?348:270,358,-18,0);
      arrive('#latest-activity',phone?389:292,395,-11,7);
      arrive('#home-timeline',418,363,0,12);
      profile.querySelectorAll('#highlights .home-line').forEach((row,i)=>arrive(row,374+i*44,372,0,16));
      arrive('#shortcuts',464,392,0,13);
    }
    // Retire the old view as soon as its last visible layer dissolves.
    if(!back) fadeStage.onfinish=()=>{gallery.hidden=true};
  }

  reduced.addEventListener('change',stop);
  window.addEventListener('resize',stop);
  window.addEventListener('pagehide',stop);
  window.addEventListener('pointerdown',stop,{capture:true,passive:true});
  window.addEventListener('keydown',stop,true);
  window.addEventListener('wheel',stop,{capture:true,passive:true});
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState!=='visible') stop()});
  return {
    open:(...args)=>crossing(...args,false),
    close:(...args)=>crossing(...args,true),
    reveal,stop
  };
})();
