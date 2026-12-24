// sticker-compose-theme.js — 表情包输入面板的配色跟着 Hana 当前主题走。
//
// 宿主主题样式表由脚本挂到 link[data-host-theme="true"] 上，加载后把当前主题的
// --bg / --bg-card / --accent / --text / --border / --danger 等变量写到 :root。
// 面板自己的变量（--surface、--primary、--soft…）等宿主样式就位后，读这些颜色
// 换算成本面板的配色写回 <html> 行内。拿不到宿主变量（本地预览、静态页）时什么
// 都不写，CSS 里那两套浅绿 / 墨绿兜底继续生效。
//
// 跟 suggest-theme.js 一样：--bg / --text / --accent / --danger 不写行内——它们跟
// 宿主同名，让宿主的 :root 值自己生效（CSS 兜底用了 :where，压不住宿主）。
// 否则行内值会反过来盖住宿主，换主题时读到的就永远是旧颜色。
// 深色主题的 --accent 是浅色，实心按钮上的字要跟着翻成深墨。

export const MANAGED_VARS = [
  '--surface',
  '--primary',
  '--primary-ink',
  '--soft',
  '--line',
  '--muted',
  '--ink-strong',
  '--accent-ring',
  '--danger-ink',
  '--danger-soft',
  '--danger-line',
  '--thumb',
  '--refresh-line',
  '--pattern-mask',
];

const WHITE = { r: 255, g: 255, b: 255 };
const BLACK = { r: 0, g: 0, b: 0 };
const CONTRAST_ON_WHITE = 4.5;
// 宿主主题自带底图/花纹时，给 body 压的那层底色纱的不透明度。
const PATTERN_MASK_ALPHA = 0.5;

export function parseThemeColor(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  let match = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (match) {
    let hex = match[1];
    if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((c) => c + c).join('');
    if (hex.length !== 6 && hex.length !== 8) return null;
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    };
  }
  match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/i.exec(text);
  if (!match) return null;
  const alpha = match[4] === undefined
    ? 1
    : match[4].endsWith('%') ? parseFloat(match[4]) / 100 : parseFloat(match[4]);
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: Number.isFinite(alpha) ? alpha : 1 };
}

function flatten(color, backdrop) {
  const a = color.a === undefined ? 1 : Math.max(0, Math.min(1, color.a));
  if (a >= 1) return { r: color.r, g: color.g, b: color.b, a: 1 };
  return {
    r: color.r * a + backdrop.r * (1 - a),
    g: color.g * a + backdrop.g * (1 - a),
    b: color.b * a + backdrop.b * (1 - a),
    a: 1,
  };
}

function mix(color, backdrop, weight) {
  return {
    r: color.r * weight + backdrop.r * (1 - weight),
    g: color.g * weight + backdrop.g * (1 - weight),
    b: color.b * weight + backdrop.b * (1 - weight),
    a: 1,
  };
}

function rgb(color) {
  return `rgb(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)})`;
}

function rgba(color) {
  const a = color.a === undefined ? 1 : color.a;
  return `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${Number(a.toFixed(3))})`;
}

function luminance(color) {
  const channel = (value) => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 浅色主题的白字实心按钮：主色不够深就按比例压暗到白字至少 4.5:1。 */
function deepEnoughForWhite(color) {
  if (contrast(color, WHITE) >= CONTRAST_ON_WHITE) return color;
  let keep = 1;
  while (keep > 0 && contrast(mix(color, BLACK, keep), WHITE) < CONTRAST_ON_WHITE) keep -= 0.01;
  return mix(color, BLACK, Math.max(0, keep));
}

/** 把颜色朝白或朝黑掺，直到在 backdrop 上够读；够读就原样返回。 */
function raiseContrast(color, backdrop, target) {
  if (contrast(color, backdrop) >= target) return color;
  const toward = luminance(backdrop) > 0.5 ? BLACK : WHITE;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i += 1) {
    const k = (lo + hi) / 2;
    const mixed = {
      r: color.r * (1 - k) + toward.r * k,
      g: color.g * (1 - k) + toward.g * k,
      b: color.b * (1 - k) + toward.b * k,
      a: 1,
    };
    if (contrast(mixed, backdrop) >= target) hi = k;
    else lo = k;
  }
  return {
    r: color.r * (1 - hi) + toward.r * hi,
    g: color.g * (1 - hi) + toward.g * hi,
    b: color.b * (1 - hi) + toward.b * hi,
    a: 1,
  };
}

/**
 * 把宿主主题变量（字符串）换算成本面板变量。
 * raw: { bg, card, accent, accentHover, text, muted, border, danger }
 * 缺 bg 或 accent 返回 null（宿主主题样式还没就位）。
 */
