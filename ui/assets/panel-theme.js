// panel-theme.js — 表情包设置页的整套配色跟着 Hana 当前主题走。
//
// 宿主给页面地址带上 hana-css（当前主题的样式表地址）与 hana-theme-appearance（明暗）；
// 换主题时还会发 hana.theme.changed 消息（payload 里带新的 cssUrl / palettes）。
// 这里把那份主题 CSS 取回来，解析 :root 里的 --bg / --bg-card / --accent / --text /
// --border / --danger 等变量，换算成设置页自己这套变量（--surface、--primary、
// --primary-light…）写到 <html> 行内。拿不到主题样式（本地预览、静态页）时什么都不写，
// 页面 CSS 里原来那套薄荷绿兜底继续生效。
//
// 在页面里单独读 cssUrl 解析，而不是把宿主主题样式挂进本页再读计算值：本页不少变量名
// 跟宿主同名（--bg / --text / --accent / --border…）含义却不同，挂进来会互相串味。

export const PANEL_VARS = [
  '--bg',
  '--surface',
  '--surface-alt',
  '--primary',
  '--primary-dark',
  '--primary-light',
  '--primary-ink',
  '--primary-rgb',
  '--text',
  '--text-muted',
  '--text-light',
  '--text-rgb',
  '--border',
  '--border-light',
  '--danger',
  '--danger-light',
  '--danger-line',
  '--danger-rgb',
  '--success',
  '--success-light',
  '--success-rgb',
  '--accent',
  '--accent-light',
  '--accent-ink',
  '--accent-line',
  '--accent-rgb',
  '--thumb',
  '--shadow',
  '--shadow-hover',
];

const WHITE = { r: 255, g: 255, b: 255 };
const BLACK = { r: 0, g: 0, b: 0 };
const CONTRAST_ON_WHITE = 4.5;
const DEFAULT_CORAL = { r: 232, g: 155, b: 176, a: 1 };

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

function triplet(color) {
  return `${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}`;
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
 * 从宿主主题 CSS 文本里读 :root 上的变量。
 * 宿主发给 App 的主题表已经把 [data-theme="x"] 改写成 :root（同 :root:not([data-theme])）。
 */
export function readHostVarsFromCss(cssText) {
  const vars = {};
  let pattern = false;
  const re = /:root\s*\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(String(cssText || '')))) {
    const body = match[1];
    if (/background-image\s*:/i.test(body)) pattern = true;
    for (const decl of body.split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) continue;
      const name = decl.slice(0, at).trim();
      const value = decl.slice(at + 1).trim();
      if (!name.startsWith('--') || !value) continue;
      vars[name] = value;
    }
  }
  return {
    bg: vars['--bg'],
    card: vars['--bg-card'],
    accent: vars['--accent'],
    accentHover: vars['--accent-hover'],
    text: vars['--text'],
    muted: vars['--text-muted'],
    textLight: vars['--text-light'],
    border: vars['--border'],
    green: vars['--green'],
    coral: vars['--coral'],
    danger: vars['--danger'],
    shadow: vars['--shadow'],
    pattern,
  };
}

/**
 * 把宿主主题变量换算成设置页自己的变量。缺 bg 或 accent 返回 null。
 */
