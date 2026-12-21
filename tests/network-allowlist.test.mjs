// tests/network-allowlist.test.mjs
//
// 自定义 API 的联网名单（v0.10.3）。
// 背景：应用清单的 network.allowedHosts 决定宿主放行哪些域名，用户自己填的模型地址
// 不在里面就会被宿主拦下。以前只写了 2 个域名，清单里却把 api.openai.com / api.deepseek.com
// 当占位示例，第一次配自定义接口的人十有八九要撞墙。
//
// 这里盯四件事：
//   1) 清单里确实补了常见模型服务商，且与 lib/net.js 读的是同一份
//   2) 放行判断跟宿主同一口径：精确域名 / *.后缀
//   3) 保存、测试接口在请求发出前就拦住名单外地址，并给出能看懂的原因
//   4) 被宿主拦下的报错翻成中文，不再甩一串英文
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bqb-net-allowlist-'));
process.env.BQB_DATA_DIR = root;
process.env.HANA_HOME = root;

const net = await import('../lib/net.js');
const shared = await import('../lib/shared.js');

const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

const handlers = new Map();
let app;
app = new Proxy({}, {
  get(_target, method) {
    if (method === 'onError') return () => {};
    return (...args) => {
      if (typeof args[1] === 'function') handlers.set(`${String(method).toUpperCase()} ${args[0]}`, args[1]);
      return app;
    };
  },
});

