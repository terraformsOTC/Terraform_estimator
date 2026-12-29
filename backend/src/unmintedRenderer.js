// Exact on-chain rendering for unminted Terraforms parcels.
//
// Mirrors TerraformsData.sol / TerraformsTokenURI_v2_0.sol (animationParameters)
// and TerraformsSVG.sol (makeSVG, generateAnimations, generateScript), producing
// byte-faithful static tokenSVG and animated tokenHTML for all 1,193 unminted
// parcels from their deterministic placement (`movingId`), palette, glyphs, and
// embedded MathcastlesRemix-Regular font.

const { ethers } = require('ethers');

const CONTRACT_SEED = 10196;
const CLASSES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
const ANIMATED_CLASSES = [7651, 65432, 7654321];
const DURATIONS = [300, 800, 8000];

// Level grid dimensions from TerraformsDataStorage.sol (levels 1..20).
const LEVEL_DIMENSIONS = [
  4, 8, 8, 16, 16, 24, 24, 24, 16, 32,
  32, 16, 48, 48, 24, 24, 16, 8, 8, 4,
];

// Plague alternate color pairs from TerraformsDataStorage.sol.
const PLAGUE_ALT_COLORS = [
  ['#ffffff', '#202020'],
  ['#b169ff', '#ff2436'],
  ['#eb048d', '#05a98d'],
  ['#0000ff', '#ffffff'],
  ['#ff0000', '#ffffff'],
  ['#eb8034', '#0000ff'],
  ['#ffb8ff ', '#202020'],
];

// Exact script body from TerraformsSVG.sol (v0 / terraforms.art works/p*.html).
const ONCHAIN_JS_BODY =
  ";function map(e,t,r,i,a){return i+(a-i)*(e-t)/(r-t)}RESOURCE/=1e4;let isDaydream=1==MODE||3==MODE,isTerraformed=2==MODE||4==MODE,isOrigin=3==MODE||4==MODE,classIds=['i','h','g','f','e','d','c','b','a'],charSet=[],uni=[9600,9610,9620,3900,9812,9120,9590,143345,48,143672,143682,143692,143702,820,8210,8680,9573,142080,142085,142990,143010,143030,9580,9540,1470,143762,143790,143810];function makeSet(e){let t=[];for(let r=e;r&lt;e+10;r++)t.push(String.fromCharCode(r));return t}let newSet,originalChars=[];for(let e of classIds){let t=document.querySelector('.'+e);if(t){let e=t.textContent;originalChars.push(e)}}if(charSet.push(originalChars),isOrigin)if(SEED&gt;9e3)for(let e of uni)charSet.push(makeSet(e));else charSet.push(makeSet(uni[Math.floor(SEED)%uni.length]));else if(SEED&gt;9970)for(let e of uni)charSet.push(makeSet(e));else SEED&gt;5e3&amp;&amp;charSet.push(makeSet(uni[Math.floor(SEED)%3]));charSet=charSet.flat();let mainSet=originalChars.reverse();SEED&gt;9950&amp;&amp;(mainSet=charSet);let gridEls=document.querySelectorAll('p'),grid=[],brushSize=2,pointerDown=!1,pointerShift=0,isEraser=!1,loopLength=10,airship=0;function erase(e){e.activeClass='j',e.setAttribute('class','j'),e.h=9,e.textContent}function draw(e){let t=classIds[pointerShift%classIds.length];e.activeClass=t,e.setAttribute('class',t),e.h=pointerShift%classIds.length}for(let e=0;e&lt;32;e++){grid.push([]);for(let t=0;t&lt;32;t++){let r=gridEls[t+32*e];grid[e][t]=r,r.originalClass=r.className,r.activeClass=r.originalClass,r.h=classIds.length-classIds.indexOf(r.originalClass)-1,r.originalH=r.h,isDaydream&amp;&amp;(r.style.webkitUserSelect='none',r.style.userSelect='none'),r.onpointermove=(i=&gt;{if(pointerDown&amp;&amp;isDaydream){for(let r=-brushSize;r&lt;brushSize;r++)for(let i=-brushSize;i&lt;brushSize;i++){let a=grid[Math.min(Math.max(0,e+r),31)][Math.min(Math.max(0,t+i),31)];isEraser?erase(a):draw(a)}isEraser?erase(r):draw(r)}})}}let speedFac=SEED&gt;6500?30:1;setInterval(()=&gt;{for(let e=0;e&lt;32;e++)for(let t=0;t&lt;32;t++){let r=gridEls[t+32*e];0==MODE?r.h&gt;6-RESOURCE&amp;&amp;(r.textContent=mainSet[Math.floor(.25*airship+(r.h+.5*e+.1*DIRECTION*t))%mainSet.length]):(isDaydream||isTerraformed)&amp;&amp;(0==r.h?SEED&lt;8e3?r.textContent=mainSet[Math.floor(airship/1e3+.05*e+.005*t)%mainSet.length]:r.textContent=mainSet[Math.floor(airship/2+.05*e)%mainSet.length]:(r.textContent=charSet[Math.floor(airship/speedFac+e+r.h)%charSet.length],SEED&gt;5e3&amp;&amp;Math.random()&lt;.005&amp;&amp;(r.style.fontSize=`${3+airship%34}px`))),'j'!=r.originalClass&amp;&amp;'j'!=r.activeClass||(r.textContent=' ')}airship+=1},loopLength),document.addEventListener('keyup',e=&gt;{'e'==e.key&amp;&amp;(isEraser=!1)}),document.addEventListener('keydown',e=&gt;{'e'==e.key?isEraser=!0:'q'==e.key?brushSize=(brushSize+1)%4:'a'==e.key&amp;&amp;pointerShift++}),document.querySelector('svg').onpointerdown=(()=&gt;{pointerShift++,pointerDown=!0}),document.querySelector('svg').onpointerup=(()=&gt;{pointerDown=!1;for(let e of gridEls)e.style.animation='none',e.offsetHeight,e.style.animation=null}),document.querySelector('svg').onpointerleave=(()=&gt;{pointerDown=!1});</script>";

