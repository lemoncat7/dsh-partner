'use strict';

const companionMotion = (() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const canAnimate = () => !reduced.matches && document.visibilityState === 'visible' &&
    typeof Element.prototype.animate === 'function';
  const easing = 'cubic-bezier(.22,.73,.26,1)';
  let finish;

  function stop() {
    const cleanup = finish;
    finish = undefined;
    cleanup?.();
  }

  function track(animations, cleanup) {
    finish = () => {
      for (const animation of animations) {
        animation.onfinish = null;
        animation.cancel();
      }
      cleanup?.();
    };
    animations.at(-1).onfinish = stop;
  }

  function reveal(view) {
    stop();
    if (canAnimate()) {
      track([view.animate([{opacity:.64},{opacity:1}],{duration:165,easing:'ease-out'})]);
    }
  }

  function bounds(art, alignX, alignY, fallback) {
    if (!art) return;
    const box = art.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    if (!(art instanceof HTMLImageElement)) {
      return {x:box.left,y:box.top,width:box.width,height:box.height};
    }

    const naturalWidth = art.naturalWidth || fallback?.naturalWidth;
    const naturalHeight = art.naturalHeight || fallback?.naturalHeight;
    if (!naturalWidth || !naturalHeight) return;
    const scale = Math.min(box.width / naturalWidth,box.height / naturalHeight);
    const width = naturalWidth * scale;
    const height = naturalHeight * scale;
    return {
      x:box.left + (box.width - width) * alignX,
      y:box.top + (box.height - height) * alignY,
      width,height,
    };
  }

  function flyPortrait(source, target, art, duration, returning = false) {
    const layer = document.createElement('div');
    layer.className = 'portrait-flight';
    layer.setAttribute('aria-hidden','true');
    const copy = art.cloneNode(true);
    Object.assign(copy.style,{
      left:source.x + 'px', top:source.y + 'px',
      width:source.width + 'px', height:source.height + 'px',
    });
    layer.append(copy);
    document.body.append(layer);

    const scale = Math.min(target.width / source.width,target.height / source.height);
    const x = target.x - source.x + (target.width - source.width * scale) / 2;
    const y = target.y - source.y + (target.height - source.height * scale) / 2;
    const transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + scale + ')';
    const animation = copy.animate([
      {transform:'none',opacity:returning ? .30 : .96},
      {transform,opacity:0},
    ],{duration,easing});
    return {animation,remove:() => layer.remove()};
  }

  function open(gallery, profile, card, show) {
    stop();
    if (!canAnimate()) {
      show();
      return;
    }
    const galleryBox = gallery.getBoundingClientRect();
    const art = card?.querySelector('.card-figure > *');
    const source = bounds(art,.5,1);
    show();
    const target = bounds(profile.querySelector('.portrait-art > *'),1,1,art);
    gallery.style.setProperty('--gallery-top',galleryBox.top + 'px');
    gallery.style.setProperty('--gallery-width',galleryBox.width + 'px');
    gallery.classList.add('gallery-leaving');
    gallery.inert = true;
    gallery.hidden = false;

    const exit = gallery.animate(
      [{opacity:1},{opacity:0}],{duration:220,easing:'ease-out',fill:'forwards'},
    );
    exit.onfinish = () => { gallery.hidden = true; };
    const background = profile.querySelector('.profile-background').animate(
      [{opacity:.17},{opacity:1}],{duration:355,easing},
    );
    const intro = profile.querySelector('.portrait-info').animate(
      [{opacity:0,transform:'translateY(8px)'},{opacity:1,transform:'none'}],
      {duration:225,delay:55,easing,fill:'backwards'},
    );
    const panels = profile.querySelector('.profile-panels').animate(
      [{opacity:0,transform:'translateY(7px)'},{opacity:1,transform:'none'}],
      {duration:225,delay:95,easing,fill:'backwards'},
    );
    const animations = [exit,intro,panels,background];
    const flight = source && target ? flyPortrait(source,target,art,365) : null;
    if (flight) animations.push(flight.animation);
    track(animations,() => {
      gallery.hidden = true;
      gallery.inert = false;
      gallery.classList.remove('gallery-leaving');
      gallery.style.removeProperty('--gallery-top');
      gallery.style.removeProperty('--gallery-width');
      flight?.remove();
    });
  }

  function close(gallery, profile, card, show) {
    stop();
    if (!canAnimate()) {
      show();
      return;
    }
    const hero = profile.querySelector('.portrait-scene').getBoundingClientRect();
    const art = profile.querySelector('.portrait-art > *');
    const source = hero.top >= 0 && hero.bottom > 0 ? bounds(art,1,1) : null;
    show();
    const target = bounds(card?.querySelector('.card-figure > *'),.5,1,art);
    const arrival = gallery.animate([{opacity:.72},{opacity:1}],{duration:175,easing:'ease-out'});
    const flight = source && target ? flyPortrait(source,target,art,245,true) : null;
    track(flight ? [arrival,flight.animation] : [arrival],() => flight?.remove());
  }

  reduced.addEventListener('change',stop);
  document.addEventListener('visibilitychange',() => {
    if (document.visibilityState !== 'visible') stop();
  });
  window.addEventListener('resize',stop);
  return { open, close, reveal, stop };
})();
