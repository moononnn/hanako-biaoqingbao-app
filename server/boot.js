// 页面启动数据（App 版）
//
// 老版是把这些数据在服务端拼进 HTML 的（见插件 routes/ui.js 的 renderPage）。
// App 版页面是静态的，所以改成一个接口，页面启动时自己来取。
//
// 注意：密钥字段一律只给占位符，真实密钥留在配置文件里，不下发到页面。

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import {
  DATA_DIR,
  readVisionConfig,
  readTextConfig,
  readEmbeddingConfig,
  getAvailableVisionModels,
  getAvailableTextModels,
  getAvailableEmbeddingModels,
} from '../lib/shared.js';
import { readContextFeedback } from '../lib/context-feedback.js';
import { listAgentFitNotes } from '../lib/agent-fit-notes.js';
import { EXPORT_CONFIG_FILE_NAME, readLastExportDir, readAgentCatalog } from '../lib/sticker-transfer.js';
import { listHostAgents } from '../lib/agent-name.js';
import { readChahuahuiUsageAsync, summarizeChahuahuiUsage } from '../lib/chahuahui-usage.js';
import { readAllowedHosts } from '../lib/net.js';

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf-8'));
  } catch {
    return fallback;
  }
}

export async function buildBootData({ resources, dataDir } = {}) {
  const visionConfig = readVisionConfig();
  const textConfig = readTextConfig();
  const embeddingConfig = readEmbeddingConfig();

  const exportConfigPath = path.join(DATA_DIR, EXPORT_CONFIG_FILE_NAME);

  // v0.1.46 - 宿主名单优先。readAgentCatalog() 扫的是 <hana 主目录>/agents，
  //   App 子进程的许可根里没有这个目录，读了必然 ERR_ACCESS_DENIED 并静默返回 [],
  //   于是这里拿到的伙伴名全空，界面上显示成英文 id。
  const hostAgents = listHostAgents();
  const catalog = hostAgents.length ? hostAgents : readAgentCatalog();
  const agentNames = {};
  for (const item of catalog) {
    if (item?.id) agentNames[item.id] = item.name || item.id;
  }

  return {
    // 密钥只给占位符，跟老页面一致
    __VISION_CONFIG__: { ...visionConfig, customApiKey: visionConfig.customApiKey ? '********' : '' },
    __VISION_MODELS__: getAvailableVisionModels(),
    __TEXT_CONFIG__: { ...textConfig, customApiKey: textConfig.customApiKey ? '********' : '' },
    __TEXT_MODELS__: getAvailableTextModels(),
    __EMBEDDING_CONFIG__: { ...embeddingConfig, customApiKey: embeddingConfig.customApiKey ? '********' : '' },
    __EMBEDDING_MODELS__: getAvailableEmbeddingModels(),
    // v0.10.2-dev.1 - 自定义 API 设置页用来提示「哪些域名填了能通」
    __NETWORK_ALLOWED_HOSTS__: readAllowedHosts(),
    __PREFERENCES__: readJson('preferences.json', { version: 1, users: {} }),
    __DISPLAY_CONFIG__: readJson('display-config.json', {
      smallImageFit: true,
      smallImageThreshold: 200,
      sizeMode: 'auto',
      agentSelfNote: true,
      // v0.2.12：图库排序档位，新装/旧数据都落到「加入时间 新→旧」
      gallerySort: 'added_desc',
      // 2026-10-21：聊天输入栏那个表情按钮的显隐开关，首页与后端共用同一份真值
      // 2026-10-29：拆成聊天页 / Code 页两个开关，inputButton 只当旧版镜像
      inputButton: true,
      inputButtonChat: true,
      inputButtonCode: true,
    }),
    __DECISION_LOG__: readJson('decision-log.json', { version: 1, entries: [] }),
    __CONTEXT_FEEDBACK__: readContextFeedback({ dataDir: DATA_DIR }),
    __AGENT_FIT_NOTES__: listAgentFitNotes({ dataDir: DATA_DIR, limit: 200 }),
    __AGENT_NAMES__: agentNames,
    // App 沙箱里裸 fs 读不到茶话会的 app-data，走宿主 resources 通道才拿得到
    __CHAHUAHUI_USAGE__: summarizeChahuahuiUsage(await readChahuahuiUsageAsync({ resources, dataDir })),
    __EXPORT_CONFIG__: { dir: readLastExportDir(exportConfigPath, path.join(homedir(), 'Downloads')) },
  };
}
