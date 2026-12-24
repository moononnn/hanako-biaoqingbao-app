// 聊天流图片卡的共用视图：纸飞机（用户发的）与伙伴配图共用这一份。
// v0.1.17 - 按反馈把显示还原成插件版配图卡的样子：不显示卡片标题与来源小字，
// 图下方直接给「喜欢 / 应景 / 不喜欢」三键，反馈写进 App 自己的偏好账本
// （走 /api/message-card/feedback，按卡片记录里的表情包和伙伴落账）。
// v0.1.29 - 点过「不喜欢」之后多一个「和小花聊聊」：聊天面板就开在这张卡片里，
// 不另开一屏；模型给的改动建议以「现在 → 改完以后」逐行落在消息流末尾，
// 每行可以单独丢掉，底下一个大按钮确认，回包没接住就先回查落盘再说话。
import { hana } from './sdk.js';

// 宿主聊天列的窄档：宽度上限按老卡片保持 316，实际宽度跟着图片和用户的尺寸档位走。
const CARD_MAX_WIDTH = 316;
const CLAIM_DIAGNOSTIC_VERSION = 'render-diag-0.2.5';
const CARD_MIN_WIDTH = 120;
// 固定档位的宽度（preferences 里头的 small / medium / large）
const MODE_WIDTH = { small: 180, medium: 240, large: CARD_MAX_WIDTH };
const DEFAULT_CONFIG = { sizeMode: 'auto', smallImageFit: true, smallImageThreshold: 200 };
// v0.1.27 - 卡头标题由页面自己交给宿主。宿主清单里那个静态的「表情包」是分类名，
// 图片就在旁边，再说一遍等于什么也没说；这里按「谁发的 + 当时什么情绪」拼一句人话。
// 名字、情绪缺一个就退掉那一截，两个都缺也不能剩个空标题。
const USER_NAME_FALLBACK = '你'; // v0.5.1：标题用配置里的显示名，读不到才用「你」
const PARTNER_NAME_MAX = 12;
const PARTNER_EMOTION_MAX = 8;

// 超长的、带引号换行的、不是字符串的一律当没有，宁可少写一截也不让标题里冒出半句脏字。
function titlePiece(value, maxLength) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[「」"']/g, '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > maxLength) return '';
  return text;
}

function cardTitleFor({ sender, agentName, emotion, userName } = {}) {
  if (sender !== 'partner') return (titlePiece(userName, PARTNER_NAME_MAX) || USER_NAME_FALLBACK) + '丢了一张过来';
  const name = titlePiece(agentName, PARTNER_NAME_MAX);
  const mood = titlePiece(emotion, PARTNER_EMOTION_MAX);
  const head = name ? name + ' 顺手配了张' : '顺手配了张';
  return mood ? head + '「' + mood + '」的表情包' : head + '表情包';
}
// 图片自身的高度兜底：超过它的竖图按高度反推宽度，不让一张图顶出聊天流。
const CARD_MAX_IMAGE_HEIGHT = 320;
const BODY_PADDING = 12;
// v0.1.29 - 聊天面板的高度写死像素，跟 CSS 里 .chat-panel 的 height 一致。
// 不用 vh，理由跟图片高度上限那条一样：vh 就是宿主给的框，与上报高度互相驱动成循环。
const CHAT_PANEL_HEIGHT = 340;
// 建议卡里认得的字段和它们的中文名。不认识的一律不提交，宁可少改也不乱写。
// v0.8.4 - 加 occasion：聊天里说「这张以后只在早上用」时，建议卡能带上限用场合
const CHAT_FIELDS = ['description', 'semantic_description', 'emotion', 'scene', 'keywords', 'occasion'];
const CHAT_FIELD_LABELS = { description: '描述', semantic_description: '语义描述', emotion: '情绪', scene: '场景', keywords: '关键词', occasion: '限用场合' };
const CHAT_EMPTY_HINT = '这张图不太合适？说说哪里不对，我陪你调。\n比如：它表达的是撒娇，不是开心。';

// 建议里每个字段的「能看懂的样子」：数组用顿号连起来，空值当没有。
function formatTagValue(field, value) {
  if (Array.isArray(value)) return value.filter((item) => String(item ?? '').trim()).join('、');
  return String(value ?? '').trim();
}

// 只留下真的变了的字段：前后一模一样、或者建议里没给这个字段，都不进建议卡。
// 一条都没有时卡片自己会说「没看出要改的」，不拿空对照糊弄人。
function buildSuggestionRows(suggestion, oldTags) {
  const rows = [];
  for (const field of CHAT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(suggestion || {}, field)) continue;
    const before = formatTagValue(field, oldTags?.[field]);
    const after = formatTagValue(field, suggestion[field]);
    if (!after || after === before) continue;
    rows.push({ field, label: CHAT_FIELD_LABELS[field] || field, before, after });
  }
  return rows;
}

// 聊天出错时把内部话翻成人话。模型没配是最常见的一种，得指路。
function chatErrorText(raw) {
  const text = String(raw || '');
  // v0.1.30 - 聊天默认跟随伙伴当前模型；这条只在连伙伴模型和模型目录都拿不到时出现
  if (text.includes('没找到能聊天的模型')) {
    return '暂时没找到能用的模型：去设置里给这位伙伴选一个对话模型，再回来聊';
  }
  if (text.includes('内容分析模型未启用') || text.includes('请先在设置中选择内容分析模型')) {
    return '还没挑聊天用的模型：去表情包设置里选一个「内容分析模型」，再回来聊';
  }
  if (text.includes('会话已过期')) return '这轮上下文过期了，收起聊天再打开一次接着聊';
  if (text.includes('表情包不存在')) return '这张图已经不在图库里了，改不了标签';
  if (text.includes('空正文')) return '模型这轮只想了没说，再发一次试试';
  return text ? '没接上：' + text : '没接上，再试一次？';
}

// 回查落盘：改完了但回包没接住时，直接读图库看那几个字段是不是已经变成建议值了。
// 宁可多查一次，也不能把「其实改成功了」报成失败让用户重复点。
function stickerFieldValue(sticker, field) {
  if (!sticker) return '';
  if (field === 'description') return String(sticker.description || '').trim();
  if (field === 'semantic_description') return String(sticker.semantic_description || '').trim();
  // v0.8.4 - 场合锁在顶层，不在 tags 里；从 tags 取会永远拿到空，回查时就误判成「没落盘」
  if (field === 'occasion') return Array.isArray(sticker.occasion) ? sticker.occasion : [];
  return Array.isArray(sticker.tags?.[field]) ? sticker.tags[field] : [];
}

function patchLanded(sticker, patch) {
  return Object.keys(patch).every((field) =>
    formatTagValue(field, stickerFieldValue(sticker, field)) === formatTagValue(field, patch[field]));
}

// 2026-12-17 - 卡片自己的请求也要有耐心上限：取记录、取图、取聊天记录以前都没有超时。
// 07:16 现场四条请求发出去之后彻底没声音，卡片就停在「正在读取」上，直到下次重挂。
// 超时算一种可重试的失败，load 的 catch 里换一拍再试；别的错照旧直接说原因。
const FETCH_TIMEOUT_MS = 8000;
const LOAD_RETRY_DELAYS = [1500, 4000];