let fetchCalls = 0;
const { default: registerRoutes } = await import('../server/api.js');
await registerRoutes(app, {
  network: {
    fetch: async () => {
      fetchCalls++;
      return new Response('{}', { status: 200 });
    },
  },
  log: { info() {}, warn() {}, error() {} },
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function request(method, route, body = {}) {
  const handler = handlers.get(`${method} ${route}`);
  assert.ok(handler, `没有这条路由: ${method} ${route}`);
  const res = await handler({ req: { json: async () => body } });
  return res && typeof res.json === 'function' ? await res.json() : res;
}

const BLOCKED_URL = 'https://my-own-proxy.example.com/v1';
const ALLOWED_URL = 'https://api.deepseek.com/v1';

test('清单里补了常见模型服务商，lib/net.js 读的就是这份清单', () => {
  assert.deepEqual(net.readAllowedHosts(), manifest.network.allowedHosts);
  for (const host of [
    'api.siliconflow.cn', 'api.deepseek.com', 'api.openai.com', 'dashscope.aliyuncs.com',
    'open.bigmodel.cn', 'api.moonshot.cn', 'ark.cn-beijing.volces.com', 'openrouter.ai',
    'api.minimaxi.com', 'api.groq.com', 'localhost',
    'qianfan.baidubce.com', 'api.hunyuan.cloud.tencent.com', 'spark-api-open.xf-yun.com',
  ]) {
    assert.ok(net.readAllowedHosts().includes(host), `名单里缺 ${host}`);
  }
});

test('放行判断跟宿主同一口径：精确域名与 *.后缀', () => {
  assert.equal(net.isHostAllowed('api.deepseek.com'), true);
  assert.equal(net.isHostAllowed('API.DEEPSEEK.COM'), true, '域名比对不区分大小写');
  assert.equal(net.isHostAllowed('api.deepseek.com.evil.example'), false, '后缀像不等于就是');
  assert.equal(net.isHostAllowed('evil.example'), false);
  assert.equal(net.isHostAllowed('', []), false);
  assert.equal(net.isHostAllowed('sub.example.com', ['*.example.com']), true);
  assert.equal(net.isHostAllowed('example.com', ['*.example.com']), false, '通配规则不包含后缀本身');
  assert.equal(net.isHostAllowed('badexample.com', ['*.example.com']), false, '不能只比 endsWith');
});

test('自定义地址检查：名单内放行，名单外给出能看懂的原因', () => {
  assert.equal(net.checkCustomBaseUrl(ALLOWED_URL).ok, true);
  const blocked = net.checkCustomBaseUrl(BLOCKED_URL);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /my-own-proxy\.example\.com/);
  assert.match(blocked.error, /Hana 已配置模型/);
  assert.equal(net.checkCustomBaseUrl('not-a-url').ok, false);
  assert.equal(net.checkCustomBaseUrl('http://api.deepseek.com/v1').ok, false, '非本机地址不接 http');
  assert.equal(net.checkCustomBaseUrl('ftp://api.deepseek.com/v1').ok, false, '只接 http/https');
  assert.equal(net.checkCustomBaseUrl('http://127.0.0.1:11434/v1').ok, true, '本机 Ollama 可以走 http');
  assert.equal(net.checkCustomBaseUrl('http://localhost:11434/v1').ok, true, '本机 localhost 可以走 http');
  assert.equal(net.checkCustomBaseUrl('http://example.com/v1').ok, false, '非本机 http 不接');
});

test('被宿主白名单拦下的报错翻成中文，其他错误不冒充白名单问题', async () => {
  const deniedCtx = {
    network: {
      fetch: async () => {
        const err = new Error('Plugin network.fetch host "foo.example.com" is not declared in manifest network.allowedHosts');
        err.code = 'PLUGIN_NETWORK_HOST_NOT_ALLOWED';
        throw err;
      },
    },
  };
  await assert.rejects(
    net.resolveFetcher(deniedCtx)('https://foo.example.com/v1/chat/completions'),
    /这个应用没有联网到 foo\.example\.com 的授权/,
  );

  const offlineCtx = {
    network: {
      fetch: async () => { throw new Error('getaddrinfo ENOTFOUND x.example.com'); },
    },
  };
  await assert.rejects(
    net.resolveFetcher(offlineCtx)('https://x.example.com'),
    /连不上 x\.example\.com/,
  );
});

test('超时报错保留「超时」字样，且透传给宿主的 timeoutMs 不被吞', async () => {
  let seenInit = null;
  const timeoutCtx = {
    network: {
      fetch: async (_url, init) => {
        seenInit = init;
        throw new Error('Plugin network.fetch timed out after 90000ms');
      },
    },
  };
  await assert.rejects(
    net.resolveFetcher(timeoutCtx)('https://api.deepseek.com/v1/chat/completions', { timeoutMs: 90000, signal: new AbortController().signal }),
    /超时/,
    '超时文案要留着「超时」两个字，isRetriableTextCallError 靠它判断要不要重试',
  );
  assert.equal(seenInit && seenInit.timeoutMs, 90000, 'timeoutMs 要原样传给宿主受控出口');
});

test('本机与协议类报错也翻成中文', async () => {
  const schemeCtx = {
    network: {
      fetch: async () => {
        const err = new Error('Plugin network.fetch only allows HTTPS by default; HTTP is limited to explicitly declared localhost targets');
        err.code = 'PLUGIN_NETWORK_SCHEME_NOT_ALLOWED';
        throw err;
      },
    },
  };
  await assert.rejects(net.resolveFetcher(schemeCtx)('http://foo.example.com'), /只允许访问 https/);
});

test('保存配置时，名单外的自定义地址直接拒绝，不写盘', async () => {
  const cases = [
    ['POST', '/api/vision-config', 'vision-config.json', 'customBaseUrl', 'customModel'],
    ['POST', '/api/text-config', 'text-config.json', 'customBaseUrl', 'customModel'],
    ['POST', '/api/embedding-config', 'embedding-config.json', 'customBaseUrl', 'customModel'],
  ];
  for (const [method, route, file, , modelKey] of cases) {
    const res = await request(method, route, {
      source: 'custom',
      customBaseUrl: BLOCKED_URL,
      customApiKey: 'sk-test',
      [modelKey]: 'some-model',
    });
    assert.equal(res.ok, false, `${route} 应该拒绝名单外地址`);
    assert.match(res.error, /my-own-proxy\.example\.com/);
    const saved = fs.existsSync(path.join(root, file))
      ? fs.readFileSync(path.join(root, file), 'utf8')
      : '';
    assert.ok(!saved.includes('my-own-proxy.example.com'), `${route} 不应该把被拦地址写进 ${file}`);
  }
});

test('保存配置时，名单内的自定义地址照常通过', async () => {
  const res = await request('POST', '/api/vision-config', {
    source: 'custom',
    customBaseUrl: ALLOWED_URL,
    customApiKey: 'sk-test',
    customModel: 'deepseek-chat',
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(shared.readVisionConfig().customBaseUrl, ALLOWED_URL);
});

test('测试连通时，名单外地址不发请求，直接说清楚', async () => {
  const before = fetchCalls;
  const vision = await request('POST', '/api/vision-test', {
    source: 'custom', customBaseUrl: BLOCKED_URL, customApiKey: 'sk-test', customModel: 'm',
  });
  const text = await request('POST', '/api/text-test', {
    source: 'custom', customBaseUrl: BLOCKED_URL, customApiKey: 'sk-test', customModel: 'm',
  });
  const embedding = await request('POST', '/api/embedding-test', {
    source: 'custom', customBaseUrl: BLOCKED_URL, customApiKey: 'sk-test', customModel: 'm',
  });
  for (const [name, res] of [['vision-test', vision], ['text-test', text], ['embedding-test', embedding]]) {
    assert.equal(res.ok, false, `${name} 应该拒绝名单外地址`);
    assert.match(res.error, /my-own-proxy\.example\.com/);
  }
  assert.equal(fetchCalls, before, '被拦的地址不应该发出任何请求');
});