export function derivePanelPalette(raw) {
  const bgParsed = parseThemeColor(raw?.bg);
  const accentParsed = parseThemeColor(raw?.accent);
  if (!bgParsed || !accentParsed) return null;

  const bg = flatten(bgParsed, WHITE);
  const accent = flatten(accentParsed, bg);
  const accentHover = parseThemeColor(raw.accentHover);
  const cardParsed = parseThemeColor(raw.card);
  const textParsed = parseThemeColor(raw.text);
  const mutedParsed = parseThemeColor(raw.muted);
  const textLightParsed = parseThemeColor(raw.textLight);
  const borderParsed = parseThemeColor(raw.border);
  const greenParsed = parseThemeColor(raw.green);
  const coralParsed = parseThemeColor(raw.coral);
  const dangerParsed = parseThemeColor(raw.danger);
  const isDark = luminance(bg) < 0.45;

  const deepSource = accentHover ? flatten(accentHover, bg) : accent;
  const primary = isDark ? accent : deepEnoughForWhite(deepSource);
  const primaryInk = isDark ? bg : WHITE;
  const primaryDark = isDark ? mix(primary, WHITE, 0.88) : mix(primary, BLACK, 0.86);
  const primaryLight = mix(accent, bg, isDark ? 0.18 : 0.12);

  const surface = cardParsed ? flatten(cardParsed, bg) : bg;
  const surfaceAlt = mix(accent, bg, isDark ? 0.12 : 0.06);

  const accentColor = coralParsed ? flatten(coralParsed, bg) : { ...DEFAULT_CORAL };
  const accentLight = mix(accentColor, bg, isDark ? 0.18 : 0.12);
  const accentInk = raiseContrast(accentColor, bg, CONTRAST_ON_WHITE);
  const accentLine = mix(accentColor, bg, isDark ? 0.45 : 0.55);

  const text = textParsed ? flatten(textParsed, bg) : (isDark ? WHITE : BLACK);
  const muted = mutedParsed ? flatten(mutedParsed, bg) : mix(text, bg, 0.62);
  const textLight = textLightParsed ? flatten(textLightParsed, bg) : mix(text, bg, 0.5);
  const border = borderParsed ? flatten(borderParsed, bg) : mix(text, bg, 0.16);
  const borderLight = mix(border, bg, 0.45);

  const dangerBase = dangerParsed
    ? flatten(dangerParsed, bg)
    : (isDark ? { r: 221, g: 143, b: 155, a: 1 } : { r: 196, g: 90, b: 78, a: 1 });
  const danger = raiseContrast(dangerBase, bg, CONTRAST_ON_WHITE);
  const dangerLight = mix(danger, bg, isDark ? 0.16 : 0.10);
  const dangerLine = mix(danger, bg, isDark ? 0.40 : 0.28);

  const successBase = greenParsed
    ? flatten(greenParsed, bg)
    : (isDark ? { r: 134, g: 201, b: 144, a: 1 } : { r: 74, g: 138, b: 94, a: 1 });
  const success = raiseContrast(successBase, bg, CONTRAST_ON_WHITE);
  const successLight = mix(success, bg, isDark ? 0.16 : 0.10);

  return {
    '--bg': rgb(bg),
    '--surface': rgb(surface),
    '--surface-alt': rgb(surfaceAlt),
    '--primary': rgb(primary),
    '--primary-dark': rgb(primaryDark),
    '--primary-light': rgb(primaryLight),
    '--primary-ink': rgb(primaryInk),
    '--primary-rgb': triplet(accent),
    '--text': rgb(text),
    '--text-muted': rgb(muted),
    '--text-light': rgb(textLight),
    '--text-rgb': triplet(text),
    '--border': rgb(border),
    '--border-light': rgb(borderLight),
    '--danger': rgb(danger),
    '--danger-light': rgb(dangerLight),
    '--danger-line': rgb(dangerLine),
    '--danger-rgb': triplet(danger),
    '--success': rgb(success),
    '--success-light': rgb(successLight),
    '--success-rgb': triplet(success),
    '--accent': rgb(accentColor),
    '--accent-light': rgb(accentLight),
    '--accent-ink': rgb(accentInk),
    '--accent-line': rgb(accentLine),
    '--accent-rgb': triplet(accentColor),
    '--thumb': rgb(mix(accent, bg, isDark ? 0.4 : 0.25)),
    '--shadow': isDark ? 'none' : `0 2px 8px ${rgba({ ...accent, a: 0.08 })}`,
    '--shadow-hover': isDark ? '0 4px 16px rgba(0, 0, 0, 0.35)' : `0 4px 16px ${rgba({ ...accent, a: 0.15 })}`,
  };
}

/**
 * 订阅宿主主题并换算设置页配色；返回一个 Promise（首次应用成功与否）。
 * env 可注入 window/document/location/fetch，方便测试。
 */
export function followPanelTheme(env = {}) {
  const win = env.window ?? (typeof window !== 'undefined' ? window : null);
  if (!win) return Promise.resolve(false);
  const doc = env.document ?? win.document;
  const loc = env.location ?? win.location;
  const fetchImpl = env.fetch ?? ((...args) => fetch(...args));

  const params = new URLSearchParams(loc?.search || '');
  let cssUrl = params.get('hana-css') || '';
  let appearance = params.get('hana-theme-appearance') || '';
  let seq = 0;

  async function apply() {
    if (!cssUrl) return false;
    const mine = ++seq;
    try {
      const response = await fetchImpl(cssUrl, { credentials: 'same-origin' });
      if (!response.ok) return false;
      const css = await response.text();
      if (mine !== seq) return false;
      const host = readHostVarsFromCss(css);
      const palette = derivePanelPalette(host);
      if (!palette) return false;
      const root = doc.documentElement;
      for (const [name, value] of Object.entries(palette)) root.style.setProperty(name, value);
      const bg = parseThemeColor(host.bg);
      const dark = bg ? luminance(flatten(bg, WHITE)) < 0.45 : appearance === 'dark';
      root.dataset.panelPalette = 'host';
      root.dataset.appearance = dark ? 'dark' : 'light';
      root.style.colorScheme = dark ? 'dark' : 'light';
      return true;
    } catch {
      return false;
    }
  }

  win.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || data.type !== 'hana.theme.changed') return;
    const payload = data.payload || {};
    if (typeof payload.appearance === 'string') appearance = payload.appearance;
    const paletteCss = payload.appearance && payload.palettes && payload.palettes[payload.appearance]
      ? payload.palettes[payload.appearance].cssUrl : '';
    const nextUrl = typeof payload.cssUrl === 'string' && payload.cssUrl ? payload.cssUrl : paletteCss;
    if (nextUrl) {
      cssUrl = nextUrl;
      void apply();
    }
  });

  return apply();
}

// 在页面里自动接上（Node 测试导入模块时 window 不存在，不会触发）。
if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof fetch === 'function') {
  void followPanelTheme();
}