function fetchWithTimeout(route, init, timeoutMs = FETCH_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error('请求超时');
      error.timeout = true;
      reject(error);
    }, timeoutMs);
    let pending;
    try { pending = Promise.resolve(hana.api.fetch(route, init)); } catch (error) { pending = Promise.reject(error); }
    pending.then((response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    }, (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

export function mountMessageCard({ showCaption = false } = {}) {
  const message = document.querySelector('.message');
  const image = document.getElementById('image');
  const caption = document.getElementById('caption');
  // v0.8.6 - 卡片自己画的标题行（宿主卡头在文档重建后会退回默认值，不能靠它）。
  const cardHead = document.getElementById('card-head');
  const status = document.getElementById('status');
  // v0.8.3 - 卡片上那两组常驻按钮整个删了（反馈全在右键菜单里）：
  // fb-card / fb-pos / fb-fit / fb-neg / fb-misfit / fb-chat-row / fb-chat-btn 都不再存在。
  const toast = document.getElementById('fb-toast');
  const chatPanel = document.getElementById('chat-panel');
  const chatThumb = document.getElementById('chat-thumb');
  const chatCollapse = document.getElementById('chat-collapse');
  const chatMsgs = document.getElementById('chat-msgs');
  const chatInput = document.getElementById('chat-input');
  const chatSendBtn = document.getElementById('chat-send-btn');
  // v0.8.3 - 右键悬浮菜单：原来的常驻三键收进这里
  const ctxMenu = document.getElementById('ctx-menu');
  const ctxPos = document.getElementById('ctx-pos');
  const ctxFit = document.getElementById('ctx-fit');
  const ctxNeg = document.getElementById('ctx-neg');
  const ctxMisfit = document.getElementById('ctx-misfit');
  const ctxPin = document.getElementById('ctx-pin');
  const ctxChat = document.getElementById('ctx-chat');
  // 2026-12-17 - 右键菜单尾部的「删除」+ 卡片里自己的确认条与删后占位
  const ctxDel = document.getElementById('ctx-del');
  const delConfirm = document.getElementById('del-confirm');
  const delYes = document.getElementById('del-yes');
  const delNo = document.getElementById('del-no');
  const deletedNote = document.getElementById('deleted-note');

  let generation = 0;
  let binding = '';
  let imageUrl = null;
  // v0.5.4 - 「设了 src、还没 load/error」这段窗口。这期间只报高度不报宽度，
  // 因为宿主卡槽宽度只增不减，图片就绪前报一次满宽就再也收不回来（issue #2）。
  let imagePending = false;
  // v0.7.9 - 不再推迟上报：宿主先把卡片挂在它自己的大框里（实测 726x480，比聊天列宽一倍），
  // 只有我们报一次尺寸它才收。原来为了防「小图宽度被焊死」而拖到图片就绪才报，
  // 代价就是那个大框要占一秒，用户看到的就是「读取中突然满屏，然后缩回来」。
  // 实测宿主给的下限就是聊天列宽（近 3000 条日志里 vw 只有 315 一个值），窄于它本来就无效，
  // 所以拖着不报什么也换不来。现在首帧就报宽，让宿主尽快回到列宽。
  let lastSize = '';
  let recordId = '';
  let boundSessionId = '';
  let feedback = null;
  let feedbackKind = null;
  // 收藏进快捷面板（和面板里「我的收藏」/纸飞机收藏同一份 pinnedIds）
  let pinned = false;
  let pinPending = false;
  let pending = false;
  let queuedTap = null;
  let toastTimer = null;
  // 宿主递来空上下文时自己多试几次：它重新装载 App 后会补身份，偶尔也会迟一步。
  let reviveTimer = null;
  let reviveTries = 0;
  // 2026-09 新增：宿主把同一条图片消息挂了两个实例时，后到的那个先退让再决定去留。
  let claimTimer = null;
  // 2026-12-17 - 高度守护单独一条表：不跟认领请求同一路，认领请求卡住或心跳停了它也能补报尺寸。
  let heightGuardTimer = null;
  let claimBusy = false;
  let claimContext = null;
  let claimToken = null;
  let stoodDown = false;
  // v0.8.5 - 框被收成 0 高时的自愈节奏（见 checkClaim）。
  let lastHeightRecover = 0;
  // 2026-12-17 - 请求超时后的重试账：只重试超时这种失败，最多两次。
  let loadRetryTimer = null;
  let loadRetryTries = 0;
  let config = { ...DEFAULT_CONFIG };
  // v0.1.29 - 内联聊天的状态。聊天不落盘：卡片被宿主重放（切窗口回来）时回到三键状态，
  // 聊天记录本来就在服务端会话里，收起或过期后重开会话，不假装还记得。
  let chatOpen = false;
  let chatStickerId = '';
  let chatSessionId = null;
  let chatBusy = false;
  let chatSuggestion = null;   // { rows: [...], fields: { 字段: 原始建议值 } }
  let chatDropped = new Set();
  let chatApplied = false;
  // v0.1.30 - 卡片记录里还留着上次没聊完的账（有聊天记录 / 已经销案）。
  // 有账时入口写「接着聊」，销案（确认改完）后记录清掉、返回「和小花聊聊」。
  let chatHasLog = false;
  let chatSettled = false;
  let ctxOpen = false;
  // 2026-12-17 - 原图已经从图库删掉：卡片停在占位态，右键不再出菜单，重新认领也不再拉图。
  let deleted = false;
  let deleteBusy = false;

  // 尺寸档位与反馈按钮开关都读同一份显示配置（偏好设置 → 配图卡片）。
  // 读不到就用默认值：卡片照常显示，不让配置读失败拖累图片。
  const configReady = (async () => {
    try {
      const response = await hana.api.fetch('/api/display-config');
      const result = await response.json();
      if (result?.ok && result.data) config = { ...DEFAULT_CONFIG, ...result.data, userName: typeof result.userName === 'string' ? result.userName : '' };
    } catch { /* 用默认值 */ }
  })();
  // v0.5.4 - 档位和三键开关都在这份配置里，它们直接决定宽度需求：读回来必须重报一次。
  // 不补这一拍，首帧就会按默认值（三键显示、auto 档）报宽，之后再想收窄也收不回去。
  // 三键的显隐也要跟着配置重算：配置比图片回包晚到时，按钮会按默认值错显一遍。
  // v0.5.5 - 图片是否放大也要补算：之前只在图片加载那条路上设一次，配置晚到就会把
  // 「图片铺满 100%」和「宽度只报 132」搭在一起，结果是图被放大却只给了 122 高的框，上下全裁。
  configReady.then(() => { applyImageUpscale(); resize(true); }).catch(() => {});

  // 图片是否铺满内容宽（关掉「小图自适应」时铺满）。只此一处，加载后和配置回来都走它。
  function applyImageUpscale() {
    if (image?.style) image.style.width = config.smallImageFit === false ? '100%' : '';
  }
  // v0.1.23 - 图片高度上限已改回固定像素（页面 CSS 不再用 vh），这里继续按自然尺寸反推宽度。
  // 宽度跟图片自然尺寸算，不看渲染后的宽度：宿主按我们上报的值改窗宽，
  // 拿渲染宽度回算会自己卷成一个小盒子。
  // 档位（偏好设置 → 配图卡片）决定上限：auto = 小图原尺寸、大图填满聊天列；
  // small/medium/large = 对应档位宽，开着「小图自适应」时不把比档位小的图放大。
  // v0.8.3 - 「三键行要的宽」那套计算整个拆了：三键已经不常驻，卡片宽度只看图片。

  // v0.8.3 - 反馈入口全部在右键菜单里，卡片上那排常驻三键不再存在，
  // 所以宽度需求只剩图片自己（档位只当上限）。
  function targetWidth() {
    // v0.1.29 - 聊天模式下不看图片多大，面板本身需要一整条宽度（窄图卡片也撑到上限）。
    if (chatOpen) return CARD_MAX_WIDTH;
    // v0.5.4 - 回到「卡片跟着内容走」，跟插件版 fitCard 一个口径：宽度 = max(图片要的宽, 三键行要的宽)。
    // 宿主对 card 槽位的宽度是 max(50, 请求宽, 当前宽)，只增不减；所以首帧报多窄，卡片就多窄，
    // 之后想收回去得等重新挂载。三键关掉时需求只剩图片宽，卡片就贴成图片那么大（issue #2 要的效果）。
    // 档位只是上限：auto / large 封 316，small / medium 依次收窄。
    const mode = config.sizeMode || 'auto';
    const cap = Math.min(CARD_MAX_WIDTH, MODE_WIDTH[mode] || CARD_MAX_WIDTH);
    const naturalW = Number(image?.naturalWidth) || 0;
    // 关掉「小图自适应」时图片放大铺满上限；开着就按原尺寸，不放大防糊。
    const imgWant = naturalW > 0 && config.smallImageFit !== false ? naturalW + BODY_PADDING : cap;
    const want = imgWant;
    return Math.max(CARD_MIN_WIDTH, Math.min(cap, want));
  }

  // 图片在卡片里真正画多高。
  // 「小图自适应」开着时图片不放大，宽度就是它自己的宽度（只有比内容宽时才被 max-width 压下来）；
  // 按内容宽算会把矮图算高，多出来的高度在宿主给的框里就变成上下两条白边
  // （2026-10-25 实机：120x110 的图被算成 165，卡片里凭空多出 55px 空白）。
  function imageDrawHeight(contentW, naturalW, naturalH, upscale) {
    if (!(naturalW > 0) || !(naturalH > 0)) return 0;
    const shownW = upscale ? contentW : Math.min(contentW, naturalW);
    return Math.min(CARD_MAX_IMAGE_HEIGHT, Math.round(shownW * naturalH / naturalW));
  }

  // v0.1.26 - 高度不再量渲染结果，改成按「图片自然尺寸 + 我们上报的宽度」推算。
  // 渲染高度是被宿主给的框钳着的，而那个框又是我们自己报上去的：框矮 → 图被压小 →
  // 量到更小 → 再报更小，自锁在矮框里出不来（现场日志：1254x1254 的图在视口 51px 时
  // 被量成 316x51，和正确的 316x353 抢同一个框，来回把图压成一条）。
  // 只有图片高度需要推算；配文、按钮行、状态行的高度由内容决定，量 DOM 是准的。
  function measureHeight() {
    // v0.1.29 - 聊天模式下整个卡片就一个面板：高度跟 CSS 写死的面板高走，
    // 不去量渲染结果（那会被宿主给的框反向钉住，图片那一版已经吃过这个亏）。
    if (chatOpen) return CHAT_PANEL_HEIGHT + BODY_PADDING;
    const parts = [];
    const naturalW = Number(image?.naturalWidth) || 0;
    const naturalH = Number(image?.naturalHeight) || 0;
    if (image && !image.hidden) {
      if (naturalW > 0 && naturalH > 0) {
        // 与 CSS 一致：图片占满内容宽（body padding 左右各 6px），高度上限 320px；
        // 小图不放大时占的是它自己的宽，高就跟着它自己的比例算（见 imageDrawHeight）。
        const contentW = Math.max(1, targetWidth() - BODY_PADDING);
        const drawH = imageDrawHeight(contentW, naturalW, naturalH, config.smallImageFit === false);
        if (drawH > 0) parts.push(drawH);
      } else {
        // 图片还没量到自然尺寸（比如加载中），这时才退回渲染高度当兜底。
        const rect = typeof image.getBoundingClientRect === 'function' ? image.getBoundingClientRect() : null;
        if (rect?.height) parts.push(Math.ceil(rect.height));
      }
    }
    // 空的行在 CSS 里是 display:none，量出来就是 0，所以只看高度，不用文本判断。
    const elementHeight = (element) => {
      if (!element || element.hidden) return 0;
      const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : null;
      return rect?.height ? Math.ceil(rect.height) : 0;
    };
    parts.push(elementHeight(caption));
    // v0.8.3 - 入口行和常驻三键都删了，高度只剩图片、配文与状态行。
    parts.push(elementHeight(status));
    // 2026-12-17 - 删除确认条和删后占位也是卡片里的流式内容，不计进高度就会被宿主裁掉。
    parts.push(elementHeight(delConfirm));
    parts.push(elementHeight(deletedNote));
    // 2026-12-17 - 小图卡片上菜单退成卡片内块时，菜单高度也算进卡片，不然宿主框装不下它。
    if (ctxOpen && ctxMenu && !ctxMenu.hidden && ctxMenu.classList.contains('ctx-inline')) parts.push(elementHeight(ctxMenu));
    const visible = parts.filter(part => part > 0);
    if (!visible.length) return 0;
    // .message 是 flex column、gap 8px：可见子元素之间各留一道。
    return visible.reduce((sum, part) => sum + part, 0) + (visible.length - 1) * 8 + BODY_PADDING;
  }

  // v0.1.17 - force 用于「页面重新可见 / 卡片重新挂载」：宿主可能已经丢了我们的尺寸，
  // 只看变化会漏报，卡片就会停在宿主给的那个大框上。
  // v0.1.23 - 加 1px 容差：宿主改框会触发 ResizeObserver 回环，容差挡掉亚像素级的来回报，
  // 避免尺寸在 1~2px 之间反复弹（逐次都报会把宿主也拖进循环）。
  let lastW = 0;
  let lastH = 0;
  function resize(force = false) {
    // 已经让位退出的实例不再上报：让它把自己的高度报回去，聊天流里会凭空多出一截空白。
    if (stoodDown) return;
    // v0.1.26 - 看不见的实例不上报尺寸。切换对话框时宿主会把同一个卡另挂到视口宽 0 的框里，
    // 那时量到的宽高都是残值（现场日志里的 316x51、vw=0），报上去只会把可见实例
    // 已经撑好的框压扁、图只剩一条。
    if (document.hidden || !window.innerWidth) return;
    const height = measureHeight();
    if (!height) return;
    // v0.5.4 - 图片还在加载时不报宽度，只报高度。
    // 宿主算宽度是 max(50, 请求宽, 当前宽)，而当前宽的初值就是聊天列宽 315：
    // 图片没就绪时 targetWidth 只能退到档位上限，那一下就把宽度焊死在 316，之后再报 132 会被顶回来
    // （2026-10-25 实机：want=132x122 got=315x122）。所以宽度只等 load/error 之后再报第一次。
    // 聊天面板例外：它的宽度就是一整条，跟图片无关。
    const width = targetWidth();
    const size = (width == null ? 'auto' : width) + 'x' + height;
    const steady = width == null
      ? Math.abs(height - lastH) <= 1
      : (Math.abs(width - lastW) <= 1 && Math.abs(height - lastH) <= 1);
    if (!force && (size === lastSize || steady)) return;
    lastSize = size;
    if (width != null) lastW = width;
    lastH = height;
    // 尺寸现场：记下我们报了多大、图片自然尺寸（宽x高）、宿主真正给的可视宽高。
    // v0.1.23 - 补上 vw：宽度是否被宿主采纳，看这一栏就知道（之前只记 vh，宽度全靠猜）。
    const natural = Number(image?.naturalWidth) || 0;
    const naturalH = Number(image?.naturalHeight) || 0;
    const viewport = Number(window?.innerHeight) || 0;
    const viewportW = Number(window?.innerWidth) || 0;
    // v0.5.5 - 实机诊断（「关了自适应后小图被裁」）：把图片真实渲染高、内容实际高、当前开关一并记下。
    // ih（图片盒子高）> vh 就是内容溢出被裁，能直接分清楚是算错了还是宿主压矮了。
    const imgBoxH = Math.round(Number(image?.getBoundingClientRect?.().height) || 0);
    const contentH = Math.round(Number(message?.scrollHeight) || 0);
    report('SIZE ' + size + ' id=' + (recordId || '-') + ' nat=' + natural + 'x' + naturalH + ' vw=' + viewportW + ' vh=' + viewport
      + ' ih=' + imgBoxH + ' ch=' + contentH + ' fit=' + (config.smallImageFit === false ? 0 : 1)
      + ' mode=' + (config.sizeMode || 'auto'));
    try {
      const out = hana.ui.resize(width == null ? { height } : { width, height });
      if (out && typeof out.catch === 'function') {
        out.catch((error) => report('RESIZE-FAIL ' + size + ' ' + (error?.message || error)));
      }
    } catch (error) {
      report('RESIZE-THROW ' + size + ' ' + (error?.message || error));
    }
    verifyApplied(width, height);
  }

  // v0.7.9 - 宿主把卡挂在它自己的大框里（实测 726x480），收回去需要它自己重排一次。
  // 只报一次容易被它拦在重排前，用户就看到大框顶了好几秒。这里在挂载后补几刀，
  // 每刀都是同一个值，不会造成尺寸来回；实例换代或退场就不报了。
  let burstTimers = [];
  function scheduleSizeBurst() {
    for (const timer of burstTimers) clearTimeout(timer);
    const mine = generation;
    burstTimers = [60, 180, 400, 800].map(ms => setTimeout(() => {
      if (mine !== generation || stoodDown) return;
      resize(true);
    }, ms));
  }

  // v0.1.23 - 上报后自检：宿主偶尔不按请求开框（卡片重放路径上见过）。
  // 等一拍看实际尺寸对不对，不对就再报一次，最多两次，不会无限循环。
  let verifyTimer = null;
  let verifyTries = 0;
  function verifyApplied(width, height) {
    clearTimeout(verifyTimer);
    if (verifyTries >= 2) return;
    // v0.5.4 - 没报宽度的那一次不验宽度（宿主保留原宽是正常的，不算「没生效」）。
    const wantW = width == null ? 0 : width;
    verifyTimer = setTimeout(() => {
      const gotW = Number(window.innerWidth) || 0;
      const gotH = Number(window.innerHeight) || 0;
      if (!gotW && !gotH) return;  // 没有真实视口信息（非浏览器环境）就不检
      if ((wantW ? Math.abs(gotW - wantW) <= 4 : true) && Math.abs(gotH - height) <= 4) return;
      verifyTries++;
      report('VERIFY-MISS want=' + (width == null ? 'auto' : width) + 'x' + height + ' got=' + gotW + 'x' + gotH);
      resize(true);
    }, 400);
  }

  // 标题是视图临时状态：同一业务恢复时也补交，不能只重报尺寸。
  // 每次提交独立票据，阻止旧业务/旧请求的迟到回包或定时重试覆盖新标题。
  const CHROME_RETRY_LIMIT = 3;
  const CHROME_RETRY_DELAY_MS = 1500;
  let chromeRevision = 0;
  let chromeTicket = 0;
  let chromeRetries = 0;
  let chromeRetryTimer = 0;
  let currentHeader = null;
  // 最近一次真正交给宿主的标题：记录到手与图到位会各推一次，内容一样就不重发。
  let submittedHeader = null;
  let chromePageHidden = false;
  let chromeLifecycleActive = headerLifecycleIsActive(hana.lifecycle?.getSnapshot?.());

  function headerLifecycleIsActive(snapshot) {
    return snapshot?.visible !== false && snapshot?.active !== false;
  }

  function pauseHeader() {
    chromeTicket++;
    clearTimeout(chromeRetryTimer);
    chromeRetryTimer = 0;
    chromeRetries = 0;
  }

  function invalidateHeader() {
    pauseHeader();
    currentHeader = null;
  }

  function headerIsCurrent(ticket) {
    return headerBlockReason(ticket) === 'ok';
  }

  // 被挡时到底栽在哪一项——不拆开就只能看到「标题没上去」，猜不出原因。
  function headerBlockReason(ticket) {
    if (ticket !== chromeTicket) return 'ticket-stale';
    if (!currentHeader) return 'no-header';
    if (currentHeader.id !== recordId) return 'record-changed';
    if (currentHeader.session !== boundSessionId) return 'session-changed';
    if (stoodDown) return 'stood-down';
    if (document.hidden) return 'page-hidden';
    if (!window.innerWidth) return 'no-width';
    if (chromePageHidden) return 'chrome-hidden';
    if (!chromeLifecycleActive) return 'lifecycle-inactive';
    return 'ok';
  }

  // 同一张卡同一个原因只记一次，不算刷屏。
  const reportedHeaderSkips = new Set();
  function reportHeaderSkipOnce() {
    const reason = headerBlockReason(chromeTicket);
    const key = recordId + ':' + reason;
    if (reportedHeaderSkips.has(key)) return;
    reportedHeaderSkips.add(key);
    report('CHROME-SKIP ' + recordId + ' reason=' + reason + chromeInstanceTag());
  }

  function setCardHeader(title) {
    if (!title) return;
    // 记录到手先用已知信息推一次，图到位后再推一次校正晚到的配置名。
    // 两次内容一样就没必要重发：宿主外框会照原样再设一遍，白闪一下。
    if (submittedHeader && submittedHeader.title === title && submittedHeader.id === recordId
      && submittedHeader.session === boundSessionId && submittedHeader.ticket === chromeTicket) {
      currentHeader = { title, id: recordId, session: boundSessionId };
      return;
    }
    invalidateHeader();
    currentHeader = { title, id: recordId, session: boundSessionId };
    submitHeader(chromeTicket);
  }

  function restoreCardHeader() {
    if (currentHeader && currentHeader.id === recordId && currentHeader.session === boundSessionId) {
      // 恢复是重新交给宿主一份标题（视图可能重建过），不是重复上报，不能走过去重。
      pauseHeader();
      setCardHeader(currentHeader.title);
    }
  }

  function chromeInstanceTag() {
    // 只作日志关联的双32位指纹，不是授权身份，也不输出原始凭据。
    const key = surfaceKey(hana.surface.getContext());
    let a = 2166136261, b = 5381;
    for (let i = 0; i < key.length; i++) {
      a = Math.imul(a ^ key.charCodeAt(i), 16777619);
      b = Math.imul(b, 33) ^ key.charCodeAt(i);
    }
    return ' view=' + key.length + '-' + (a >>> 0).toString(16) + '-' + (b >>> 0).toString(16);
  }

  function submitHeader(ticket) {
    if (!headerIsCurrent(ticket)) {
      reportHeaderSkipOnce();
      return;
    }
    if (!hana?.chrome || typeof hana.chrome.set !== 'function') {
      report('CHROME-FAIL ' + recordId + chromeInstanceTag() + ' code=API_UNAVAILABLE');
      return;
    }
    chromeRevision += 1;
    const revision = chromeRevision;
    // 发起即记下：同标题重入时能跳过，不必等宿主回包（图快时回包常常晚于图）。
    submittedHeader = { revision, title: currentHeader.title, id: recordId, session: boundSessionId, ticket };
    report('CHROME-SEND ' + recordId + chromeInstanceTag() + ' revision=' + revision);
    try {
      // v0.8.7 - 标题回到卡头。投递时已经把真实标题写进 card.title，
      // 重建后宿主回落的也是那句话；这里再显式 show，并补一次同样的文字。
      Promise.resolve(hana.chrome.set({ revision, title: currentHeader.title, titleMode: 'show' }))
        .then((receipt) => {
          if (!headerIsCurrent(ticket)) return;
          if (receipt?.ok !== true) {
            retryCardHeader(ticket, revision, { code: receipt?.code || 'APP_CHROME_UNCONFIRMED' });
            return;
          }
          chromeRetries = 0;
          report('CHROME-OK ' + recordId + chromeInstanceTag() + ' revision=' + revision);
        }).catch((error) => retryCardHeader(ticket, revision, error));
    } catch (error) {
      retryCardHeader(ticket, revision, error);
    }
  }

  function retryCardHeader(ticket, revision, error) {
    if (!headerIsCurrent(ticket)) return;
    // 不记错误原文或 surface URL，避免把宿主凭据带进日志。
    const raw = String(error?.code || 'UNKNOWN');
    const code = /^[A-Z0-9_]{1,80}$/.test(raw) ? raw : 'UNKNOWN';
    report('CHROME-FAIL ' + recordId + chromeInstanceTag() + ' revision=' + revision + ' code=' + code);
    if (code !== 'APP_CHROME_UNAVAILABLE' && code !== 'APP_CHROME_VIEW_STALE' && !/TIMEOUT|TIMED_OUT/.test(code)) return;
    if (chromeRetries >= CHROME_RETRY_LIMIT) {
      report('CHROME-EXHAUSTED ' + recordId + chromeInstanceTag() + ' revision=' + revision + ' code=' + code);
      return;
    }
    chromeRetries++;
    clearTimeout(chromeRetryTimer);
    chromeRetryTimer = setTimeout(() => submitHeader(ticket), CHROME_RETRY_DELAY_MS);
  }

  function clearImage() {
    image.hidden = true;
    image.removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
  }

  function showToast(text, isError = false) {
    if (!toast) return;
    toast.textContent = text || '';
    toast.style.color = isError ? '#b0546e' : '#2d3a35';
    toast.classList.toggle('show', !!text);
    clearTimeout(toastTimer);
    if (text) toastTimer = setTimeout(() => toast.classList.remove('show'), 2000);
  }

  function friendlyError(raw) {
    const text = String(raw || '');
    if (text.includes('没有对应的表情包') || text.includes('表情包不存在')) return '这张图不在图库里了，反馈记不下';
    if (text.includes('这条图片记录已不可用')) return '这条记录找不到了，刷新一下对话再看';
    if (text.includes('appSurfaceSession')) return '这个窗口刚打开，稍后再点一次';
    return '没记上：' + (text || '出错了');
  }

  // 本地先算一遍「点完该是什么态」，和服务端 nextCardFeedbackState 同一套规则。
  // 用途只有一个：点了先亮，别等回包。宿主转发慢的时候（更新后常见），
  // 用户要的是「我点了，它有反应」，不是「服务器说好了才算」。
  function optimisticFeedbackState(prevFeedback, prevKind, tapped) {
    if (tapped === 'misfit') return { feedback: prevFeedback === 'misfit' ? null : 'misfit', kind: null };
    if (tapped === 'negative') return { feedback: prevFeedback === 'negative' ? null : 'negative', kind: null };
    const kind = prevKind === 'context' || prevKind === 'both' ? prevKind : 'image';
    let next;
    if (prevFeedback !== 'positive') next = tapped;
    else if (kind === tapped) next = null;
    else if (kind === 'both') next = tapped === 'image' ? 'context' : 'image';
    else next = 'both';
    return { feedback: next === null ? null : 'positive', kind: next };
  }

  // 反馈状态只落到右键菜单上：卡片上已经没有别的反馈控件了。
  function reflectFeedback() {
    syncContextMenu();
    syncChatEntry();
  }

  // v0.1.29 - 「和小花聊聊」原本只在点过「不喜欢」之后出现；
  // v0.8.3 - 入口搬进右键菜单、卡片上那一行也删了，这里只剩刷新菜单文案。
  function syncChatEntry() {
    syncContextMenu();
  }

  // 三键状态由后端算（同维度再点=取消、跨维度=叠加、both 再点剩另一个），
  // 前端只负责把最后一次点击送出去，pending 期间连点不留静默丢单。
  async function sendFeedback(tapped) {
    if (!recordId) return;
    if (pending) { queuedTap = tapped; return; }
    pending = true;
    const previous = { feedback, feedbackKind };
    // 先按本地状态机点亮按钮，等回包再对账。回包说成功就用它的最终状态，
    // 回包说失败就退回原样并把原因说清楚——亮一下不等于记账成功。
    const optimistic = optimisticFeedbackState(previous.feedback, previous.feedbackKind, tapped);
    feedback = optimistic.feedback;
    feedbackKind = optimistic.kind;
    reflectFeedback();
    try {
      const response = await hana.api.fetch('/api/message-card/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: recordId, feedbackKind: tapped }),
      });
      const result = await response.json().catch(() => null);
      if (!result?.ok) throw new Error(result?.error || '反馈没记上');
      feedback = result.feedback || null;
      feedbackKind = result.feedbackKind || null;
      reflectFeedback();
      showToast(result.message || '已记下');
    } catch (error) {
      feedback = previous.feedback;
      feedbackKind = previous.feedbackKind;
      reflectFeedback();
      showToast(friendlyError(error?.message), true);
    }
    pending = false;
    if (queuedTap) { const next = queuedTap; queuedTap = null; sendFeedback(next); }
  }

  // ═══════ 内联聊天（v0.1.29） ═══════
  // 点过「不喜欢」后的「和小花聊聊」：聊明白才出建议，用户点「确认修改」才落盘；
  // 回包没接住时先回查图库，不让「其实改成功了」被报成失败。

  const canBuild = () => typeof document.createElement === 'function';

  function clearChildren(element) {
    if (!element) return;
    while (element.firstChild) element.removeChild(element.firstChild);
  }

  function setChatBusy(busy) {
    chatBusy = busy;
    if (chatSendBtn) {
      chatSendBtn.disabled = busy;
      chatSendBtn.textContent = busy ? '想想…' : '发送';
    }
  }

  function appendChatMsg(kind, text) {
    if (!chatMsgs || !canBuild()) return null;
    const empty = typeof chatMsgs.querySelector === 'function' ? chatMsgs.querySelector('.chat-empty') : null;
    if (empty && typeof empty.remove === 'function') empty.remove();
    const bubble = document.createElement('div');
    bubble.className = 'chat-msg chat-msg-' + kind;
    bubble.textContent = text;
    if (typeof chatMsgs.appendChild === 'function') chatMsgs.appendChild(bubble);
    chatMsgs.scrollTop = chatMsgs.scrollHeight;
    resize(false);
    return bubble;
  }

  // 失败/进度文案就写在建议卡里（不另开弹层），按钮原地保留，用户能接着聊或重试。
  function setChatNote(text) {
    const note = chatSuggestion?.note;
    if (!note) return;
    note.textContent = text || '';
    note.hidden = !text;
  }

  function chatPatch() {
    const patch = {};
    for (const row of chatSuggestion?.rows || []) {
      if (chatDropped.has(row.field)) continue;
      patch[row.field] = chatSuggestion.fields[row.field];
    }
    return patch;
  }

  function describePatch(patch) {
    return Object.entries(patch)
      .map(([field, value]) => (CHAT_FIELD_LABELS[field] || field) + '改成「' + formatTagValue(field, value) + '」')
      .join('；');
  }

  // 建议卡就长在消息流末尾（跟着滚），不另开一屏：
  // 每行「现在 → 改完以后」+ 单行「这条不要」，卡底一个总的应用按钮。
  function renderSuggestion(suggestion, oldTags, dropped = []) {
    const rows = buildSuggestionRows(suggestion, oldTags);
    const fields = {};
    for (const row of rows) fields[row.field] = suggestion[row.field];
    chatSuggestion = { rows, fields, el: null, note: null };
    // 恢复记录时把「哪几条不要了」一并带回来
    chatDropped = new Set(Array.isArray(dropped) ? dropped : []);
    chatApplied = false;
    if (!chatMsgs || !canBuild()) return;

    // 上一轮的建议已经过时（对话又往下走了），先请它退场，别堆一长串对照
    const previous = typeof chatMsgs.querySelector === 'function' ? chatMsgs.querySelector('.chat-sug') : null;
    if (previous && typeof previous.remove === 'function') previous.remove();

    const card = document.createElement('div');
    card.className = 'chat-sug';
    const head = document.createElement('div');
    head.className = 'chat-sug-head';
    head.textContent = rows.length ? '小花想这么改（不想动的点「这条不要」）' : '小花暂时没看出要改哪儿，接着说说是哪里不对？';
    card.appendChild(head);

    for (const row of rows) {
      const line = document.createElement('div');
      line.className = 'sug-row';
      const label = document.createElement('span');
      label.className = 'sug-label';
      label.textContent = row.label + '：';
      const body = document.createElement('span');
      body.className = 'sug-body';
      const oldSpan = document.createElement('span');
      oldSpan.className = 'sug-old';
      oldSpan.textContent = row.before || '（无）';
      const newSpan = document.createElement('span');
      newSpan.className = 'sug-new';
      newSpan.textContent = '→ ' + row.after;
      body.appendChild(oldSpan);
      body.appendChild(newSpan);
      const drop = document.createElement('button');
      drop.className = 'sug-drop';
      drop.type = 'button';
      drop.textContent = '这条不要';
      if (chatDropped.has(row.field)) {
        line.classList.add('dropped');
        drop.textContent = '要改';
      }
      drop.addEventListener('click', () => {
        if (chatApplied) return;
        if (chatDropped.has(row.field)) {
          chatDropped.delete(row.field);
          line.classList.remove('dropped');
          drop.textContent = '这条不要';
        } else {
          chatDropped.add(row.field);
          line.classList.add('dropped');
          drop.textContent = '要改';
        }
      });
      line.appendChild(label);
      line.appendChild(body);
      line.appendChild(drop);
      card.appendChild(line);
    }

    const acts = document.createElement('div');
    acts.className = 'sug-acts';
    const note = document.createElement('span');
    note.className = 'sug-note';
    note.hidden = true;
    const yes = document.createElement('button');
    yes.className = 'sug-btn sug-btn-yes';
    yes.type = 'button';
    yes.textContent = '确认修改';
    yes.addEventListener('click', () => confirmChatSuggestion());
    const no = document.createElement('button');
    no.className = 'sug-btn';
    no.type = 'button';
    no.textContent = '再看看';
    no.addEventListener('click', () => {
      if (chatApplied) return;
      chatSuggestion = null;
      chatDropped = new Set();
      if (typeof card.remove === 'function') card.remove();
      resize(false);
    });
    acts.appendChild(note);
    if (rows.length) acts.appendChild(yes);
    acts.appendChild(no);
    card.appendChild(acts);

    chatSuggestion.el = card;
    chatSuggestion.note = note;
    chatSuggestion.yes = yes;
    chatMsgs.appendChild(card);
    chatMsgs.scrollTop = chatMsgs.scrollHeight;
    resize(false);
  }

  // 改完的回执：写清楚改了什么，按钮收掉，聊天流里也留一条，
  // 用户一眼能看到自己的反馈真的落了地（闭环不能断在这里）。
  function markChatApplied(patch) {
    chatApplied = true;
    chatDropped = new Set();
    // v0.1.30 - 标签写完，这张卡的聊天账就销了（服务端也把记录清掉），
    // 收起面板后回到干净的三键状态。
    chatHasLog = false;
    chatSettled = true;
    syncChatEntry();
    const card = chatSuggestion?.el;
    if (card && canBuild()) {
      const acts = typeof card.querySelector === 'function' ? card.querySelector('.sug-acts') : null;
      if (acts) {
        clearChildren(acts);
        const done = document.createElement('span');
        done.className = 'sug-done';
        done.textContent = '✓ 已改好';
        acts.appendChild(done);
      }
      const head = typeof card.querySelector === 'function' ? card.querySelector('.chat-sug-head') : null;
      if (head) head.textContent = '这次就改这么多';
    }
    if (chatMsgs && canBuild()) {
      const done = document.createElement('div');
      done.className = 'chat-msg chat-msg-bot';
      done.textContent = '改好咯：' + describePatch(patch) + '。下次配图会照这个来，要是还不对，回来再聊。';
      chatMsgs.appendChild(done);
      chatMsgs.scrollTop = chatMsgs.scrollHeight;
    }
    showToast('已改好');
    setChatBusy(false);
    resize(false);
  }

  async function verifyChatApplied(patch) {
    try {
      const response = await hana.api.fetch('/api/list?id=' + encodeURIComponent(chatStickerId));
      const result = await response.json().catch(() => null);
      const sticker = Array.isArray(result?.data) ? result.data[0] : null;
      return !!sticker && patchLanded(sticker, patch);
    } catch {
      return false;
    }
  }

  async function confirmChatSuggestion() {
    if (!chatSuggestion || chatBusy || chatApplied) return;
    const patch = chatPatch();
    if (!Object.keys(patch).length) {
      setChatNote('这几条你都不要了，那就再接着说说是哪里不对');
      return;
    }
    setChatBusy(true);
    setChatNote('正在改…');
    try {
      const response = await hana.api.fetch('/api/sticker/chat/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: chatSessionId, sticker_id: chatStickerId, card_id: recordId, new_tags: patch }),
      });
      const result = await response.json().catch(() => null);
      if (result?.ok) { markChatApplied(patch); return; }
      // 回包说没成功，也可能是它自己写完了没答上来：先回查落盘，不急着让用户重试
      if (await verifyChatApplied(patch)) { markChatApplied(patch); return; }
      setChatNote('没改上：' + chatErrorText(result?.error || '结果没确认'));
    } catch {
      if (await verifyChatApplied(patch)) { markChatApplied(patch); return; }
      setChatNote('保存那一步没接上，建议先留着，可以再点一次');
    }
    setChatBusy(false);
  }

  async function sendChat() {
    const text = String(chatInput?.value || '').trim();
    if (!text || chatBusy || !chatStickerId) return;
    appendChatMsg('user', text);
    if (chatInput) chatInput.value = '';
    resetChatInputHeight();
    setChatBusy(true);
    const thinking = appendChatMsg('busy', '小花正在想…');
    try {
      const response = await hana.api.fetch('/api/sticker/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sticker_id: chatStickerId, card_id: recordId, message: text, session_id: chatSessionId }),
      });
      const result = await response.json().catch(() => null);
      // 失败回合也可能带回会话号，留着才能让下一句接着上文聊
      if (result?.session_id) chatSessionId = result.session_id;
      if (thinking && typeof thinking.remove === 'function') thinking.remove();
      if (result?.ok) {
        appendChatMsg('bot', result.reply || '（这轮没说话）');
        chatHasLog = true;
        if (result.suggestion) renderSuggestion(result.suggestion, result.old_tags || {});
        syncChatEntry();
      } else {
        appendChatMsg('err', chatErrorText(result?.error));
      }
    } catch {
      if (thinking && typeof thinking.remove === 'function') thinking.remove();
      appendChatMsg('err', '没接上模型，再试一次？');
    }
    setChatBusy(false);
  }

  function openChat() {
    if (!chatStickerId) { showToast('这张图不在图库里，标签改不了', true); return; }
    chatOpen = true;
    if (chatPanel) chatPanel.hidden = false;
    if (image) image.hidden = true;
    if (caption) caption.hidden = true;
    syncChatEntry();
    // 缩略图跟图片用的是同一个 blob，收图不能把 URL 释放了
    if (chatThumb && image) {
      const source = typeof image.getAttribute === 'function' ? image.getAttribute('src') : image.src;
      if (source) { chatThumb.src = source; chatThumb.hidden = false; }
    }
    if (chatMsgs && canBuild() && !chatMsgs.firstChild) {
      const empty = document.createElement('div');
      empty.className = 'chat-empty';
      empty.textContent = CHAT_EMPTY_HINT;
      chatMsgs.appendChild(empty);
    }
    resize(true);
    if (chatInput && typeof chatInput.focus === 'function') setTimeout(() => chatInput.focus(), 80);
  }

  // 收起：图片和三键回来。v0.1.30 - 不再清服务端会话，聊天记录也留着，
  // 再打开能接着看、接着聊；只有「确认改完」那一下才算销案。
  function closeChat() {
    if (!chatOpen) return;
    chatOpen = false;
    chatBusy = false;
    if (chatPanel) chatPanel.hidden = true;
    if (image && imageUrl) image.hidden = false;
    if (caption) caption.hidden = false;
    syncChatEntry();
    chatSuggestion = null;
    chatDropped = new Set();
    chatApplied = false;
    setChatBusy(false);
    // 已经销案的会话：收起时把残留的话清掉，下次点开是崭新的一轮
    if (chatSettled && !chatHasLog) {
      clearChildren(chatMsgs);
      chatSettled = false;
    }
    // 内联高度是残留物，收起时清掉：留着的话下次打开顶着上一次的多行高，
    // 打字时又要一格一格掉回一行（草稿内容不动，人回来接着写）。
    resetChatInputHeight();
    resize(true);
  }

  // 从卡片记录里把上次的聊天拿回来（重放、重装之后靠它接上）
  function restoreChatLog(data) {
    chatHasLog = false;
    chatSettled = false;
    if (!data || !Array.isArray(data.messages) || !data.messages.length) { syncChatEntry(); return; }
    if (!chatMsgs || !canBuild()) return;
    clearChildren(chatMsgs);
    for (const item of data.messages) {
      appendChatMsg(item.role === 'user' ? 'user' : 'bot', item.text);
    }
    if (data.suggestion) renderSuggestion(data.suggestion, data.oldTags || {}, data.dropped || []);
    chatHasLog = true;
    syncChatEntry();
  }

  // 卡片被宿主重放/切走时把聊天收干净
  function resetChatState() {
    chatOpen = false;
    chatBusy = false;
    chatSessionId = null;
    chatSuggestion = null;
    chatDropped = new Set();
    chatApplied = false;
    chatHasLog = false;
    chatSettled = false;
    if (chatPanel) chatPanel.hidden = true;
    clearChildren(chatMsgs);
    if (chatInput) chatInput.value = '';
    resetChatInputHeight();
    setChatBusy(false);
  }

  // 卡片认领自己的记录：先看宿主给的实例身份，再看窗口地址里带的记录编号。
  // 关掉对话再打开、或者应用重新装载之后，宿主重建的流内卡可能只剩会话身份，
  // 这时靠 instanceKey / URL 里的编号把记录认回来；都认不出才报错。
  function candidateIds(context) {
    const found = [];
    const take = (value) => {
      const text = typeof value === 'string' ? value.trim() : '';
      if (/^a_[0-9a-f]{20}$/.test(text) && !found.includes(text)) found.push(text);
    };
    // 工具卡的宿主编号与业务记录不同；显式 recordId 优先，旧 custom 卡照旧回退。
    try { take(new URLSearchParams(location.search).get('recordId')); } catch { /* 没有地址可读 */ }
    take(context?.cardInstanceId);
    take(context?.instanceKey);
    try { new URLSearchParams(location.search).forEach(take); } catch { /* 没有地址可读 */ }
    try { if (location.hash.length > 1) new URLSearchParams(location.hash.slice(1)).forEach(take); } catch { /* 同上 */ }
    return found;
  }

  // 现场记录：卡片认领记录时把宿主给的身份和窗口地址记一笔（排障用，正常路径也记）。
  // 地址参数只记名称和短值，appSurfaceSession 那种长凭证只留个名，免得把日志刷满。
  function describeContext(context, found, tag) {
    let params = '';
    let hash = '';
    try {
      const usp = new URLSearchParams(location.search);
      params = [...usp.keys()]
        .map((key) => key + (key === 'appSurfaceSession' ? '=…' : '=' + String(usp.get(key)).slice(0, 60)))
        .join('&');
    } catch { /* 没有地址可读 */ }
    try { hash = String(location.hash || '').slice(0, 60); } catch { /* 同上 */ }
    return [tag, context?.cardInstanceId ?? null, context?.instanceKey ?? null,
      context?.embeddedSessionId ?? null, context?.originSessionId ?? null,
      context?.slot ?? null, location.pathname, params, hash, found.join(',')].join(' | ');
  }

  function report(note, keepalive = false) {
    try {
      const init = keepalive ? { keepalive: true } : undefined;
      hana.api.fetch('/api/message-card-context?note=' + encodeURIComponent(note), init).catch(() => {});
    } catch { /* 上报失败不影响卡片 */ }
  }

  // surface URL 是 /_surface/<独立身份>/paper-plane-message.html，文件名不是身份。
  // 兼容末段直接是身份的地址；无 _surface 时只认宿主显式 instanceKey，不猜页面文件名。
  function surfaceKey(context) {
    try {
      const parts = String(location?.pathname || '').split('/').filter(Boolean);
      const at = parts.indexOf('_surface');
      const token = at >= 0 ? parts[at + 1] : '';
      if (token) return token;
    } catch { /* 读不到地址就退 instanceKey */ }
    return String(context?.instanceKey || '');
  }

  // 同一条查询同时续期并检查：持有者继续画，让位者保留记录并等持有者退出后接管。
  // 隐藏/零宽的实例不续期；任何旧回包都不能收起后来绑定的新卡片。
  async function checkClaim() {
    if (claimBusy || document.hidden || !window.innerWidth || !recordId || !boundSessionId || !claimContext) return;
    // v0.8.4 - 宿主说这个视图不可见/不活跃时不再续租：
    // 看不见的旧实例一直续租，可见的新实例就只能永远让位（卡头在、图空白）。
    // 不主动释放，让 6 秒租约自然过期，误判的情况能自己长回来。
    if (!chromeLifecycleActive) return;
    // v0.8.5 - 宿主会把已经画好的卡收成 0 高（重挂、虚拟化回收、同一条消息挂两个实例之后的收尾）。
    // 页面还活着的话，每轮顺手把真实高度再报一次；不复这一手，图就被埋在一个看不见的 0 高框里。
    // 10 秒内只补一次，不跟宿主拉扯。
    if (window.innerHeight < 24) {
      const now = Date.now();
      if (now - lastHeightRecover > 10000) {
        lastHeightRecover = now;
        report('HEIGHT-RECOVER ' + (recordId || '-') + ' ih=' + Number(window.innerHeight || 0)
          + (stoodDown ? ' stood-down' : ''));
        // 已经让位的实例报尺寸会被 resize 里的 stoodDown 拦住，只能重新走一次认领。
        if (stoodDown) resumeClaim(); else resize(true);
      }
    }
    if (!stoodDown && image.hidden && !chatOpen) return;
    const liveContext = hana.surface.getContext();
    const liveSession = liveContext?.embeddedSessionId || liveContext?.originSessionId || '';
    if (liveSession && liveSession !== boundSessionId) return;
    const id = recordId, ticket = generation, context = claimContext;
    claimBusy = true;
    try {
      // 2026-12-17 - 认领请求也走超时（之前只有 load 里的三处加了）：请求挂住 claimBusy 会一直卡着，
      // 后面的准外检查全被它挡住。
      const response = await fetchWithTimeout('/api/paper-plane-message?id=' + encodeURIComponent(id)
        + '&instance=' + encodeURIComponent(surfaceKey(context)) + '&view=' + CLAIM_DIAGNOSTIC_VERSION);
      const payload = response.ok ? await response.json().catch(() => null) : null;
      if (ticket !== generation || recordId !== id || document.hidden || !window.innerWidth) return;
      if (!payload?.ok || payload.data?.id !== id || payload.data?.sessionId !== boundSessionId) return;
      claimToken = payload.data.claimToken || null;
      if (payload.data.duplicate) {
        if (!stoodDown) collapseSelf('同一张图别处已经在画');
      } else if (stoodDown) {
        report('TAKE-OVER ' + id);
        binding = '';
        load(context);
      }
    } catch { /* 短暂读失败交给下一次检查，不破坏当前显示 */ }
    finally { claimBusy = false; }
  }

  function startClaimChecks() {
    if (claimTimer == null && typeof setInterval === 'function') claimTimer = setInterval(checkClaim, 2000);
    startHeightGuard();
  }

  // 2026-12-17 - 2026-12-17 08:40 现场：宿主给后台会话的流内卡只给 32px 高，图一闪就没了；
  // 那一次认领心跳随后也停了（日志里再没有 CLAIM），把自愈一块拖死。
  // 高度守护单独跑：只看「图在、框比内容矮」，不依赖认领是否活跃。
  function checkHeightGuard() {
    if (document.hidden || !window.innerWidth) return;
    if (stoodDown || !recordId || !boundSessionId) return;
    if (!image || image.hidden) return;
    const neededHeight = measureHeight();
    const viewportHeight = Number(window.innerHeight) || 0;
    if (!(viewportHeight > 0 && neededHeight > 0 && neededHeight - viewportHeight > 4)) return;
    const now = Date.now();
    if (now - lastHeightRecover <= 10000) return;
    lastHeightRecover = now;
    report('HEIGHT-RECOVER ' + recordId + ' ih=' + viewportHeight + ' need=' + neededHeight);
    resize(true);
  }

  function startHeightGuard() {
    if (heightGuardTimer == null && typeof setInterval === 'function') heightGuardTimer = setInterval(checkHeightGuard, 2000);
  }

  function releaseClaim() {
    if (!recordId || !claimContext || !claimToken) return;
    try {
      hana.api.fetch('/api/paper-plane-message/release', { method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: recordId, instance: surfaceKey(claimContext), claimToken }),
      }).catch(() => {});
    } catch { /* 退出未送达仍有六秒租约兜底 */ }
  }

  function resumeClaim() {
    startClaimChecks();
    // 2026-12-17 - 聊图面板开着时图本来就是收起的（openChat 把 image 隐了）：
    // 宿主改框（316→352）、切页签都会走到 resumeClaim，一进来 load 就把面板 reset 掉，
    // 表现出来就是“点了聊聊先冒出页面，又被图盖住”。面板自己跑得好好的，不用重取图。
    if (chatOpen) { resize(true); return; }
    if (document.hidden || !window.innerWidth) { scheduleResumeRetry(); return; }
    resumeRetries = 0;
    clearTimeout(resumeRetryTimer);
    // 恢复可见前先认领，不能直接走 binding 相同的尺寸短路。
    // 宿主身份迟到时复用已经核对过归属的旧上下文；明确换了会话则绝不回退。
    const context = hana.surface.getContext();
    const session = context?.embeddedSessionId || context?.originSessionId || '';
    const restore = !candidateIds(context).length && (!session || session === boundSessionId)
      ? (claimContext || context) : context;
    generation++;
    binding = '';
    clearImage();
    reviveTries = 0;
    load(restore);
  }

  // v0.8.5 - 切回来那一刻，iframe 常常还是 0 宽或隐藏状态（现场日志里 vw=0、vh=30 都见过）。
  // 从前这里直接 return：宿主不会为「已经可见」再推一次事件，于是图被清掉后就再没人来取，
  // 卡头挂着、里面一片白。现在改成自己等一等等到视口有尺寸。
  let resumeRetryTimer = null;
  let resumeRetries = 0;
  function scheduleResumeRetry() {
    clearTimeout(resumeRetryTimer);
    if (resumeRetries >= 8) return;
    const wait = resumeRetries < 4 ? 200 : 800;
    resumeRetries++;
    resumeRetryTimer = setTimeout(() => {
      if (document.hidden || !window.innerWidth) { scheduleResumeRetry(); return; }
      resumeClaim();
    }, wait);
  }

  // 让位：内容全部收掉，不在聊天流里留一个空壳。
  // v0.8.6 - 但高度不能再报 0：宿主看到 0 高会把这整张卡的 iframe 回收掉，
  // 卡头留着、页面没了，之后身份再来也没人取图（2026-12-07 现场：切窗回来只剩一条标题）。
  // 给一个最小占位高，页面就能一直活着。
  const COLLAPSED_HEIGHT = 36;
  const standDownReported = new Set();
  function collapseSelf(note, quiet = false) {
    stoodDown = true;
    invalidateHeader();
    clearImage();
    if (caption) { caption.textContent = ''; caption.hidden = true; }
    resetChatState();
    if (status) { status.textContent = ''; status.dataset.retry = ''; }
    if (cardHead) cardHead.textContent = '';
    if (!quiet) report('STAND-DOWN ' + recordId + ' | ' + note);
    // v0.8.5 - 静默收回也得留一条，同一实例同一种理由只记一次：
    // 否则「卡头在、里面空」在日志里一点痕迹都没有，只能靠猜。
    else if (!standDownReported.has(note)) { standDownReported.add(note); report('STAND-DOWN-QUIET ' + recordId + ' | ' + note); }
    try { hana.ui.resize({ width: targetWidth(), height: COLLAPSED_HEIGHT }); } catch { /* 收不起来也不拖累别的 */ }
  }

  // v0.8.4 - 等不到编号/记录、又不再继续轮询时，别再把自己收成 0 高：
  // 宿主的卡头照旧画着，而里面一片白，用户既看不到图也无处可点。
  // 留一条可点的重试条，点一下就重新走认领。高度写死，不靠量 DOM：
  // 这条条自己就是给宿主占位的信号，量出来多少都不该影响它。
  const RETRY_STRIP_HEIGHT = COLLAPSED_HEIGHT;
  function showRetryPlaceholder(text) {
    stoodDown = false;
    invalidateHeader();
    clearImage();
    if (caption) { caption.textContent = ''; caption.hidden = true; }
    resetChatState();
    if (status) {
      status.textContent = text || '这张图没加载出来，点一下重试';
      status.dataset.retry = '1';
    }
    if (cardHead) cardHead.textContent = '';
    report('RETRY-STRIP ' + (recordId || '-'));
    try { hana.ui.resize({ width: targetWidth(), height: RETRY_STRIP_HEIGHT }); } catch { /* 上报失败也不拖累别的 */ }
  }

  // 等宿主递身份的耐心分两段（2026-10-11 现场数据改的）：
  // 排障日志里 5 天 414 个卡片实例，399 个都在最初几秒里拿到了编号，15 个一直没拿到；
  // 早先只有 8 次 × 1.5 秒 = 12 秒的耐心，机器卡一下、切窗口回来慢一点，就彻底放弃，
  // 那张图在这段对话里再也认不出来，得切走再切回才看得到。
  // 前段照旧（宿主正常就在这几秒里给），撑过前段转慢速：5 秒一次再撑一分钟左右。
  const REVIVE_FAST_TRIES = 8;
  const REVIVE_SLOW_TRIES = 12;
  const REVIVE_FAST_MS = 1500;
  const REVIVE_SLOW_MS = 5000;
  const REVIVE_MAX_TRIES = REVIVE_FAST_TRIES + REVIVE_SLOW_TRIES;
  function scheduleRevive() {
    clearTimeout(reviveTimer);
    if (reviveTries >= REVIVE_MAX_TRIES) return;
    const slow = reviveTries >= REVIVE_FAST_TRIES;
    reviveTries++;
    reviveTimer = setTimeout(() => {
      const current = hana.surface.getContext();
      // 慢速段不再逐次记现场：那段等待是这个 App 的常态，记下来只会把排障日志淹掉。
      if (!slow) report(describeContext(current, candidateIds(current), 'REVIVE'));
      load(current);
    }, slow ? REVIVE_SLOW_MS : REVIVE_FAST_MS);
  }

  async function load(context) {
    await configReady;
    const candidates = candidateIds(context);
    // 2026-12-17 - 这张图已经删了：占位态不能被重新认领冲掉（重拉只会得到已不可用）。
    if (deleted && (!candidates.length || candidates.includes(recordId))) {
      restoreCardHeader(); resize(true); return;
    }
    // 2026-12-17 - 聊图面板开着、说的还是同一条记录：宿主重推上下文时别重跑认领，
    // 一重跑 resetChatState 就把刚开的面板收了。换了别的记录才继续往下走。
    if (chatOpen && (!candidates.length || candidates.includes(recordId))) {
      restoreCardHeader(); resize(true); return;
    }
    const incomingSession = context?.embeddedSessionId || context?.originSessionId || '';
    // v0.8.4 - 切窗回来时 resumeClaim 会先 clearImage 再 load（旧持有者不能凭缓存直接重画）。
    // 那之后「图还在」就不能再当成已加载的证明：短路返回会让这张卡永远空着，
    // 卡头还在、里面一片白。所以凡是保留旧图的短路，都先问一句图真在不在。
    const pictureVisible = Boolean(imageUrl) && Boolean(image) && image.hidden === false;
    // 同一业务编号不能让短路绕过明确跨会话的归属变化；保留原归属供切回恢复。
    if (incomingSession && boundSessionId && incomingSession !== boundSessionId && candidates[0] === recordId) {
      generation++; binding = '';
      collapseSelf('等待原对话恢复图卡归属', true);
      return;
    }
    // 工具路由先有业务编号，宿主的已验证归属可能晚到；不能凭 URL 先认领或取图。
    // 例外：同一条已经核对过归属的记录、图又被清掉了（切窗回来），就用自己的绑定继续取，
    // 别在这儿干等宿主补一个它可能根本不补的会话身份。
    if (candidates.length && !incomingSession) {
      const sameRecord = Boolean(recordId) && Boolean(boundSessionId) && candidates.includes(recordId);
      if (sameRecord && pictureVisible) { restoreCardHeader(); resize(true); return; }
      // v0.8.6 - 宿主这一拍不给会话身份时不再干等：记录自己就带着归属（id 由会话+请求算出），
      // 先把图画出来。宿主随后如果给出一个不同的会话身份，下面那句 result.data.sessionId !== sessionId
      // 会把这张卡收回去，跨会话误挂依然拦得住。
      if (reviveTries === 0) report('NO-OWNER-DRAW ' + candidates[0] + ' context=' + (context ? 'present' : 'null')
        + ' slot=' + String(hana.lifecycle?.getSnapshot?.()?.slot || '') );
    }
    if (!candidates.length) {
      // 等编号是常态（前 12 秒宿主一直在补身份），现场只记前段那几次。
      if (reviveTries <= REVIVE_FAST_TRIES) report(describeContext(context, candidates, 'MISS'));
      // v0.1.20 - 宿主会在卡片已经显示图片之后又推一个空上下文（编号、会话、槽位全空），
      // 从前那样会把已经载入的图直接抹掉，表现就是「图一闪而过变成一句提示」。
      if (recordId && (!incomingSession || incomingSession === boundSessionId)) {
        // v0.8.4 - 图被清掉了（切窗回来）就拿已核对过的绑定重新取一次，别停在一张空壳上。
        if (!pictureVisible && boundSessionId) candidates.push(recordId);
        else { restoreCardHeader(); resize(true); return; }
      }
      if (!candidates.length) {
        generation++; binding = ''; recordId = ''; boundSessionId = '';
        chatStickerId = '';
        resetChatState();
        clearImage();
        if (caption) caption.textContent = '';
        // 宿主给得出上下文却没给编号，和它什么都还没给，是两回事。
        if (context) {
          clearTimeout(reviveTimer);
          status.textContent = '这张图暂时认不出来，切到别的对话再切回来就好';
        } else if (reviveTries >= REVIVE_MAX_TRIES) {
          // v0.1.32 - 实测“重新装载 App”对这张卡反而更糟（重载会让卡片丢身份，要等宿主重新挂），
          // 真正管用的动作是让卡片重新挂一次：切走对话再切回来。
          // v0.8.4 - 等到没辙时不再收成 0 高（那样卡头还在、里面全白，也点不了），
          // 留一条可点的重试条，至少能自己救回来。
          showRetryPlaceholder('这张图没加载出来，点一下重试');
          return;
        } else if (reviveTries >= REVIVE_FAST_TRIES) {
          // v0.1.42 - 撑过头一段还没等到身份：别在聊天流里留一行「正在读取…」的空壳
          // （一段对话十几张图就成一排看着像坏消息的小字）。把自己收成 0 高安静等，
          // 编号一到就自己长出来 —— 宁可晚点看见，也别一直占着位置。
          collapseSelf('还没等到编号，先收起来', true);
          scheduleRevive();
          return;
        } else {
          status.textContent = '正在读取这张图片…';
          scheduleRevive();
        }
        resize(true);
        return;
      }
    }
    const id = candidates[0];
    // 同一张卡重新出现在视图里（切走再切回来）：尺寸重新上报一次，别的都不动。
    // 前提还是图在：binding 相同但图被清过，就得重新取一次。
    if (binding === id && pictureVisible) { restoreCardHeader(); resize(true); return; }
    // v0.7.9 - 宿主会重推一次上下文（换编号、补归属），这时卡上如果已经有图，
    // 先把图抹掉再重拉，用户就会看到「图一闪就没了 → 正在读取 → 宿主大框 → 图又回来」。
    // 旧图先留着，新图到位再替；标题同理，别先清空。
    const keepOldImage = Boolean(imageUrl) && Boolean(image) && !image.hidden;
    if (!keepOldImage) {
      invalidateHeader();
      if (caption) caption.textContent = '';
      clearImage();
    }
    binding = id;
    recordId = id;
    chatStickerId = '';
    resetChatState();
    resetDeletedState();
    const current = ++generation;
    imagePending = true;
    showToast('');
    if (!keepOldImage) status.textContent = '正在读取这张图片…';
    try {
      // 候选编号可能有多个：哪个查得到用哪个
      let result = null;
      const instance = encodeURIComponent(surfaceKey(context));
      for (const candidate of candidates) {
        const response = await fetchWithTimeout('/api/paper-plane-message?id=' + encodeURIComponent(candidate) + '&instance=' + instance + '&view=' + CLAIM_DIAGNOSTIC_VERSION);
        const payload = response.ok ? await response.json().catch(() => null) : null;
        if (payload?.ok && payload.data?.id === candidate) { result = payload; break; }
      }
      if (current !== generation) return;
      if (!result) throw new Error('这条图片记录已不可用');
      recordId = result.data.id;
      const query = '?id=' + encodeURIComponent(recordId);
      // v0.8.4 - 宿主身份迟到时用自己核对过的绑定兜底：这张卡之前已经按它取到过图。
      // v0.8.6 - 两者都没有时用记录自己的会话编号：宿主这一拍不给身份，不代表这张卡没有归属。
      const sessionId = incomingSession || boundSessionId || String(result.data.sessionId || '');
      if (!sessionId) throw new Error('这张图片卡没有所属对话，请从原对话打开');
      if (result.data.sessionId !== sessionId) throw new Error('图片记录不属于这段对话');
      boundSessionId = sessionId;
      claimContext = context;
      claimToken = result.data.claimToken || null;
      if (result.data.duplicate) { collapseSelf('同一张图别处已经在画'); return; }
      stoodDown = false;
      // 2026-12-17 - 图库那边已经删掉了：卡片重载后也直接回占位态，不再拉图、不再给右键菜单。
      if (result.data.stickerGone) {
        boundSessionId = sessionId;
        recordId = result.data.id;
        chatStickerId = '';
        chromeLifecycleActive = headerLifecycleIsActive(hana.lifecycle?.getSnapshot?.());
        setCardHeader(cardTitleFor({ sender: result.data.sender, agentName: result.data.agentName, emotion: result.data.emotion, userName: config.userName }));
        applyDeletedState();
        report(describeContext(context, candidates, 'GONE:' + recordId));
        return;
      }
      // 标题要不要上报，取决于宿主说这张卡现在可不可见。这个值在页面刚开时拍一次快照，
      // 此后只有宿主发变化事件才更新；宿主不发，它就永远停在旧值、标题也永远发不出去。
      // 能拿到记录本身就说明这张卡正在工作，此时拿最新快照重算一次。
      chromeLifecycleActive = headerLifecycleIsActive(hana.lifecycle?.getSnapshot?.());
      if (caption) caption.hidden = false;
      // 标题先上：它只依赖这条记录（谁配的、什么情绪），跟图片字节没半点关系。
      // 老顺序是等图下载完才设标题，图一慢，宿主外框就一直挂着「对话内表情包」，
      // 而那个默认标题本身就是投递时写死的 card.title。
      // 下面图到位后还会再设一次，那一坎负责用晚到的配置名（userName）校正。
      setCardHeader(cardTitleFor({ sender: result.data.sender, agentName: result.data.agentName, emotion: result.data.emotion, userName: config.userName }));
      const picture = await fetchWithTimeout('/api/paper-plane-message/image' + query);
      if (!picture.ok) throw new Error('这张图片已不可用');
      const blob = await picture.blob();
      if (current !== generation) return;
      // v0.7.9 - 新图到位再替旧图，旧的 objectURL 在这时释放；中间不断流。
      const previousUrl = imageUrl;
      imageUrl = URL.createObjectURL(blob);
      image.src = imageUrl;
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      image.hidden = false;
      // v0.1.33 - 两张流内卡合成一张后，配文按记录里的归属决定：伙伴配的图不配文（和拆卡时那张 partner 页一致）。
      if (showCaption && caption && result.data.sender !== 'partner') caption.textContent = result.data.text || '';
      feedback = result.data.feedback || null;
      feedbackKind = result.data.feedbackKind || null;
      chatStickerId = String(result.data.stickerId || '');
      pinned = false;
      void refreshPinState();
      // 图库里还认得这张图，右键菜单才给反馈入口。
      // 关掉「小图自适应」时图片放大填满档位宽；开着就按原尺寸（不放大防糊）。
      applyImageUpscale();
      reflectFeedback();
      // 标题用的归属、伙伴名和情绪都在这一支里才齐。
      setCardHeader(cardTitleFor({ sender: result.data.sender, agentName: result.data.agentName, emotion: result.data.emotion, userName: config.userName }));
      clearTimeout(reviveTimer);
      reviveTries = 0;
      loadRetryTries = 0;
      status.textContent = '';
      status.dataset.retry = '';
      // v0.1.30 - 这张卡可能还留着上次没聊完的账，拉回来接上（没有记录不是错误）
      try {
        const logResponse = await fetchWithTimeout('/api/message-card/chat?id=' + encodeURIComponent(recordId));
        const logPayload = logResponse.ok ? await logResponse.json().catch(() => null) : null;
        if (current !== generation) return;
        restoreChatLog(logPayload?.data || null);
      } catch {
        restoreChatLog(null);
      }
      report(describeContext(context, candidates, 'HIT:' + recordId));
      resize(true);
      scheduleSizeBurst();
    } catch (error) {
      if (current !== generation) return;
      binding = ''; recordId = ''; boundSessionId = '';
      feedback = null;
      feedbackKind = null;
      chatStickerId = '';
      pinned = false;
      resetChatState();
      clearImage();
      syncChatEntry();
      // 2026-12-17 - 取记录/取图超时：换一拍重来两次，别停在「正在读取」上等人切窗。
      // 不是超时的失败照旧把原因说出来，不拿重试盖住真错误。
      if (error?.timeout && loadRetryTries < LOAD_RETRY_DELAYS.length) {
        const delay = LOAD_RETRY_DELAYS[loadRetryTries++];
        const ticket = generation;
        status.textContent = '这张图刚才没取到，马上重试…';
        clearTimeout(loadRetryTimer);
        loadRetryTimer = setTimeout(() => {
          loadRetryTimer = null;
          if (ticket !== generation) return;
          load(context);
        }, delay);
      } else {
        status.textContent = error?.message || '图片读取失败';
      }
      resize(true);
    }
  }

  // v0.8.3 - 反馈入口从常驻三键改成右键：卡片平时只剩图，右键才出菜单。
  // 菜单在 iframe 视口内定位，靠近右边/下边就向左上翻，免得被框边裁掉。
  function markCtxItem(element, visible, checked, label) {
    if (!element) return;
    element.hidden = !visible;
    element.dataset.checked = checked ? '1' : '0';
    // 图标是 SVG，别拿 textContent 把它冲掉：文字都包在 span 里
    const text = typeof element.querySelector === 'function' ? element.querySelector('span') : null;
    if (text) text.textContent = label;
    else element.textContent = label;
  }

  // 卡片上右键菜单的「收藏」：收藏进表情包快捷面板（我的收藏）。
  async function refreshPinState() {
    const id = chatStickerId;
    if (!id) { pinned = false; syncContextMenu(); return; }
    try {
      const response = await hana.api.fetch('/api/ball/config');
      const result = await response.json().catch(() => null);
      if (chatStickerId !== id) return;
      if (result?.ok && Array.isArray(result.data?.pinnedIds)) {
        pinned = result.data.pinnedIds.includes(id);
        syncContextMenu();
      }
    } catch { /* 读不到就先当未收藏，点的时候再对账 */ }
  }

  async function togglePin() {
    if (!chatStickerId || pinPending) return;
    const id = chatStickerId;
    const previous = pinned;
    pinPending = true;
    pinned = !previous;
    syncContextMenu();
    try {
      const response = await hana.api.fetch('/api/ball/pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stickerId: id, pinned }),
      });
      const result = await response.json().catch(() => null);
      if (!result?.ok) throw new Error(result?.error || '没收藏成');
      if (chatStickerId === id && Array.isArray(result.pinnedIds)) pinned = result.pinnedIds.includes(id);
      showToast(pinned ? '已收藏进面板' : '已从面板移出收藏');
    } catch (error) {
      if (chatStickerId === id) pinned = previous;
      showToast('没收藏成：' + (error?.message || '出错了'), true);
    } finally {
      pinPending = false;
      syncContextMenu();
    }
  }

  function syncContextMenu() {
    const like = feedback === 'positive' && (feedbackKind === 'image' || feedbackKind === 'both');
    const fit = feedback === 'positive' && (feedbackKind === 'context' || feedbackKind === 'both');
    const negative = feedback === 'negative';
    const misfit = feedback === 'misfit';
    // v0.8.3 - 设置页那个「显示反馈按钮」开关已经拆了：反馈全在右键菜单里，没得选。
    // v0.8.3 - 四项全部常显：右键菜单是用户主动唤出来的，一次给全比“先点一步才多出两项”好找。
    // 选中的那行图标变实心，比只换文案更容易一眼认出来。
    markCtxItem(ctxPos, true, like, like ? '已喜欢' : '喜欢');
    markCtxItem(ctxFit, true, fit, fit ? '已应景' : '应景');
    markCtxItem(ctxNeg, true, negative, negative ? '已反馈' : '不喜欢');
    markCtxItem(ctxMisfit, true, misfit, misfit ? '已记下' : '不应景');
    if (ctxPin) {
      markCtxItem(ctxPin, Boolean(chatStickerId), pinned, pinned ? '已收藏' : '收藏');
      ctxPin.disabled = pinPending;
    }
    if (ctxChat) {
      ctxChat.hidden = !chatStickerId;
      ctxChat.disabled = chatOpen;
      // v0.8.3 - 横排块只有 44 宽，文字得短：「和小花聊聊」在标题里说清楚就行
      const label = chatOpen ? '在聊了' : (chatHasLog ? '接着聊' : '聊聊');
      const span = typeof ctxChat.querySelector === 'function' ? ctxChat.querySelector('span') : null;
      if (span) span.textContent = label;
      else ctxChat.textContent = label;
    }
  }

  function openContextMenu(event) {
    if (!ctxMenu || !ctxPos) return;
    if (deleted) return;
    const canFeedback = Boolean(chatStickerId);
    const canChat = Boolean(chatStickerId) && !chatOpen;
    if (!canFeedback && !canChat) return;
    void refreshPinState();
    event.preventDefault();
    event.stopPropagation();
    syncContextMenu();
    // 2026-12-17 - 小图卡片的 iframe 只有图那么大，浮层菜单（约 301×60）摆出来会被宿主框裁掉：
    // 先把浮层量一下，视口放不下就退成卡片内一块（flex 自动换行居中），并补报高度让宿主框撑高。
    ctxMenu.classList.remove('ctx-inline');
    ctxMenu.hidden = false;
    ctxMenu.style.visibility = 'hidden';
    ctxMenu.style.left = '0px';
    ctxMenu.style.top = '0px';
    const box = ctxMenu.getBoundingClientRect();
    const pad = 6;
    const vw = Number(window.innerWidth) || 0;
    const vh = Number(window.innerHeight) || 0;
    const menuW = Number(box?.width) > 0 ? Number(box.width) : 301;
    const menuH = Number(box?.height) > 0 ? Number(box.height) : 60;
    if (vw > 0 && (menuW + pad * 2 > vw || menuH + pad * 2 > vh)) {
      ctxMenu.classList.add('ctx-inline');
      ctxMenu.style.left = '';
      ctxMenu.style.top = '';
      ctxMenu.style.visibility = '';
      ctxOpen = true;
      resize(true);
      return;
    }
    let x = Number(event.clientX) || 0;
    let y = Number(event.clientY) || 0;
    if (x + box.width + pad > vw) x = Math.max(pad, x - box.width);
    if (y + box.height + pad > vh) y = Math.max(pad, y - box.height);
    ctxMenu.style.left = Math.round(x) + 'px';
    ctxMenu.style.top = Math.round(y) + 'px';
    ctxMenu.style.visibility = '';
    ctxOpen = true;
  }

  function closeContextMenu() {
    if (!ctxMenu || !ctxOpen) return;
    const wasInline = ctxMenu.classList.contains('ctx-inline');
    ctxMenu.hidden = true;
    ctxOpen = false;
    // 菜单展开时把卡片撑高了，收起时得把高度报回去。
    if (wasInline) resize(true);
  }

  // ═══════ 删除这张图（2026-12-17） ═══════
  // 右键菜单只负责叫出确认条；真正发删除得点确认。删完卡片换成占位，不留破图。
  function resetDeletedState() {
    deleted = false;
    deleteBusy = false;
    if (delConfirm) delConfirm.hidden = true;
    if (deletedNote) deletedNote.hidden = true;
    setDeleteBusyUi(false);
  }

  function setDeleteBusyUi(busy) {
    if (delYes) {
      delYes.disabled = busy;
      const label = typeof delYes.querySelector === 'function' ? delYes.querySelector('span') : null;
      if (label) label.textContent = busy ? '正在删除…' : '删掉这张图';
      else delYes.textContent = busy ? '正在删除…' : '删掉这张图';
    }
    if (delNo) delNo.disabled = busy;
  }

  function openDeleteConfirm() {
    if (!chatStickerId || deleted || deleteBusy) return;
    if (!delConfirm) return;
    setDeleteBusyUi(false);
    delConfirm.hidden = false;
    resize(true);
    if (delNo && typeof delNo.focus === 'function') delNo.focus();
  }

  function closeDeleteConfirm() {
    if (!delConfirm || delConfirm.hidden) return;
    delConfirm.hidden = true;
    resize(true);
  }

  function applyDeletedState() {
    deleted = true;
    deleteBusy = false;
    if (delConfirm) delConfirm.hidden = true;
    // 原图都没了，對著它聊图也没意义，聊图面板直接收起来
    if (chatOpen) closeChat();
    chatStickerId = '';
    feedback = null;
    feedbackKind = null;
    pinned = false;
    pinPending = false;
    resetChatState();
    clearImage();
    if (caption) caption.textContent = '';
    if (deletedNote) deletedNote.hidden = false;
    if (status) { status.textContent = ''; status.dataset.retry = ''; }
    setDeleteBusyUi(false);
    syncContextMenu();
    resize(true);
  }

  async function confirmDelete() {
    if (!chatStickerId || deleted || deleteBusy) return;
    const id = chatStickerId;
    deleteBusy = true;
    setDeleteBusyUi(true);
    try {
      const response = await hana.api.fetch('/api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', id }),
      });
      const result = await response.json().catch(() => null);
      if (!result?.ok) throw new Error(result?.error || '删除没成功');
      applyDeletedState();
      showToast('已从图库删除');
    } catch (error) {
      deleteBusy = false;
      setDeleteBusyUi(false);
      showToast('没删掉：' + (error?.message || '出错了'), true);
    }
  }

  image?.addEventListener('contextmenu', openContextMenu);
  // v0.8.4 - 重试条上的唯一操作：点一下重新走认领与取图。
  status?.addEventListener('click', () => {
    if (status.dataset.retry !== '1') return;
    status.dataset.retry = '';
    status.textContent = '正在读取这张图片…';
    reviveTries = 0;
    resumeClaim();
  });
  ctxPos?.addEventListener('click', () => { closeContextMenu(); sendFeedback('image'); });
  ctxFit?.addEventListener('click', () => { closeContextMenu(); sendFeedback('context'); });
  ctxNeg?.addEventListener('click', () => { closeContextMenu(); sendFeedback('negative'); });
  ctxMisfit?.addEventListener('click', () => { closeContextMenu(); sendFeedback('misfit'); });
  ctxPin?.addEventListener('click', () => { closeContextMenu(); void togglePin(); });
  ctxChat?.addEventListener('click', () => { closeContextMenu(); openChat(); });
  ctxDel?.addEventListener('click', () => { closeContextMenu(); openDeleteConfirm(); });
  delYes?.addEventListener('click', () => confirmDelete());
  delNo?.addEventListener('click', () => closeDeleteConfirm());
  document.addEventListener('pointerdown', (event) => {
    if (!ctxOpen || !ctxMenu || typeof ctxMenu.contains !== 'function') return;
    if (ctxMenu.contains(event.target)) return;
    closeContextMenu();
  }, true);
  window.addEventListener('blur', closeContextMenu);
  window.addEventListener('keydown', (event) => { if (event?.key === 'Escape') { closeContextMenu(); closeDeleteConfirm(); } });
  document.addEventListener('wheel', closeContextMenu, { passive: true });
  window.addEventListener('resize', () => {
    // 2026-12-17 - 菜单退成卡片内块时，撑高卡片本身就会来一次 resize；不能把自己撑出来的这拍当成外面变了把菜单关了。
    if (ctxMenu && ctxMenu.classList.contains('ctx-inline')) return;
    closeContextMenu();
  });
  // v0.8.5 - 宿主把 iframe 从 0 宽拉回聊天列时只会改尺寸，不会补推上下文：
  // 这里自己接一手，看到「该有图却没图」就重认一次。1500ms 节流，免得改窗口时连续重取。
  let lastViewportRecover = 0;
  window.addEventListener('resize', () => {
    if (document.hidden || !window.innerWidth) return;
    const hasPicture = Boolean(imageUrl) && Boolean(image) && image.hidden === false;
    if (hasPicture || imagePending || chatOpen) return;
    const now = Date.now();
    if (now - lastViewportRecover < 1500) return;
    lastViewportRecover = now;
    report('VIEWPORT-RECOVER ' + (recordId || '-'));
    resumeClaim();
  });

  // v0.8.3 - 内联聊天的入口：收、发、回车发；「开」在右键菜单里。
  chatCollapse?.addEventListener('click', () => closeChat());
  chatSendBtn?.addEventListener('click', () => sendChat());
  chatInput?.addEventListener('keydown', (event) => {
    if (event?.key === 'Enter' && !event.shiftKey) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      sendChat();
    }
  });
  // 输入长一点就长高一点，最多 72px（CSS 里也是这个上限），再多就面板内滚
  // v0.1.50 - 量之前必须先把内联高度清掉。scrollHeight 有个下限等于 clientHeight，
  // 顶着上一次的 height 去量，量出来的永远比当前高度小一点：每打一个字就把高度
  // 设成「当前高度 - 2px」，一路从 72 格一格掉到一行高为止（实机：越打字输入框越矮）。
  chatInput?.addEventListener('input', () => {
    if (!chatInput.style) return;
    chatInput.style.height = 'auto';
    const measured = Number(chatInput.scrollHeight) || 0;
    chatInput.style.height = measured ? Math.min(72, measured) + 'px' : '';
  });
  // 内联高度是残留物：清 value 不清它，下次打开输入框会顶着上一次的多行高，
  // 然后又要一格一格掉回来（就是上面那个现象的起因）。
  function resetChatInputHeight() {
    if (chatInput?.style) chatInput.style.height = '';
  }

  // 图片量到真实尺寸后再报一次：只报一次容易停在加载前的旧高度。
  // v0.7.9 - 图片解完再亮出来，并对它设一次尺寸：先设尺寸再显示，避免那一倏「极小」中间态。
  image.addEventListener('load', () => {
    imagePending = false;
    applyImageUpscale();
    image.hidden = false;
    resize(true);
    requestAnimationFrame(() => resize(true));
    scheduleSizeBurst();
  });
  image.addEventListener('error', () => { imagePending = false; clearImage(); status.textContent = '图片暂时无法显示'; resize(true); });
  if (typeof ResizeObserver === 'function' && message) {
    new ResizeObserver(() => resize(false)).observe(message);
  }
  // v0.1.32 - 重新可见时如果还没认领记录（重载 App / 换对话回来常见的状态），
  // 直接重置重试次数并立刻重跑一次：宿主这时通常刚好把身份补上了。
  document.addEventListener('visibilitychange', () => {
    // 2026-12-17 - 唤醒记录：sess_0mxqzkvoj 那张卡 iframe 停摆后一行日志都没了，分不清是页面被藏、被冻结还是被销毁。
    report('VIS ' + (recordId || '-') + ' hidden=' + (document.hidden ? 1 : 0) + ' ih=' + Number(window.innerHeight || 0));
    if (document.hidden) { generation++; invalidateHeader(); releaseClaim(); clearImage(); return; }
    resumeClaim();
  });
  window.addEventListener('pageshow', (event) => {
    chromePageHidden = false;
    report('PAGESHOW ' + (recordId || '-') + ' ih=' + Number(window.innerHeight || 0) + ' persisted=' + (event?.persisted ? 1 : 0));
    resumeClaim();
  });
  // 宿主切窗隐藏 iframe 时 document.hidden 可以不变；只在不可用→可用边沿补一次标题。
  // 这是宿主可见性通知，不是 Chrome generation/binding 已就绪的证明。
  hana.lifecycle?.subscribe?.((snapshot) => {
    const active = headerLifecycleIsActive(snapshot);
    if (active === chromeLifecycleActive) return;
    chromeLifecycleActive = active;
    if (!active) {
      pauseHeader();
      if (currentHeader) report('CHROME-PAUSE ' + recordId + chromeInstanceTag());
    } else {
      // v0.8.4 - 切窗口回来时，若图已被清掉（旧持有者不能凭缓存重画），先把图重新认一遍再补标题；
      // 图还在就只补标题，不重复取一遍。
      const hasPicture = Boolean(imageUrl) && Boolean(image) && image.hidden === false;
      if (!hasPicture && !chatOpen) resumeClaim();
      restoreCardHeader();
      // 2026-12-17 - 宿主把卡放回前台时补报一次尺寸：后台会话里的流内卡会被宿主钳成矮框
      // （实测 32px），光靠宿主重算不一定马上放回来。
      resize(true);
    }
  });
  hana.surface.onContextChanged(load);
  hana.ready();
  // v0.8.5 - 页面每次起来留一条：切窗回来到底是重开了页面，还是页面根本没动过，
  // 以前分不出来，日志里两种都长得像“没有记录”。
  report(describeContext(hana.surface.getContext(), candidateIds(hana.surface.getContext()), 'BOOT'));
  startClaimChecks();
  load(hana.surface.getContext());
  window.addEventListener('pagehide', (event) => {
    // keepalive：页面就要走了，普通 fetch 可能来不及送出去；这条是判断“被销毁还是被藏起来”的关键一票。
    report('PAGEHIDE ' + (recordId || '-') + ' ih=' + Number(window.innerHeight || 0) + ' persisted=' + (event?.persisted ? 1 : 0), true);
    chromePageHidden = true;
    generation++;
    invalidateHeader();
    if (claimTimer != null) { clearInterval(claimTimer); claimTimer = null; }
    if (heightGuardTimer != null) { clearInterval(heightGuardTimer); heightGuardTimer = null; }
    releaseClaim();
    clearImage();
  });
}
