// 表情包 App 版 — 入口
//
// 负责四件事：
//   1. 把宿主给的数据目录交给 lib 层（BQB_DATA_DIR）；App 读不到宿主机文件，
//      模型目录改由宿主接口灌进 shared.js 的缓存
//   2. 注册情绪观察器（agent/pre-step）：模型调用前判断要不要配图、注入提示
//   3. 注册八个业务工具，由模型主动调用
//   4. 注册路由层与页面启动数据
//
// 通道选型（踩过一次坑，留在这里）：
//   插件版用「Node 起本地 HTTP 桥 + Python 当客户端」，在 App 里走不通 ——
//   App 子进程拿不到 --allow-net，net 的 bind 会被 Permission Model 直接拒绝。
//   纸飞机改成 stdin/stdout，一行一条 JSON。
//

import { defineApp } from "./sdk/app-contract/server-client.js";
import { appendFileSync, mkdirSync, statSync, renameSync, readFileSync } from "node:fs";
import { join } from "node:path";

// 自动补图开关：DATA_DIR/autofill.txt 存在且内容不是 0/off/false 就开。
// 用文件不用设置项，跟影子对照一个路子：写完下一轮就生效，删掉就关，不用重载。
function autoFillOn(dataDir) {
  try {
    const raw = readFileSync(join(dataDir, "autofill.txt"), "utf8").trim().toLowerCase();
    return raw !== "0" && raw !== "off" && raw !== "false";
  } catch { return false; }
}

// ⚠ 不要在这里静态 import lib/ 下的任何模块（走通会连到 lib/shared.js）。
// shared.js 在模块加载时就把 DATA_DIR 定死了，而顶部 import 在 apply 之前执行——
// 那时 BQB_DATA_DIR 还没设，它只能自己拼 homedir 路径，拼出来是 junction 链接路径，
// 在 App 沙箱下读文件一律被拒（实测：宿主给的数据目录是真实路径，而自己拼出来的是联接路径，两边对不上，读到 0 条）。
// 需要的模块都在 apply 里、设置完 BQB_DATA_DIR 之后动态 import。

export const name = "biaoqingbao-app";

