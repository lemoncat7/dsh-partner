'use strict';

// Card designs from the engraved-frame prototype. Each SVG owns its references in a deck.
let serial=0;
function namespaceSvg(card,markup) {
  return markup.replace(/(id="|href="#|url\(#)([A-Za-z][\w-]*)/g, (_,prefix,id)=>prefix+card.dataset.svgId+'-'+id);
}
const cardRankTiers=[
 {c:'#a6a5ae',hi:'#e4dfe1'},
 {c:'#7bd2b4',hi:'#d6f1df'},
 {c:'#85c3f5',hi:'#e5f1ff',glint:.44},
 {c:'#c598e4',hi:'#ffe0f2',glint:.68},
 {c:'#e9c28b',hi:'#fff0ca',glint:.95}
];
const wrap=(transform,art)=>'<g transform="'+transform+'">'+art+'</g>';
const rankThemes = {
  male: { color:'#91b6ff' },
  female: { color:'#f2dce9' },
  child: { color:'#ffc579' },
};
const path=(d,c='currentColor',w=1.5)=>'<path d="'+d+'" fill="none" stroke="'+c+'" stroke-width="'+w+'" stroke-linejoin="round" stroke-linecap="round"/>';
const fill=(d,c='currentColor')=>'<path d="'+d+'" fill="'+c+'"/>';
// One corner is drawn once and reflected across all four corners.
const cornerPaths = {
  male: "M1 62V17L17 1H66M6 45V19L20 6H48M12 24L25 11H39L11 39Z",
  female: "M2 61Q3 24 28 12Q45 7 63 3M5 40Q-1 15 15 11Q20 27 5 40ZM12 23Q20 4 37 5Q34 15 12 23Z",
};
const symbols = {
  male: "M-3 4l2-6 4-2-2 6Z",
  female: "M2-4A4 4 0 1 0 3 3Q-3 3 2-4Z",
  child: "M0-4Q1-1 4 0Q1 1 0 4Q-1 1-4 0Q-1-1 0-4Z",
};
// Decorated book corners: face, enamel inset and engraved detail share a single coordinate space.
const childCorner = // 黄铜星图
 ['#bf9b5a','#51422c',
  'M1 67V25Q1 5 24 2H70L60 8H46Q36 20 23 24Q20 39 8 49L7 58Z',
  'M8 41V24Q9 9 25 8H44Q32 14 28 20Q12 23 8 41Z',
  'M10 35A25 25 0 0 1 36 10M15 25L26 15M11 28l4 1M19 16l2 4M26 10l1 3M33 10v3',
  'M17 13l1.5 4 4 1.5-4 1.5-1.5 4-1.5-4-4-1.5 4-1.5Z'];
function storyCorner(lv,t,face,highlight){
 const [enamel,shadow,shape,inset,etch,gem]=childCorner;
 let art=path(shape,highlight,lv===1?.7:1.02);
 if(lv>=2)art=fill(shape,face)+art;
 if(lv>=2)art+=fill(inset,enamel)+path(inset,highlight,.60);
 if(lv>=3)art+=path(etch,t.hi,.88)+fill(gem,lv>=4?'#ffebbd':t.hi)+path(gem,shadow,.75);
 if(lv>=4)art+='<circle cx="8" cy="49" r="1.4" fill="'+t.hi+'"/><circle cx="55" cy="5" r="1.25" fill="'+t.hi+'"/>';
 if(lv===5)art+=path('M2 82V72M77 3h7M6 74v3M70 8h5',highlight,.82);
 return art;
}

// The shapes join the frame rail at x=0 or y=0 in each corner's local coordinates.
const cornerProfiles=[
 'M0 36V16Q0 0 16 0H38Q25 3 16 10Q7 18 0 36Z',
 'M0 66V17Q0 0 17 0H78L67 6H48Q31 7 21 20Q10 32 0 66Z',
 'M0 88V20Q0 0 20 0H104L94 6H72L55 17H43L26 33L15 62Z',
 'M0 102V20Q0 0 24 0H118Q99 7 78 7Q63 9 54 22Q48 39 31 42Q14 48 14 67Z',
 'M0 116V19Q0 0 25 0H134Q119 8 91 8Q75 9 68 19Q62 31 47 37Q28 40 25 59Q19 61 15 81Z'
];
const cornerEngravings=[
 'M2 29V16Q2 2 16 2H29',
 'M4 54Q9 37 18 22Q32 7 59 5M7 45V19Q7 7 21 7H42',
 'M4 66V22Q4 5 22 5H78M8 55L17 40L33 25H48L66 10H85M12 42L12 24L23 13H47',
 'M4 81Q10 53 25 40Q40 34 49 21Q57 8 88 5M8 61Q13 36 26 29Q29 21 23 19Q17 17 16 23Q16 28 22 26M32 30Q44 7 73 5',
 'M4 99Q12 70 20 56Q25 43 42 39Q58 35 66 18Q73 7 103 5M7 78Q14 57 20 48Q26 38 24 32Q21 27 17 30Q14 35 19 38M27 45Q36 30 48 30Q54 27 52 23Q49 19 45 22M29 29Q36 11 80 5M49 20Q65 7 90 4'
];
function jewel(color,highlight,scale=1){
 const shape='M0 -9 7 -4 8 1 0 9 -8 1 -7 -4Z';
 return wrap('scale('+scale+')',fill(shape,'#201a2a')+path(shape,highlight,1.15)+
   fill('M0 -6 5 -2 5 1 0 6 -5 1 -5 -2Z',color)+path('M-5 -2 0 0 5 -2M0 -6V0L0 6',highlight,.65));
}
function baseCorner(lv,group,t,color,face,highlight){
 let art=fill(cornerProfiles[lv-1],face)+path(cornerEngravings[lv-1],'#211c28',2)+path(cornerEngravings[lv-1],highlight,.96);
 if(lv===1)return art+wrap('translate(9 9) scale(.36)',path(symbols[group],highlight,1.05));
 const trim=group==='child'?storyCorner(lv,t,face,highlight):
   path(cornerPaths[group],'#28212e',2.5)+path(cornerPaths[group],highlight,1.32);
 art+=wrap('translate(4 4) scale('+(lv===2?.61:lv===3?.73:lv===4?.82:.91)+')',trim);
 if(lv===2)return art;
 if(lv===3)art+=path('M11 30L23 15H39M14 31L22 22H35M37 16L44 16',highlight,1)+
   wrap('translate(13 41)',jewel(color,highlight,.38));
 if(lv>=4)art+=fill('M10 53Q16 45 23 46Q20 56 10 61ZM48 16Q58 12 63 14Q59 22 47 24Z',color)+
   path('M10 60 22 47M48 23 61 15',highlight,.75);
 if(lv===5)art+=wrap('translate(22 18)',jewel(color,highlight,.95))+
   path('M1 111V101M85 6H109M91 11H101M6 85V92',highlight,1.15);
 return art;
}
function railInlays(lv,mark,t,color,face,highlight){
 if(lv<2)return '';
 let art='';
 for(const x of [34,416]){
   const side=x===34?1:-1;
   const shapes=[
     'M0 226V351',
     'M0 216L6 230V353L0 369',
     'M0 171Q7 193 7 217V361Q7 390 0 408',
     'M0 155Q9 177 10 205V360Q10 407 0 433'
   ];
   const engraving=shapes[lv-2];
   let ornament=lv>=3?fill(engraving+'Z',face):'';
   ornament+=path(engraving,highlight,lv>=4?1.35:1.02);
   if(lv>=4)ornament+=path('M3 215V356M3 259Q9 267 3 277M3 309Q9 317 3 327',t.hi,.75);
   if(lv===5)ornament+=wrap('translate(5 293)',jewel(color,highlight,.68));
   else ornament+=wrap('translate(3 287) scale(.6)',path(mark,t.hi,1.12));
   art+=wrap('translate('+x+' 0) scale('+side+' 1)',ornament);
 }
 if(lv===2)return art+path('M188 588H214L225 583L236 588H262',highlight,.85);
 if(lv===3)return art+path('M178 588H199L208 582H219L225 577L231 582H242L251 588H272',highlight,1.25)+
   wrap('translate(225 584)',jewel(color,highlight,.53));
 const lower=lv===4?'M154 588Q183 586 199 580Q215 582 225 569Q235 582 251 580Q267 586 296 588Z':
   'M142 587Q174 585 191 579Q208 581 225 563Q242 581 259 579Q276 585 308 587L293 591H157Z';
 const crown=lv===4?'M136 77Q179 77 194 83Q215 88 225 97Q235 88 256 83Q271 77 314 77':
   'M120 77H157Q177 77 191 85Q206 87 225 102Q244 87 259 85Q273 77 293 77H330';
 art+=fill(lower,face)+path(lower,highlight,1.45)+path(crown,highlight,lv===5?1.55:1.15)+
   wrap('translate(225 581)',jewel(color,highlight,lv===5?1.12:.8));
 if(lv===5)art+=path('M161 585L179 581L193 583L207 577M243 577L257 583L271 581L289 585',t.hi,.9);
 return art;
}

function frameArt(card,group,lv,t,color){
 const face='url(#frameFace)',highlight='url(#frameHighlight)';
 const mark=symbols[group];
 const outer='M51 71.5H399Q420 71.5 420 93V572Q420 593 399 593H51Q30 593 30 572V93Q30 71.5 51 71.5Z';
 const inner='M54 80H396Q412 80 412 96V569Q412 585 396 585H54Q38 585 38 569V96Q38 80 54 80Z';
 const rail='M52 75.5H398Q416 75.5 416 94V571Q416 589 398 589H52Q34 589 34 571V94Q34 75.5 52 75.5Z';
 const stain=' color-interpolation="sRGB"';
 let drawing='<path d="'+outer+' '+inner+'" fill="'+face+'" fill-rule="evenodd"/>';
 drawing+=path(outer,'#26212d',1.25)+path(rail,highlight,.76)+path(inner,'#16131e',1.45);
 const scale=[.56,.68,.79,.90,1][lv-1];
 const corners=[[36,77,1,1],[414,77,-1,1],[36,588,1,-1],[414,588,-1,-1]];
 let cornerGradients='';
 corners.forEach(([x,y,sx,sy],i)=>{
   const dx=sx*scale,dy=sy*scale;
   const inverse='matrix('+[1/dx,0,0,1/dy,-x/dx,-y/dy].join(' ')+')';
   const localFace='url(#frameFace'+i+')',localHighlight='url(#frameHighlight'+i+')';
   cornerGradients+='<linearGradient id="frameFace'+i+'" href="#frameFace" gradientTransform="'+inverse+'"/>';
   cornerGradients+='<linearGradient id="frameHighlight'+i+'" href="#frameHighlight" gradientTransform="'+inverse+'"/>';
   const corner=baseCorner(lv,group,t,color,localFace,localHighlight);
   drawing+=wrap('translate('+x+' '+y+') scale('+[dx,dy].join(' ')+')',corner);
 });
 drawing+=railInlays(lv,mark,t,color,face,highlight);
 // Paint the sweep onto the metal. It then follows the frame's existing order around the portrait.
 let glintDefs='';
 if(t.glint){
   const [edge,peak,tail]=lv===5?['#9dcce7','#fff4e2','#ddb3e4']:[t.c,'#fff6ef',t.hi];
   glintDefs='<linearGradient id="glintColor" x1="-5%" y1="27%" x2="105%" y2="73%">'
     +'<stop offset=".35" stop-color="'+edge+'" stop-opacity="0"/><stop offset=".44" stop-color="'+edge+'"/>'
     +'<stop offset=".5" stop-color="'+peak+'"/><stop offset=".55" stop-color="'+tail+'"/>'
     +'<stop offset=".64" stop-color="'+tail+'" stop-opacity="0"/></linearGradient>'
     +'<pattern id="railGlint" width="450" height="610" patternUnits="userSpaceOnUse">'
     +'<rect class="rank-sweep" x="-184" y="68" width="818" height="530" fill="url(#glintColor)"/></pattern>';
   drawing+='<path d="'+rail+'" fill="none" stroke="url(#railGlint)" stroke-opacity="'+t.glint+'" '
     +'stroke-width="'+(lv===5?3:2)+'" vector-effect="non-scaling-stroke"/>';
 }
 const defs='<defs>'
  +'<linearGradient id="frameFace" gradientUnits="userSpaceOnUse" x1="34" y1="75" x2="419" y2="596"'+stain+'>'
  +'<stop stop-color="#8c8592"/><stop offset=".13" stop-color="'+t.c+'"/><stop offset=".42" stop-color="#4a4352"/><stop offset=".62" stop-color="#413d4b"/><stop offset=".92" stop-color="'+t.c+'"/><stop offset="1" stop-color="#7a6d7b"/></linearGradient>'
  +'<linearGradient id="frameHighlight" gradientUnits="userSpaceOnUse" x1="28" y1="71" x2="418" y2="596"'+stain+'>'
  +'<stop stop-color="'+t.hi+'"/><stop offset=".24" stop-color="'+color+'"/><stop offset=".54" stop-color="#8b8190"/><stop offset=".77" stop-color="'+t.c+'"/><stop offset="1" stop-color="'+t.hi+'"/></linearGradient>'
  +cornerGradients+glintDefs
  +'<clipPath id="frameTopHalf"><rect width="450" height="389"/></clipPath><clipPath id="frameBottomHalf"><rect y="389" width="450" height="221"/></clipPath>'
  +'<g id="faceEngraving">'+drawing+'</g></defs>';
 // The lower half covers the plaque seam. The upper half remains under the breaking portrait.
 card.querySelector('.frameTop').innerHTML=namespaceSvg(card, defs+'<use href="#faceEngraving" clip-path="url(#frameTopHalf)"/>');
 card.querySelector('.engraving').innerHTML=namespaceSvg(card, '<use href="#faceEngraving" clip-path="url(#frameBottomHalf)"/>');
}

function drawRankFrame(surface, partner) {
  const level = partner.level;
  const tier = cardRankTiers[level - 1];
  const group = partner.group;
  const theme = rankThemes[group];
  const { color } = theme;
  surface.dataset.svgId ||= 'rank-' + (++serial);
  frameArt(surface,group,level,tier,color);
  const card = surface.parentElement;
  card.style.setProperty('--rank-ink',tier.c);
  card.style.setProperty('--rank-highlight',tier.hi);
}