/**
 * Derive exact on-chain CSS animation parameters from a parcel's placement (`movingId`).
 * Matches TerraformsData.sol / TerraformsTokenURI_v2_0.sol animationParameters(placement, 10196).
 */
function deriveAnimationParams(placement) {
  const actHash = BigInt(
    ethers.solidityPackedKeccak256(['uint256', 'uint256', 'string'], [placement, CONTRACT_SEED, 'activation']),
  );
  const isPlague = (actHash % 10000n) >= 9990n;
  const sorter = BigInt(
    ethers.solidityPackedKeccak256(['uint256', 'uint256'], [placement, CONTRACT_SEED]),
  );

  let classesAnimated;
  let duration;
  let durationInc = 0;
  let delay = 0;
  let delayInc = 0;
  let bgDuration = 0;
  let bgDelay = 0;
  let easing = 'steps(1)';
  let altColors = null;

  if (isPlague) {
    classesAnimated = 876543210;
    duration = Number(100n + (sorter % 400n));
    durationInc = duration;
    if (sorter % 2n === 0n) {
      delay = Number(2000n + (sorter % 2000n));
      delayInc = delay;
      bgDelay = delay * 11;
    }
    bgDuration = 50;
    altColors = PLAGUE_ALT_COLORS[Number((sorter / 10n) % 7n)];
  } else {
    const m1 = Number((sorter / 1000n) % 100n);
    classesAnimated = m1 < 50 ? ANIMATED_CLASSES[2] : (m1 < 80 ? ANIMATED_CLASSES[1] : ANIMATED_CLASSES[0]);

    const m2 = Number(sorter % 100n);
    duration = m2 < 60 ? DURATIONS[2] : (m2 < 90 ? DURATIONS[1] : DURATIONS[0]);

    if (Number((sorter / 10000n) % 100n) < 10) {
      delayInc = Math.floor(duration / 10);
    } else if (classesAnimated > 100000) {
      delayInc = Math.floor(duration / 7);
    } else if (classesAnimated > 10000) {
      delayInc = Math.floor(duration / 5);
    } else {
      delayInc = Math.floor(duration / 4);
    }

    if (
      duration === DURATIONS[2]
      || (duration === DURATIONS[1] && Number((sorter / 100n) % 100n) >= 50)
    ) {
      easing = 'linear alternate both';
    }

    if (sorter % 4n === 0n && duration !== DURATIONS[0]) {
      durationInc = Math.floor(duration / 5);
    }
  }

  const animClasses = [];
  let rem = classesAnimated;
  let mult = 0;
  for (let i = 0; i < 9; i++) {
    if (i === rem % 10) {
      animClasses.push({
        cls: CLASSES[i],
        duration: duration + durationInc * mult,
        delay: delay + delayInc * mult,
      });
      mult += 1;
      rem = Math.floor(rem / 10);
    }
  }

  return {
    isPlague,
    easing,
    animClasses,
    altColors,
    bgDuration,
    bgDelay,
  };
}