export function deriveComposePalette(raw) {
  const bgParsed = parseThemeColor(raw?.bg);
  const accentParsed = parseThemeColor(raw?.accent);
  if (!bgParsed || !accentParsed) return null;

  const bg = flatten(bgParsed, WHITE);
  const accent = flatten(accentParsed, bg);
  const accentHover = parseThemeColor(raw.accentHover);
  const cardParsed = parseThemeColor(raw.card);
  const textParsed = parseThemeColor(raw.text);
  const mutedParsed = parseThemeColor(raw.muted) || textParsed;
  const borderParsed = parseThemeColor(raw.border);
  const dangerParsed = parseThemeColor(raw.danger);
  const isDark = luminance(bg) < 0.45;

  const deepSource = accentHover ? flatten(accentHover, bg) : accent;
  const deep = isDark ? deepSource : deepEnoughForWhite(deepSource);
  const inkOnAccent = isDark ? bg : WHITE;
  const text = textParsed ? flatten(textParsed, bg) : (isDark ? WHITE : BLACK);
  const muted = mutedParsed ? flatten(mutedParsed, bg) : mix(text, bg, 0.62);
  const line = borderParsed ? flatten(borderParsed, bg) : mix(text, bg, 0.16);
  const dangerBase = dangerParsed
    ? flatten(dangerParsed, bg)
    : (isDark ? { r: 221, g: 143, b: 155, a: 1 } : { r: 165, g: 91, b: 103, a: 1 });
  const danger = raiseContrast(dangerBase, bg, CONTRAST_ON_WHITE);
  const softWeight = isDark ? 0.17 : 0.12;
  const soft = mix(accent, bg, softWeight);

  return {
    '--surface': rgb(cardParsed ? flatten(cardParsed, bg) : bg),
    '--primary': rgb(isDark ? accent : deep),
    '--primary-ink': rgb(inkOnAccent),
    '--soft': rgb(soft),
    '--line': rgb(line),
    '--muted': rgb(muted),
    '--ink-strong': rgb(raiseContrast(isDark ? accent : deep, soft, CONTRAST_ON_WHITE)),
    '--accent-ring': rgba({ ...accent, a: isDark ? 0.22 : 0.16 }),
    '--danger-ink': rgb(danger),
    '--danger-soft': rgb(mix(danger, bg, isDark ? 0.14 : 0.10)),
    '--danger-line': rgb(mix(danger, bg, isDark ? 0.38 : 0.28)),
    '--thumb': rgb(mix(text, bg, isDark ? 0.42 : 0.22)),
    '--refresh-line': rgb(mix(accent, bg, isDark ? 0.36 : 0.22)),
    '--pattern-mask': rgba({ ...bg, a: PATTERN_MASK_ALPHA }),
  };
}

/** 宿主主题有没有给背景加花纹/底图（:root 或 body 上的 background-image）。 */
export function hasBackgroundPattern(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text || text === 'none' || text === 'initial' || text === 'unset') return false;
  return text.includes('url(') || text.includes('gradient(');
}

/** 读一下宿主主题有没有背景花纹，结果写到 html 的 data-host-pattern，CSS 据此压一层蒙版。 */
export function applyHostPattern() {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return false;
  const read = (element) => {
    try {
      return element ? getComputedStyle(element).backgroundImage : '';
    } catch {
      return '';
    }
  };
  const pattern = hasBackgroundPattern(read(document.documentElement)) || hasBackgroundPattern(read(document.body));
  const root = document.documentElement;
  if (pattern) root.dataset.hostPattern = 'true';
  else delete root.dataset.hostPattern;
  return pattern;
}

function readHostVars() {
  const style = getComputedStyle(document.documentElement);
  const read = (name) => style.getPropertyValue(name).trim();
  return {
    bg: read('--bg'),
    card: read('--bg-card'),
    accent: read('--accent'),
    accentHover: read('--accent-hover'),
    text: read('--text'),
    muted: read('--text-muted') || read('--text-light'),
    border: read('--border'),
    danger: read('--danger'),
  };
}

/** 读一次宿主主题变量写进面板变量；宿主样式还没到或缺关键色就返回 false。 */
export function applyComposePalette() {
  if (typeof document === 'undefined') return false;
  applyHostPattern();
  const palette = deriveComposePalette(readHostVars());
  if (!palette) return false;
  const root = document.documentElement;
  for (const [name, value] of Object.entries(palette)) root.style.setProperty(name, value);
  root.dataset.composePalette = 'host';
  return true;
}

let paletteApplyQueued = false;
/** 把多次变更并成一轮；等浏览器 / fetch 把新样式真正写进去后再读计算值。 */
function scheduleApply() {
  if (paletteApplyQueued) return;
  paletteApplyQueued = true;
  setTimeout(() => {
    paletteApplyQueued = false;
    applyComposePalette();
  }, 0);
}

function hostThemeStylesheet() {
  const existing = document.querySelector('link[data-host-theme="true"]');
  if (existing) return existing;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.dataset.hostTheme = 'true';
  document.head.appendChild(link);
  return link;
}

/**
 * 等宿主主题样式表挂上后同步面板配色；之后宿主换主题时样式表 href 会变，
 * 重新加载完成会再触发 link 的 load 事件，跟着再同步一遍。
 */
export function followComposePalette(hana) {
  if (typeof document === 'undefined') return;
  const link = hostThemeStylesheet();

  const syncLink = (snapshot) => {
    const url = snapshot?.cssUrl;
    if (url && link.getAttribute('href') !== url) link.setAttribute('href', url);
  };

  link.addEventListener('load', scheduleApply);

  try {
    hana?.theme?.subscribe?.((snapshot) => {
      syncLink(snapshot);
      scheduleApply();
    });
  } catch {
    // 老宿主没有主题接口，不影响样式表加载时的同步。
  }
  try {
    syncLink(hana?.theme?.getSnapshot?.());
  } catch {
    // 同上。
  }

  // 宿主 SDK 还会往 head 里塞一份 <style data-hana-theme-style>，而且它在 link
  // 后面，同名 :root 变量谁在后面谁赢。换主题时这两份更新有先后，只盯 link 的
  // load 可能读到 SDK 还没换掉的旧变量，所以直接盯住 head 的变化再算一遍。
  if (typeof MutationObserver === 'function' && document.head) {
    try {
      const observer = new MutationObserver(scheduleApply);
      observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    } catch {
      // 观察失败也不影响样式表加载时的同步。
    }
  }

  let tries = 0;
  const retry = () => {
    if (applyComposePalette()) return;
    if (tries++ < 40) setTimeout(retry, 50);
  };
  retry();
}