export default defineApp(async (sdk) => {
  const probePath = join(sdk.dataDir, "probe.log");

  // 这个文件只是诊断用，没必要长到几十 MB（实测跑到过 69MB，连写日志都变慢）。
  // 启动时超过 8MB 就轮转一份，旧的直接被新的一份替掉，不堆历史。
  try {
    if (statSync(probePath).size > 8 * 1024 * 1024) {
      renameSync(probePath, join(sdk.dataDir, "probe.log.1"));
    }
  } catch { /* 文件不存在或改名失败都直接继续 */ }

  const record = (line) => {
    try {
      mkdirSync(sdk.dataDir, { recursive: true });
      appendFileSync(probePath, `${new Date().toISOString()} ${line}\n`, "utf-8");
    } catch (e) {
      // 记录失败不能影响主流程
    }
  };

  // ── 已删除的内插实验（2026-10-06 写，2026-10-09 结案）──
  //   当时的问题是：图走 session:send-custom 是一条独立消息，只能排在正文之后，
  //   观感上像「说完话再单独甩一张」。于是想图能插回这条 assistant 消息本身。
  //   实机结论（2026-10-09 20:52）：两种模式都不行，这条路封死。
  //     marker = 插一行 [attached_image: 路径]，宿主界面不认，原样显示成文字；
  //     image  = 插真图字节块，图确实进了这条消息、也真的落进了 jsonl
  //              （29946 字节、无投影占位），但界面上一个像素都没有。
  //   也就是说宿主根本不渲染助手消息里的图片块。2026-10-06 关掉它时写的理由是
  //   「怕会话变沉」——理由写错了：它本来就不可能成，跟体积无关。
  //   当时的注释写着「实验有结论后连同 rememberPendingInline / tryInlinePending
  //   一起剃掉」，现在就是那个时刻。已删除：experiment() / rememberPendingInline /
  //   insertBeforeSummary / tryInlinePending / pendingInline / MIME_BY_EXT。
  //   别再重做这个实验，除非宿主那边先支持了「渲染 assistant 消息里的图片块」。
  record("apply-enter");

  // ── 数据目录交接 ──
  // 必须用宿主交给应用的那个，不能自己按 homedir() 拼：本机 <HOME>\.hanako 是
  // 目录联接（Junction），自己拼出来的是链接路径，
  // 在 App 的 fs 权限检查下会被拒。
  // lib/shared.js 在模块加载时就会按这个变量定下路径，所以要在 import 之前设好。
  process.env.BQB_DATA_DIR = sdk.dataDir;

  // 数据目录定下来之后才能碰 lib 层（原因见文件顶部那段注释）
  const { registerMessageCardRoutes } = await import("./lib/ball-message-card.js");
  const { extractSelectedSticker, createStickerToolCard, deliverStickerToSession } = await import("./lib/sticker-delivery.js");
  // v0.1.38 - 图不在这轮的半路上投，先排队，等这条回复定稿、会话静下来再投
  // （边回话边投会让宿主必然再叫一轮，理由见 lib/sticker-after-turn.js 顶部）
  const { queueStickerDelivery, flushStickerDelivery, hasPendingSticker } = await import("./lib/sticker-after-turn.js");
  // 伪标记兜底：清洗 + 注入登记（谁在什么时候登记，见 lib/pseudo-tag.js 顶部）
  const { stripPseudoTags, peekInjection, markInjectionDelivered } = await import("./lib/pseudo-tag.js");
  const { recordAttention } = await import("./lib/emotion-probe.js");

  // ── 模型目录灌入 ──
  // App 读不到 models.json，改由宿主接口灌入 shared.js 的模型目录缓存。
  try {
    const shared = await import("./lib/shared.js");
    const r = await sdk.models?.list?.();
    const n = shared.setModelCatalog(r);
    record(
      `models注入 ${n} 个；视觉可选=${shared.getAvailableVisionModels().length} 组；` +
      `文本可选=${shared.getAvailableTextModels().length} 组；embedding=${shared.getAvailableEmbeddingModels().length} 组；` +
      `推理判断=${shared.isReasoningModel()}`
    );
  } catch (e) {
    record(`models注入失败 ${e?.code || ""} ${e?.message || e}`);
  }

  // ── ⚠ 临时诊断（2026-10-06）：探 App 手里的发图通道牌面。
  //   只读探测：不调用任何接口，只问「有没有这个口子」，结果写进 probe.log。
  // ── RPC 观测（2026-10-26）────────────────────────────────
  //   宿主给每个 App 的那条通道有 128 个待处理位，占满就回 APP_RPC_BUSY。
  //   光看一句“通道忙”不知道是谁占着，所以这里把 bus.request 包一层只做计量：
  //   在飞多少、峰值多少、最老一条等了多久、哪几种方法占得最多。撞上限时记一笔。
  let rpcWatch = null;
  try {
    const { createRpcWatch } = await import("./lib/rpc-watch.js");
    rpcWatch = createRpcWatch();
    const targets = new Set();
    if (sdk.bus && typeof sdk.bus.request === "function") targets.add(sdk.bus);
    // 兼容：老入口可能另外把总线挂在 sdk.ctx 上，能包就一起包。
    const extraBus = sdk.ctx?.bus;
    if (extraBus && extraBus !== sdk.bus && typeof extraBus.request === "function") targets.add(extraBus);
    for (const target of targets) {
      target.request = rpcWatch.wrap(target.request.bind(target));
    }
    record(`rpc-watch installed targets=${targets.size}`);
    // 一分钟看一次秤：只有真堆起来了（≥16 条在飞）或者又撞了一次上限才写日志，
    // 安静的时候不刷屏。定时器不抱进程。
    let reportedBusy = 0;
    const timer = setInterval(async () => {
      try {
        const snap = rpcWatch.snapshot();
        if (snap.busy !== reportedBusy) {
          reportedBusy = snap.busy;
          const { describeRpcBusy } = await import("./lib/rpc-watch.js");
          record(describeRpcBusy(rpcWatch.lastBusy()));
        } else if (snap.inflight >= 16) {
          record(`rpc-inflight inflight=${snap.inflight} peak=${snap.peak} oldest=${Math.round(snap.oldestMs / 100) / 10}s top=${snap.top}`);
        }
      } catch {}
    }, 60000);
    timer.unref?.();
  } catch (e) {
    record(`rpc-watch-failed ${e?.code || ""} ${e?.message || e}`);
    rpcWatch = null;
  }

  // ── 启动健康检查：图库元数据能不能读（只读，不碰偏好与配置）──
  try {
    const shared = await import("./lib/shared.js");
    const meta = shared.readMeta();
    record(`meta-ok 条目=${Array.isArray(meta) ? meta.length : "?"}`);
  } catch (e) {
    record(`meta-failed ${e?.code || ""} ${e?.message || e}`);
  }

  // ── 跨应用：方言气质从「说方言」拿 ──
  //   本应用不存方言配置和气质权重表，只在选图时问一句「这位伙伴现在带什么味儿」。
  //   通道是宿主 bus（app:shuo-fangyan/dialect-bias），宿主会给每次调用盖章 callerAppId。
  //   没装对方、没授权、对方没启动：静默降级成「没开方言」，不拦发图。
  try {
    const { setServiceBus, setDialectBridgeLogger } = await import("./lib/dialect-bridge.js");
    setDialectBridgeLogger(record);
    const ok = setServiceBus(sdk.bus || null);
    record(`dialect-bridge bus=${ok ? "已接入" : "未接入（没有方言气质，其余照旧）"}`);
  } catch (e) {
    record(`dialect-bridge-failed ${e?.code || ""} ${e?.message || e}`);
  }

  // ── 宿主表情包：只读适配层 ──
  //   宿主闲聊自带一套表情包（sticker-pack 扩展，落在 <HANA_HOME>/stickers/），
  //   这里把它读出来拼成和图库同构的清单，给后续兼容用。
  //   通道：走 sdk.resources（盘外读的正门），不走网络也不读 token——
  //   裸 fs 读主目录会被沙箱拒（ERR_ACCESS_DENIED），这个坑探针里实测过。
  try {
    const { readHostPacks, summarizeHostPacks } = await import("./lib/host-packs.js");
    const hostPacks = await readHostPacks({ resources: sdk.resources, dataDir: sdk.dataDir, log: record });
    record(`host-packs ${summarizeHostPacks(hostPacks)}`);
  } catch (e) {
    record(`host-packs-failed ${e?.code || ""} ${e?.message || e}`);
  }

  // 宿主闲聊表情包 · 写入通道自检
  //   「发到闲聊表情包」这条链路要经 loopback 调宿主自己的接口，动线是
  //   resources 读 server-info.json 取 token → network.fetch 打 127.0.0.1。
  //   两步任何一步被沙箱或宿主挡下，界面就只会停在「读不到分类」，
  //   原因光看界面猜不出来。这里启动时先探一次，把结果写进日志。
  try {
    const { createHostStickerClient } = await import("./lib/host-sticker-writer.js");
    const client = await createHostStickerClient({ sdk, dataDir: sdk.dataDir });
    const packs = await client.listPacks();
    record(`host-write 通道自检 ok packs=${packs.length} 可加图=${packs.filter((p) => p.editable).length}`);
  } catch (e) {
    record(`host-write 通道自检 失败 ${e?.code || ""} ${e?.message || e}`);
  }

  // 伙伴显示名：App 沙箱只能碰自己的数据目录，读不到 <hana 主目录>/agents/...，
  // 自己拼路径取名字会一路失败、最后退化成英文 id（hanako）。宿主名单里带着中文名，
  // 启动时拉一次存进 lib/agent-name.js，卡片标题和纸飞机都走它。
  //
  // v0.1.48：这段从 apply 末尾挪到了沙箱探针前面。原来探针先跑、名单后缓存，
  // 于是它记的 host-agents 永远是 0 —— 一台假警报（真值是 12），白让人以为名单没拉到。
  try {
    const { cacheHostAgentNames } = await import("./lib/agent-name.js");
    const agentList = await sdk.agents?.list?.({ scope: "all" });
    record(`agent-names cached=${cacheHostAgentNames(agentList?.agents)}`);
  } catch (e) {
    record(`agent-names-error ${e?.code || ""} ${e?.message || e}`);
  }

  // ── v0.1.46 沙箱可达性探针 ──
  //   App 的代码跑在开了 Node 权限沙箱的子进程里，能碰的目录只有三块（安装目录、自己的
  //   app-data、宿主语言包）。<hana 主目录>/agents 不在里面，读它必然 ERR_ACCESS_DENIED。
  //   这个坑踩过两次：10-07 漏了名字以外的路，10-10 「伙伴偏好」页直接白屏。
  //   所以每次启动都实测一遍并记进 probe.log：通就照旧走文件，不通就必须走宿主名单/接口，
  //   不用再靠猜。宿主名单条数一并记下来，对不上就能立刻看出名单没拉到。
  //   （必须在名单缓存之后跑，否则读到的永远是 0。）
  try {
    const fsMod = await import("node:fs");
    const pathMod = await import("node:path");
    const shared = await import("./lib/shared.js");
    const { listHostAgents } = await import("./lib/agent-name.js");
    let dirState;
    try {
      dirState = `可读(${fsMod.readdirSync(pathMod.join(shared.HANA_HOME, "agents")).length})`;
    } catch (e) {
      dirState = `拒读(${e?.code || "?"})`;
    }
    record(`sandbox agents-dir=${dirState} host-agents=${listHostAgents().length}`);
  } catch (e) {
    record(`sandbox-probe-failed ${e?.code || ""} ${e?.message || e}`);
  }

  // ── 情绪观察器：agent/pre-step（模型调用前改写 messages）──
  // 接管插件版 observer 的职责：让 App 独立完成「发现该配图 → 提示模型调 express → 模型发图」。
  try {
    const { observeBeforeStep } = await import("./lib/observer.js");
    const { noteInputButtonSession } = await import("./lib/input-button.js");
    const { resolveExpressToolName, getExpressToolNameDiag, pickExpressToolNameFromMessages } = await import("./lib/tool-name.js");
    const { rememberTurn } = await import("./lib/turn-anchor.js");
    sdk.hooks.onDecision("agent/pre-step", async (payload) => {
      try {
        const messages = payload?.messages;
        const count = Array.isArray(messages) ? messages.length : -1;
        // 一轮只发一张的护栏靠这里：模型发起的工具调用拿不到 messageText（宿主恒给 null），
        // 所以每步都把「最后一条用户消息」的锚点登记下来，express 再按 sessionId 取。
        rememberTurn(payload?.session?.sessionId, messages);
        // 工具名优先从宿主写给模型的工具清单里拿（零额外请求），拿不到再问会话名单。
        const toolName = pickExpressToolNameFromMessages(messages)
          || await resolveExpressToolName(sdk, payload?.session?.sessionId);
        // 扫不到名字时留一笔现场：消息里有没有那份清单、角色长得怎么样，别靠猜。
        if (!toolName && Array.isArray(messages)) {
          let appHits = 0, refHits = 0;
          for (const m of messages) {
            const c = m?.content;
            const s = typeof c === "string"
              ? c
              : (Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : x?.text || "")).join("") : "");
            if (s.includes("app__")) appHits++;
            if (s.includes("[hana_reference]")) refHits++;
          }
          record(`probe-msg n=${messages.length} app=${appHits} ref=${refHits} roles=${messages.slice(0, 8).map((m) => m?.role || "?").join("/")}`);
        }
        const decision = await observeBeforeStep({
          ctx: sdk,
          messages,
          session: payload?.session,
        });
        // 输入栏按钮：Code 页的会话不在宿主名单里（session:list 对 App 只开 home / app），
        // 得在这里把当前会话认下来，关开关时才知道要盖哪些 Code 页的会话。
        // 不 await：这事只影响按钮显隐，不该拖住这一轮。
        void noteInputButtonSession(sdk, payload?.session).catch(() => {});
        record(`hook-pre-step session=${payload?.session?.sessionId ?? "?"} messages=${count} tool=${toolName ?? "?"} diag=${getExpressToolNameDiag()} injected=${decision ? "yes" : "no"}`);
        return decision;
      } catch (e) {
        // 配图出问题不许影响聊天：记一笔，什么都不改
        record(`hook-pre-step-error ${e?.message || e}`);
        return undefined;
      }
    });
    record("hook-registered observer");
  } catch (e) {
    record(`hook-register-error ${e?.message || e}`);
  }

  // ── 伪标记兜底：messages/post-assistant（助手消息定稿那一刻）──
  // 现场（2026-10-06）：模型偶尔不走 express 工具，而是在正文里自己写一段像指令的标记，
  // 宿主不认识这种东西，只能当普通文字原样显示，图也没发出去。
  // 这里剪掉独占整行的标记；若本轮观察器确实提醒过发图（说明模型本来就想发），
  // 顺手替它把这张图投出去，走的就是 express 工具成功时那条投递通道。
  try {
    // 子代理会话跟表情包一点关系都不该有：它的输出不剪伪标记、不补图、也不投图。
    // 这三件事本来就轮不到子代理，但以前每轮都要白跑一趟判断。
    const { isSubagentSession } = await import("./lib/session-kind.js");
    // 同一回合只试一次补图：图库没贴切的就会返回 no_match，记录仍是 pending，
    // 不拦住就会在每一步 assistant 消息后面反复试。
    const autoFillTried = new Set();
    sdk.hooks.onDecision("messages/post-assistant", async (payload) => {
      try {
        const message = payload?.message;
        const content = message?.content;
        const sessionPath = payload?.session?.sessionPath || "";
        if (isSubagentSession({ sessionPath, sessionKind: payload?.session?.kind })) return undefined;

        // v0.1.38 - 这一轮选的图排在这儿投：定稿这一刻会话可能还在收尾，
        // 所以交给 flush 自己等空闲（不 await，别拖住这条已经写好的回复）。
        if (sessionPath && hasPendingSticker(sessionPath)) {
          void flushStickerDelivery(sessionPath, "hook").then((r) => {
            record(`sticker-after-turn ${r?.ok ? (r?.skipped ? "skip" : "ok") : "fail"} idle=${r?.idle} probed=${r?.probed} ${r?.error || ""} ${r?.entryId || ""}`);
          });
        }
        // 宿主只接受保持 assistant 角色的替换件，content 不是数组就不碰
        if (message?.role !== "assistant" || !Array.isArray(content)) return undefined;

        // 注意力探针（2026-12-08）：「打架」的可测形态就在这里。
        // 文案把情绪词写成断言时，主模型不认同就得花一段推理去驳回，那段是白花的算力。
        // 新版把词降成默认值，理论上直接忽略就行——到底忽略没有，看它的思考里碰没碰这件事。
        try {
          const attInfo = sessionPath ? peekInjection(sessionPath) : null;
          if (attInfo) {
            const delivered = attInfo.status === "delivered";
            const thinkText = content
              .filter((part) => part?.type === "thinking" && typeof part.thinking === "string")
              .map((part) => part.thinking)
              .join("\n");
            const hit = /表情包|配图|贴图|express/.exec(thinkText);
            const from = hit ? Math.max(0, hit.index - 30) : 0;
            recordAttention({
              sessionKey: sessionPath,
              // 这里不用 agentIdFromSessionPath：它定义在后面，钩子跑到时虽然已经初始化，
              // 但这条独立一行更不容易将来被重构弄断。
              agentId: (String(sessionPath || "").match(/[\\/]agents[\\/]([^\\/]+)[\\/]/) || [])[1] || "",
              injected: true,
              delivered,
              hasThinking: thinkText.length > 0,
              mentioned: Boolean(hit),
              snippet: hit ? thinkText.slice(from, from + 80) : "",
            });
          }
        } catch { /* 探针不影响主流程 */ }

        let removedCount = 0;
        const nextContent = content.map((part) => {
          if (part?.type !== "text" || typeof part.text !== "string") return part;
          const { text, removed } = stripPseudoTags(part.text);
          if (!removed.length) return part;
          removedCount += removed.length;
          record(`pseudo-tag 剪掉 ${removed.length} 行 首行=${removed[0].slice(0, 60)}`);
          return { ...part, text };
        });
        // 2026-10-09 结案：这里原来还会把伙伴刚配的图作为图片块插回这条回复。
        // 实机证明宿主不渲染 assistant 消息里的图片块（详见文件顶部那段结案注释），
        // 所以整段连同 tryInlinePending / rememberPendingInline 一起删掉了。
        // 没有伪标记就不改这条回复；补图开关打开时仍然往下走（2026-12-11）。
        // 原先这里一刀 early return，导致补发只在模型写了伪标记时才会跑，
        // 正经的「注入了但没配图」永远得不到兜底。
        const autoFill = autoFillOn(sdk.dataDir);
        if (!removedCount && !autoFill) return undefined;
        if (removedCount) record(`hook-post-assistant session=${payload?.session?.sessionId || "?"} 剪掉=${removedCount}`);

        // 补发：本轮提醒过、而且还没真的发出去，才替模型补这一张
        const info = peekInjection(sessionPath);
        // 补发这条路不经过工具注册表，准入得自己再过一次；过不去就当这一轮没提醒过。
        let gateDenied = null;
        if (info && info.status === "pending" && info.emotion && stickerAccess) {
          try {
            const d = await stickerAccess({ sessionId: payload?.session?.sessionId || null, sessionPath });
            if (!d.allowed) gateDenied = d;
          } catch { gateDenied = null; }
        }
        if (gateDenied) record(`pseudo-tag 补发被拦 ${gateDenied.reason}`);
        else if (info && info.status === "pending" && (info.emotion || info.lean?.[0])
          && !autoFillTried.has(sessionPath + "|" + (info.turnFp || ""))) {
          autoFillTried.add(sessionPath + "|" + (info.turnFp || ""));
          if (autoFillTried.size > 500) autoFillTried.clear();
          const fillEmotion = info.emotion || info.lean?.[0] || "";
          const agentId = agentIdFromSessionPath(sessionPath);
          const expressMod = await import("./tools/express.js");
          const result = await expressMod.execute(
            {
              emotion: fillEmotion,
              keywords: info.keywords || [],
              scene: info.query?.scene,
              tone: info.query?.tone,
              intensity: info.query?.intensity,
              // 标记一下这条路，探针里好跟模型自己配的图分开算。
              autofill: !removedCount,
            },
            { sessionPath, messageId: null, messageText: null, callToken: null, agentId, dataDir: sdk.dataDir },
          );
          const sticker = extractSelectedSticker(result);
          if (sticker) {
            // v0.1.38 - 补发也走排队那条：定稿这一刻会话可能还在收尾，
            // 交给 flush 自己等空闲，别在这里硬投（硬投会再叫起一轮）。
            const queued = queueStickerDelivery({
              sdk,
              dataDir: sdk.dataDir,
              sessionPath,
              sticker,
              text: sticker.description || "",
              emotion: info.emotion || info.lean?.[0] || "",
            });
            if (queued?.ok) {
              markInjectionDelivered(sessionPath);
              void flushStickerDelivery(sessionPath, "pseudo-tag").then((r) => {
                record(`pseudo-tag 补发 ${r?.ok ? (r?.skipped ? "skip" : "ok") : "fail"} idle=${r?.idle} probed=${r?.probed} ${r?.error || ""} ${r?.entryId || ""}`);
              });
            } else {
              record(`pseudo-tag 补发排队失败 ${queued?.error || ""}`);
            }
          } else {
            record(`pseudo-tag 补发跳过：没选出图 ${JSON.stringify(result).slice(0, 120)}`);
          }
        }

        if (!removedCount) return undefined;
        return { message: { ...message, content: nextContent } };
      } catch (e) {
        // 兜底本身出问题不许影响一条已经写好的回复：记一笔，什么都不改
        record(`hook-post-assistant-error ${e?.message || e}`);
        return undefined;
      }
    });
    record("hook-registered pseudo-tag guard");
  } catch (e) {
    record(`hook-post-assistant-register-error ${e?.message || e}`);
  }

  // ── 八个业务工具 ──
  // 老工具是 v1 形状：三个导出（name/description/parameters）+ `execute(input, ctx)`。
  // App 里 execute 是单参数，上下文在 `input.context`：
  //   { sessionPath, messageId, messageText, callToken }
  // 没有 agentId。所以这里做个适配层把老 ctx 造出来，工具文件一个字不改。
  // 伙伴从 sessionPath 反推（...\agents\<agentId>\sessions\...）。
  const agentIdFromSessionPath = (p) => {
    const m = String(p || "").match(/[\\/]agents[\\/]([^\\/]+)[\\/]/);
    return m ? m[1] : null;
  };

  // 工具返回值里别再带 base64 像素。App 环境里 express 拿不到 stageFile，
  // 会把整张图 base64 塞进 JSON 文本返回（实测单次 2.9MB），宿主只能截断，
  // 上下文和历史都被搞脏。图片由业务记录支撑图卡，所有大小的 data URL 都剥离。
  const stripInlineBase64 = (result) => {
    const text = result?.content?.[0]?.text;
    if (typeof text !== "string") return result;
    try {
      const obj = JSON.parse(text);
      const sticker = obj?.data?.sticker;
      if (!sticker?.url || !String(sticker.url).startsWith("data:")) return result;
      delete sticker.url;
      return { ...result, content: [{ ...result.content[0], text: JSON.stringify(obj) }] };
    } catch {
      return result;
    }
  };
  const legacyToolCtx = (input) => {
    const c = input?.context || {};
    return {
      sessionPath: c.sessionPath ?? null,
      messageId: c.messageId ?? null,
      messageText: c.messageText ?? null,
      callToken: c.callToken ?? null,
      agentId: agentIdFromSessionPath(c.sessionPath),
      dataDir: sdk.dataDir,
      // v0.7.7 - 工具也要能调宿主的模型通道：配图复核要用一次小模型。
      // 只挂 models，不把总线、文件、设置这些能力随手漏给工具。
      // 实测教训：不给这一条，复核在 3ms 内就静默放弃了，日志里只有一行 skip，
      // 看上去像跑过了，其实一次都没调出去。
      models: sdk.models ?? null,
    };
  };

  const TOOL_MODULES = [
    "./tools/express.js",
    "./tools/search-stickers.js",
    "./tools/pick-sticker.js",
    "./tools/add-sticker.js",
    "./tools/update-sticker-tags.js",
    "./tools/list-stickers.js",
    "./tools/report-bad-match.js",
    "./tools/note-sticker-fit.js",
  ];

  let toolOk = 0;
  const toolFails = [];
  const toolNames = [];

  // ── 配图准入：Code 总闸 + 伙伴自己的 Code 档，统一走 lib/sticker-gate.js ──
  // 为什么不放在 express 里：工具拿到的 ctx 只有会话路径，没有总线，问不到窗口分区。
  // 这里靠 sdk.bus 查 session:get，跟观察器共用同一套解析器（进程内缓存 30 分钟）。
  // 2026-10-25 修：原来这层只判「是不是 Code 页」，判不出来就放行，也不看伙伴的 task 档，
  // 结果总闸关着仍然漏发了一张（probe.log 13:17:56）。现在判不出来且 Code 总闸关着时从严，
  // 并且把 sessionId 一起带上——宿主对 sessionPath 的查询不保证回 namespace。
  let gateMod = null;
  const stickerAccess = await (async () => {
    try {
      const [{ createSessionMetaResolver }, gate] = await Promise.all([
        import("./lib/session-kind.js"),
        import("./lib/sticker-gate.js"),
      ]);
      gateMod = gate;
      const resolveMeta = createSessionMetaResolver({ bus: sdk.bus, debug: (line) => record(`sticker-gate ${line}`) });
      record("sticker-gate ready");
      return async ({ sessionId, sessionPath } = {}) => {
        const decision = await gate.resolveStickerAccess({
          resolveMeta,
          sessionId,
          sessionPath,
          agentId: agentIdFromSessionPath(sessionPath),
        });
        if (!decision.allowed) record(`gate-deny ${decision.reason} window=${decision.window} agent=${agentIdFromSessionPath(sessionPath) || "?"}`);
        return decision;
      };
    } catch (e) {
      record(`sticker-gate-disabled ${e?.code || ""} ${e?.message || e}`);
      return null;
    }
  })();

  for (const rel of TOOL_MODULES) {
    try {
      const t = await import(rel);
      await sdk.tools.register({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        execute: async (input) => {
          if (t.name === "express" && stickerAccess) {
            let decision = null;
            try {
              decision = await stickerAccess({
                sessionId: input?.context?.sessionId || null,
                sessionPath: input?.context?.sessionPath || "",
              });
            } catch (e) {
              record(`gate-error ${e?.message || e}`);
            }
            if (decision && !decision.allowed) {
              record(`express-blocked ${decision.reason} ${input?.context?.sessionPath || "(无路径)"}`);
              // 返回 ok:true + skipped，模型才不会把拒绝当成失败去重试。
              return gateMod.skippedToolResult(decision);
            }
          }
          const result = await t.execute(input, legacyToolCtx(input));
          // express 的本地图卡随当前工具结果返回；QQ Bridge 仍保留 SessionFile 附件。
          // 不再为同一张伙伴配图另发一条回合外 custom 消息。
          if (t.name === "express") {
            const clean = stripInlineBase64(result);
            const sticker = extractSelectedSticker(result);
            if (!sticker) return clean;
            const sessionPath = input?.context?.sessionPath || "";
            const prepared = await createStickerToolCard({ sdk, dataDir: sdk.dataDir,
              sessionPath, callToken: input?.context?.callToken || null,
              requestId: input?.context?.callToken || input?.context?.messageId || undefined,
              sticker, text: sticker.description || "",
              emotion: typeof input?.emotion === "string" ? input.emotion : "" });
            record(`sticker-tool-card ${prepared.ok ? "prepared" : "fail"} ${prepared.noSessionId ? "(无会话编号)" : ""} ${prepared.error || ""}`);
            if (prepared.media) record(`session-file-staged ${prepared.recordId || ""}`);
            if (!prepared.ok) return { content: [{ type: "text", text: JSON.stringify({
              ok: false, error: "选中了图片，但图卡没接上：" + prepared.error,
              data: { action: "delivery_failed", stickerId: sticker.id },
            }) }] };
            // 图卡已随当前工具结果返回；伪标记兜底不能再补发同一张图。
            markInjectionDelivered(sessionPath);
            const details = { ...clean.details,
              ...(prepared.card ? { card: prepared.card } : {}),
              ...(prepared.media ? { media: prepared.media } : {}) };
            if (prepared.messageError) {
              record(`sticker-message-fail ${prepared.messageError}`);
              return { ...clean, details, content: [...(Array.isArray(clean.content) ? clean.content : []),
                { type: "text", text: "图片附件已登记，但本地回复内图卡未建立：" + prepared.messageError }] };
            }
            if (prepared.sessionFileError) {
              record(`session-file-stage-fail ${prepared.sessionFileError}`);
              return { ...clean,
                content: [...(Array.isArray(clean.content) ? clean.content : []), { type: "text",
                  text: prepared.card
                    ? "会话图片附件未能登记；本地图片卡已随当前回复返回，其他端的图片未确认送达。"
                    : "会话图片附件未能登记，本地图片卡也未建立；其他端的图片未确认送达。" }],
                details,
              };
            }
            return { ...clean, details };
          }
          return result;
        },
      });
      toolOk++;
      toolNames.push(t.name);
    } catch (e) {
      toolFails.push(`${rel} → ${e?.code || ""} ${e?.message || e}`);
    }
  }
  record(`tools-registered ${toolOk}/${TOOL_MODULES.length} [${toolNames.join(", ")}]${toolFails.length ? " 失败：" + toolFails.join(" ; ") : ""}`);

  // ── tools/pre-execute：兜底门 ──
  // 注册表那层包装只管 express，选图、搜图、入库这些工具也是这个 App 的。
  // Code 窗口关着的时候，整个功能在那边就不该出现，所以一律不接。
  try {
    await sdk.hooks.onDecision("tools/pre-execute", async (payload) => {
      try {
        const toolName = String(payload?.toolName || "");
        // App 工具可能两种形态出现：直接派发（名字带 app__<id>__ 前缀），
        // 或者经由目录层的 tool_call 间接调用（外层名就叫 tool_call，真名在 input 里）。
        // 2026-10-25 实测：通过 tool_call 调 list_stickers 时，钩子只看得到 tool_call。
        const input = payload?.input || {};
        const innerName = toolName === "tool_call"
          ? `${input.server || ""} ${input.tool || ""}`
          : "";
        const hit = toolName.includes("biaoqingbao-app") || innerName.includes("biaoqingbao-app");
        if (!hit) return undefined;
        record(`tool-gate-hit name=${toolName} inner=${innerName.trim()}`);
        if (!stickerAccess) return undefined;
        const session = payload?.session || {};
        const decision = await stickerAccess({
          sessionId: session.sessionId || null,
          sessionPath: session.sessionPath || "",
        });
        if (decision.allowed) return undefined;
        record(`tool-blocked ${toolName} ${decision.reason}`);
        return { block: true, reason: `${decision.text}不用再试。` };
      } catch (e) {
        record(`tool-gate-error ${e?.message || e}`);
        return undefined;
      }
    });
    record("hook-registered tool-gate");
  } catch (e) {
    record(`hook-register-error tool-gate ${e?.message || e}`);
  }

  // ── 路由层 ──
  // 老路由导出的是 registerRoutes(app, ctx)，内部用的是 Hono 写法（app.get(path, async (c) => …)），
  // 而应用侧 ctx.routes.register(registrar) 给的正是宿主创建的 Hono app。两者形状一致，api.js 整块搬。
  //
  // ⚠ 不能把路由文件放在 routes/ 目录：那是「另一种互斥写法」的入口。
  //   宿主会扫 routes/ 顶层的每个 .js 当路由源，跟 ctx.routes.register() 同时存在 → 整个应用 failed
  //   （实测报错："defines backend routes twice ... mutually exclusive"）。
  //   所以放到 server/（无特殊含义），只走路由注册这一条。
  try {
    const apiRoutes = (await import("./server/api.js")).default;
    const boot = await import("./server/boot.js");
    const { createStickerInputPanel } = await import("./lib/sticker-input-panel.js");
    const stickerInputPanel = createStickerInputPanel(sdk);
    await stickerInputPanel.registerTool();
    // 输入栏那个按钮的显隐开关：宿主只给按会话覆盖，加载时先把已知会话盖一遍，新会话靠事件补。
    try {
      const { installInputButtonWatcher } = await import("./lib/input-button.js");
      void installInputButtonWatcher(sdk).catch(() => {});
    } catch (error) { record(`input-button 初始化失败 ${error?.message || error}`); }
    // ⚠ 这个 await 不能省：宿主可能把注册回调延后执行（SDK 会等 registration.ready 回执，
    //   见 sdk/app-contract/server-client.js）。不 await 的话，下面那步 tagged_at 回填
    //   就可能抢在迁移之前落盘，顺序保证落空（2026-10-11 发布前交叉审查指出）。
    // 宿主闲聊表情包的写入层：把本 App 图库里的图发到宿主面板的分类里。
    const { registerHostStickerRoutes } = await import("./lib/host-sticker-routes.js");

    await sdk.routes.register((app) => {
      apiRoutes(app, sdk);
      registerMessageCardRoutes(app, sdk.dataDir);
      stickerInputPanel.registerRoutes(app);
      registerHostStickerRoutes(app, sdk);

      // 页面启动数据：App 版页面是静态的，改由页面自己来取（替代老版的服务端注入）
      app.get("/api/boot", async (c) => c.json({ ok: true, data: await boot.buildBootData({ resources: sdk.resources, dataDir: sdk.dataDir }) }));
      /* #release-strip-start 构建发布包时这段会被删掉，见 scripts/build-release.mjs */
      // ⚠ 开发期验证入口：确认伙伴配图的投递链路通不通。发布前必须剃掉。
      app.post("/api/_dev/deliver-test", async (c) => {
        try {
          const body = await c.req.json().catch(() => ({}));
          const sessionPath = body?.sessionPath;
          if (!sessionPath) return c.json({ ok: false, error: "缺 sessionPath" }, 400);
          const shared = await import("./lib/shared.js");
          const meta = shared.readMeta();
          record(`dev-diag DATA_DIR=${shared.DATA_DIR} META=${shared.META_FILE} len=${Array.isArray(meta) ? meta.length : "非数组"} env=${process.env.BQB_DATA_DIR || "空"} sdk=${sdk.dataDir}`);
          const sticker = body?.stickerId ? meta.find((s) => s.id === body.stickerId) : meta[0];
          if (!sticker) return c.json({ ok: false, error: "图库里没有可用的图" }, 400);
          // 故意用系统临时目录当 filePath，模拟真实情况（express 复制出的副本在沙箱外读不到），
          // 验证投递会回退到图库里的原图
          const tempLikePath = join(process.env.TEMP || process.env.TMP || '.', 'biaoqingbao_sent', sticker.file);
          const result = await deliverStickerToSession({
            sdk,
            dataDir: sdk.dataDir,
            sessionPath,
            sticker: { id: sticker.id, file: sticker.file, filePath: tempLikePath, description: sticker.description },
            text: sticker.description,
          });
          record(`dev-deliver ${result?.ok ? "ok" : "fail"} ${result?.entryId || result?.error || ""}`);
          return c.json(result, result?.ok ? 200 : 500);
        } catch (e) {
          record(`dev-deliver-error ${e?.message || e}`);
          return c.json({ ok: false, error: e?.message || String(e) }, 500);
        }
      });
      /* #release-strip-end */
    });
    record("routes-registered api.js + /api/boot");
  } catch (e) {
    // 宿主没给注册回执时 SDK 会抛 APP_SDK_HOST_UNSUPPORTED：注册本身已经发生（宿主方法
    // 已经调过），只是等不到确认。这种记成 no-receipt，免得看着像真的注册失败。
    record(`routes-register-${e?.code === "APP_SDK_HOST_UNSUPPORTED" ? "no-receipt" : "error"} ${e?.code || ""} ${e?.message || e}`);
  }

  // ── 老图库补识图时间（v0.2.8）──
  //   早期版本识过图、但账本里没有 tagged_at 字段的条目，会被「一键补齐识图」
  //   当成从没识过，白排一次任务、白花一次识图模型的钱。启动时扫一遍补上：
  //   只补「有标签数据却没有时间」的那种，已有时间的、和压根没识过的都不动。
  //   （lib/shared.js 里 backfillTaggedAt 一直躺着没人调，2026-10-11 审查时发现。）
  //
  //   ⚠ 必须落在路由注册之后：批量任务账本里有个一次性迁移
  //   （server/_batch-tasks.js 的 migrateAppliedState）要拿 tagged_at 跟任务的
  //   created_at 比，判断「这批识图算不算已经应用过」。回填补的时间戳比老任务新，
  //   抢在迁移之前落盘就会把那批其实没应用的结果静默标成已应用。
  //   顺序摆在这儿，老迁移先按原样跑完，两边都读不到对方改动后的值。
  try {
    const { backfillTaggedAt } = await import("./lib/shared.js");
    const filled = backfillTaggedAt();
    record(`tagged-at 回填 ${filled} 条`);
  } catch (e) {
    record(`tagged-at 回填失败 ${e?.code || ""} ${e?.message || e}`);
  }

  // ── 融合服务（风铃 × 纸飞机）──
  //   闲不住的协调器要认这颗球，得先能问出「在不在跑、在屏幕哪儿」。
  //   注册失败就退化成单侧，纸飞机自己照常跑，不影响别的功能。
  try {
    const ballMod = await import("./lib/ball.js");
    const { registerFusionService } = await import("./lib/fusion-service.js");
    const ballCtx = { dataDir: sdk.dataDir, log: sdk.logger };
    await registerFusionService({
      sdk,
      start: () => ballMod.startBall(ballCtx),
      stop: () => ballMod.stopBall(),
      state: () => ballMod.getBallState(),
    });
  } catch (e) {
    record(`fusion-service 失败 ${e?.code || ""} ${e?.message || e}`);
  }

  // ── 跨应用收图（茶话会 → 图库）──
  //   茶话会在聊天里收到一张图，可以右键交给图库：入库走同一条写队列，认图放后台跑。
  //   只认白名单调用方，别的应用叫不动；注册失败只记一笔，不影响其它功能。
  try {
    const { registerStickerInboundService, registerStickerUsageAdoptService } = await import("./lib/sticker-inbound.js");
    await registerStickerInboundService({ sdk, allowedCallers: ["chahuahui"] });
    await registerStickerUsageAdoptService({ sdk, allowedCallers: ["chahuahui"] });
    record("sticker-inbound 注册完成");
  } catch (e) {
    record(`sticker-inbound 失败 ${e?.code || ""} ${e?.message || e}`);
  }

  await sdk.logger.info("biaoqingbao-app ready");
});