/**
 * Parse a coordinate string into { level, x, y, slug, key }.
 * Accepts canonical "1-0-3", "1/0/3", "Level 1 at {0, 3}", "Level 1 {0,3}", "L1/X0/Y3".
 */
function parseUnmintedCoords(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  let m = s.match(/^(\d{1,2})\s*[-/]\s*(\d{1,2})\s*[-/]\s*(\d{1,2})$/);
  if (!m) {
    m = s.match(/^(?:level|l)\s*(\d{1,2})\s*(?:at\s*)?\{\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\}$/i);
  }
  if (!m) {
    m = s.match(/^l\s*(\d{1,2})\s*[/\s·]+\s*x\s*(\d{1,2})\s*[/\s,]+\s*y\s*(\d{1,2})$/i);
  }
  if (!m) return null;
  const level = parseInt(m[1], 10);
  const x = parseInt(m[2], 10);
  const y = parseInt(m[3], 10);
  if (level < 1 || level > 20) return null;
  const dim = LEVEL_DIMENSIONS[level - 1];
  if (x < 0 || x >= dim || y < 0 || y >= dim) return null;
  return { level, x, y, slug: `${level}-${x}-${y}`, key: `${level}/${x}/${y}` };
}

const HEX_COLOR = /^#[0-9a-fA-F]{3,8}\s*$/;

function safeHex(c, fallback = '#000000') {
  return typeof c === 'string' && HEX_COLOR.test(c) ? c : fallback;
}

function escapeXmlChar(ch) {
  if (ch == null || ch === '') return '&#160;';
  return String(ch)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeEasing(easing) {
  return easing === 'linear alternate both' ? 'linear alternate both' : 'steps(1)';
}

function buildSvgMain(anim, fontData) {
  const colors = anim.colors || {};
  const chars = anim.chars || {};
  const bg = safeHex(colors.bg, '#000000');
  const fontSize = Number.isInteger(anim.fontSize) && anim.fontSize >= 6 && anim.fontSize <= 64
    ? anim.fontSize
    : 15;
  const boldString = anim.fontWeight === 'bold' ? 'font-weight:bold;' : '';

  const fontFace = fontData
    ? `@font-face {font-family:'MathcastlesRemix-Regular';font-display:block;src:url(data:application/font-woff2;charset=utf-8;base64,${fontData}) format('woff');}`
    : '';

  let cssColors = '';
  for (let i = 0; i < 9; i++) {
    const cls = CLASSES[i];
    cssColors += `.${cls}{color:${safeHex(colors[cls], bg)};}`;
  }
  cssColors += `.r{background-color:${bg};}`;

  const grid = String(anim.grid || '');
  const cellParts = new Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    const cls = grid[i];
    const safeCls = cls >= 'a' && cls <= 'j' ? cls : 'j';
    const glyph = safeCls === 'j' ? '&#160;' : escapeXmlChar(chars[safeCls]);
    cellParts[i] = `<p class='${safeCls}'>${glyph}</p>`;
  }

  return (
    "<svg version='2.0' encoding='utf-8' viewBox='0 0 388 560' preserveAspectRatio='xMidYMid' xmlns:xlink='http://www.w3.org/1999/xlink' xmlns='http://www.w3.org/2000/svg'><style>"
    + fontFace
    + '.meta{width:388px;height:560px;}.r{box-sizing: border-box;width:388px;height:560px;padding:24px;font-size:'
    + `${fontSize}px;${boldString}`
    + "display:grid;grid-template-columns:repeat(32, 3%);grid-template-rows: repeat(32, 16px);grid-gap: 0px;justify-content: space-between;}p{font-family:'MathcastlesRemix-Regular',monospace;margin:0;text-align: center;display:flex;justify-content:center;align-items:center;}"
    + cssColors
    + "</style><foreignObject x='0' y='0' width='388' height='560'><div class='meta' xmlns='http://www.w3.org/1999/xhtml'><div class='r'>"
    + cellParts.join('')
    + '</div></div></foreignObject><style>body, svg{overflow-x:hidden; overflow-y: hidden; margin:0; padding:0}'
  );
}

