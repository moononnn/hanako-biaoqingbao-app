/**
 * 统一取网络请求器。
 *
 * App 子进程默认没有联网权限，直接 fetch 会被运行时拒掉。
 * 宿主开了一扇受控出口：ctx.network.fetch，按清单里 network.allowedHosts 逐条校验主机。
 * 这里统一取：有受管出口就用它，没有（插件环境、或本地回环）才退回全局 fetch。
 *
 * 三处用途（都是用户自己填的第三方接口，性质上该放行）：
 *   · 向量服务（自定义 embedding）
 *   · 检查更新（GitHub）
 *
 * v0.10.3：用户填「自定义 API」时，宿主只放行清单里写着的域名，名单外的一律拦下。
 * 与其让他填完保存、点了测试才撞墙，不如在保存/测试前先用同一份名单查一次域名，
 * 把「这个域名不在名单里」讲成中文；被拦的报错也在这里统一翻译。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MANIFEST_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalizeHostEntry(value) {
  const s = String(value || '').trim().toLowerCase();
  if (!s) return '';
  // 宿主会把带 scheme 的名单项归一成主机名，这里保持一致
  if (/^https?:\/\//i.test(s)) {
    try { return new URL(s).hostname.toLowerCase(); } catch { return ''; }
  }
  return s;
}

/** 清单里 network.allowedHosts 的原文。跟宿主校验同一条口径：精确域名或 `*.后缀`。 */
export function readAllowedHosts() {
  try {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8'));
    const hosts = manifest?.network?.allowedHosts;
    return Array.isArray(hosts) ? hosts.map(normalizeHostEntry).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** 某一个主机名是否在放行名单里（精确匹配，或 `*.suffix` 连同子域）。 */
export function isHostAllowed(host, allowedHosts = readAllowedHosts()) {
  const name = String(host || '').trim().toLowerCase();
  if (!name) return false;
  return (Array.isArray(allowedHosts) ? allowedHosts : []).some((entry) => {
    const rule = String(entry || '').trim().toLowerCase();
    if (!rule) return false;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1);
      return name.endsWith(suffix) && name.length > suffix.length;
    }
    return name === rule;
  });
}

/**
 * 保存 / 测试自定义 API 之前先查一次：宿主会不会放行这个地址。
 * 合法返回 { ok: true, host }，不让去返回 { ok: false, error }（error 直接拿去提示用户）。
 */
export function checkCustomBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(String(baseUrl));
  } catch {
    return { ok: false, error: 'Base URL 填得不对，需要带域名的完整地址，例如 https://api.deepseek.com/v1' };
  }
  const host = url.hostname.toLowerCase();
  const local = LOCAL_HOSTS.has(host);
  // 宿主开了 allowLocalhost，http 对任何域名都会放；这里自己拦一道，免得不小心把 API Key 明文发出去
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return { ok: false, error: '自定义地址要用 https:// 开头（连本机的 Ollama 这类服务可以用 http://localhost 或 http://127.0.0.1）' };
  }
  const hosts = readAllowedHosts();
  // 清单读不到时别乱拦，交给宿主去判
  if (hosts.length === 0) return { ok: true, host };
  if (isHostAllowed(host, hosts)) return { ok: true, host };
  return {
    ok: false,
    host,
    error: `这个应用的联网名单里没有 ${host}，请求会被 Hana 拦下。可以在「来源」里改用「Hana 已配置模型」，或者把地址换成名单里的服务商。`,
  };
}

/** 取一个可用的请求器。宿主受管出口会顺带把拦截/超时的报错翻成中文。 */
export function resolveFetcher(ctx) {
  const hosted = ctx?.network?.fetch;
  if (typeof hosted === 'function') {
    return async (input, init) => {
      try {
        return await hosted.call(ctx.network, input, init);
      } catch (error) {
        throw translateFetchError(input, error);
      }
    };
  }
  return globalThis.fetch.bind(globalThis);
}

function translateFetchError(input, error) {
  const raw = String(error?.message || error || '');
  const url = typeof input === 'string' ? input : (input?.href || input?.url || '');
  const friendly = describeNetworkError(url, error);
  if (!friendly || friendly === raw) return error;
  const wrapped = new Error(friendly);
  wrapped.cause = error;
  return wrapped;
}

/** 从网址里取主机名。 */
export function hostOf(url) {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return '';
  }
}

/**
 * 出网失败时把话说清楚。
 *
 * 被清单白名单拦下是「没授权」，跟网络不通、服务挂了不是一回事，
 * 提示得分开说 —— 否则用户会去查自己的网，白费功夫。
 * 超时的文案里保留「超时」二字：上层有靠关键词判断要不要重试的地方（isRetriableTextCallError）。
 */
export function describeNetworkError(url, error) {
  const host = hostOf(url);
  const raw = String(error?.message || error || '');
  const code = String(error?.code || '');
  const hay = `${code} ${raw}`;
  if (/PLUGIN_NETWORK_HOST_NOT_ALLOWED|Access to this API has been restricted|ERR_ACCESS_DENIED|not declared in manifest network\.allowedHosts|\bnot allowed\b|denied/i.test(hay)) {
    return host
      ? `这个应用没有联网到 ${host} 的授权（它不在应用的域名名单里）。可以在「来源」里改用「Hana 已配置模型」，或者换成名单里的服务商。`
      : '这个应用没有联网授权';
  }
  if (/PLUGIN_NETWORK_SCHEME_NOT_ALLOWED|only allows HTTPS by default/i.test(hay)) {
    return '这个应用只允许访问 https 地址（本机回环除外）';
  }
  if (/PLUGIN_NETWORK_PRIVATE_HOST_FORBIDDEN|blocks localhost and private network targets/i.test(hay)) {
    return host ? `这个应用没有访问本机或内网地址 ${host} 的授权` : '这个应用没有访问本机或内网地址的授权';
  }
  if (/timeout|timed out|aborted|abort/i.test(hay)) {
    return host ? `连接 ${host} 超时了，可能是网络慢或对方服务响应太久` : '请求超时了';
  }
  if (/fetch failed|econnreset|enotfound|eai_again|socket hang/i.test(raw)) {
    return host ? `连不上 ${host}，多半是网络或对方服务的问题` : '网络连不上';
  }
  return raw || '联网失败';
}