/**
 * Build exact on-chain static SVG (zero keyframes, zero script) matching tokenSVG.
 */
function buildUnmintedSvg(anim, fontData) {
  return buildSvgMain(anim, fontData) + '</style></svg>';
}

/**
 * Build exact on-chain animated HTML matching TerraformsSVG.sol / terraforms.art works/p*.html.
 */
function buildUnmintedHtml(anim, fontData) {
  const svgMain = buildSvgMain(anim, fontData);
  const easing = safeEasing(anim.easing);
  const colors = anim.colors || {};
  const bg = safeHex(colors.bg, '#000000');

  let animations = '';
  for (const item of anim.animClasses || []) {
    const cls = item.cls;
    if (typeof cls !== 'string' || !/^[a-i]$/.test(cls)) continue;
    const dur = Math.max(1, Math.floor(Number(item.duration) || 300));
    const delay = Math.max(0, Math.floor(Number(item.delay) || 0));
    animations += `.${cls}{animation:x ${dur}ms ${delay}ms ${easing} infinite;}`;
  }

  if (anim.isPlague && Array.isArray(anim.altColors) && anim.altColors.length === 2) {
    const c0 = safeHex(anim.altColors[0], '#ffffff');
    const c1 = safeHex(anim.altColors[1], '#202020');
    const bgDur = Math.max(1, Math.floor(Number(anim.bgDuration) || 50));
    const bgDel = Math.max(0, Math.floor(Number(anim.bgDelay) || 0));
    // Matches TerraformsSVG.sol setBackgroundAnimation + setKeyframes for Plague.
    animations += `.r{animation: z ${bgDur}ms ms ${easing}${bgDel}ms infinite;}`;
    animations += `@keyframes x{0%{color:${c0};}50%{color:${c1}}}@keyframes z{0%{background-color:${c0};}50%{background-color:${c1}}}`;
  } else {
    let stops = '';
    for (let i = 0; i < 9; i++) {
      stops += `${i * 10}%{color:${safeHex(colors[CLASSES[i]], bg)};}`;
    }
    stops += `90%{color:${bg};}`;
    animations += `@keyframes x{${stops}}`;
  }

  const seed = Math.max(0, Math.floor(Number(anim.seed) || 0));
  const resource = Math.max(0, Math.floor(Number(anim.resource) || 0));
  const script = `<script>let MODE=0;let RESOURCE=${resource};let DIRECTION=0;const SEED=${seed}${ONCHAIN_JS_BODY}`;

  return (
    "<html><head><meta charset='UTF-8'><meta name='darkreader-lock'><style>html,body,svg{margin:0;padding:0; height:100%;text-align:center;}</style></head><body>"
    + svgMain
    + animations
    + '</style>'
    + script
    + '</svg></body></html>'
  );
}

module.exports = {
  CONTRACT_SEED,
  LEVEL_DIMENSIONS,
  PLAGUE_ALT_COLORS,
  deriveAnimationParams,
  parseUnmintedCoords,
  buildUnmintedSvg,
  buildUnmintedHtml,
};
