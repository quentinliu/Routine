'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  WebSearchServiceImpl,
  bingSearch,
  baiduSearch,
  resetEngineMemory
} = require('../dist-main/main/services/webSearch.js');
const { initStorage, getStorage } = require('../dist-main/main/services/storage.js');

const BING_HTML = `
<html><body>
<li class="b_algo"><h2><a href="https://weather.com.cn/nj">南京天气预报</a></h2><div class="c-abstract"><p>南京明天晴，气温 12-22 度</p></div></li>
<li class="b_algo"><h2><a href="https://tianqi.com/nanjing">南京天气网</a></h2><p>未来一周南京天气趋势</p></li>
</body></html>`;

const BAIDU_HTML = `
<html><body>
<div class="result c-container new-pmd" mu="https://www.weather.com.cn/weather/101190101.shtml">
  <h3 class="t"><a href="http://www.baidu.com/link?url=aaa">南京天气预报_2026年12月18日南京市天气</a></h3>
  <span class="summary-text_15QGa">南京今天多云，气温 -2~8 度</span>
</div>
<div class="result c-container" mu="https://top.baidu.com/board">
  <h3 class="t"><a href="http://www.baidu.com/link?url=bbb">内部卡片</a></h3>
  <span class="summary-text_xYz">卡片摘要</span>
</div>
<div class="result c-container">
  <h3 class="t"><a href="https://www.tianqi.com/nanjing/">南京天气网</a></h3>
  <div class="c-abstract">南京未来一周天气趋势</div>
</div>
</body></html>`;



function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-websearch-'));
  initStorage(dir);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeSettings(dir, search) {
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ search })
  );
}

function sseBody(text) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      }
    }),
    { status: 200, headers: { 'content-type': 'text/html' } }
  );
}

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), { status: 200 });
}

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    return handler(url, init, calls);
  };
  return calls;
}

test('bingSearch 从结果页解析标题/链接/摘要', async () => {
  const restore = globalThis.fetch;
  globalThis.fetch = async () => sseBody(BING_HTML);
  try {
    const results = await bingSearch('南京天气', 5);
    assert.strictEqual(results.length, 2);
    assert.deepStrictEqual(results[0], {
      title: '南京天气预报',
      url: 'https://weather.com.cn/nj',
      snippet: '南京明天晴，气温 12-22 度'
    });
    assert.strictEqual(results[1].url, 'https://tianqi.com/nanjing');
  } finally {
    globalThis.fetch = restore;
  }
});

test('baiduSearch 从结果页解析标题/链接/摘要，mu 真实链接优先', async () => {
  const restore = globalThis.fetch;
  globalThis.fetch = async () => sseBody(BAIDU_HTML);
  try {
    const results = await baiduSearch('南京天气', 5);
    assert.strictEqual(results.length, 3);
    assert.deepStrictEqual(results[0], {
      title: '南京天气预报_2026年12月18日南京市天气',
      url: 'https://www.weather.com.cn/weather/101190101.shtml',
      snippet: '南京今天多云，气温 -2~8 度'
    });
    assert.strictEqual(results[1].url, 'http://www.baidu.com/link?url=bbb', 'baidu.com 域的 mu 退回跳转链接');
    assert.strictEqual(results[2].url, 'https://www.tianqi.com/nanjing/');
  } finally {
    globalThis.fetch = restore;
  }
});

test('auto：无 Key 时优先百度且成功直接返回', async () => {
  resetEngineMemory();
  await withTmp(async (dir) => {
    writeSettings(dir, { provider: 'auto', tavilyApiKey: '' });
    const restore = globalThis.fetch;
    const calls = stubFetch((url) => {
      if (String(url).includes('www.baidu.com')) return sseBody(BAIDU_HTML);
      return new Response('not found', { status: 404 });
    });
    try {
      const results = await new WebSearchServiceImpl().search('南京天气', 5);
      assert.strictEqual(results[0].url, 'https://www.weather.com.cn/weather/101190101.shtml');
      assert.ok(calls.every((u) => u.includes('www.baidu.com')), '无 Key 的 auto 链只含百度');
    } finally {
      globalThis.fetch = restore;
    }
  });
});

test('auto：百度失败回退必应', async () => {
  resetEngineMemory();
  await withTmp(async (dir) => {
    writeSettings(dir, { provider: 'auto', tavilyApiKey: '' });
    const restore = globalThis.fetch;
    const calls = stubFetch((url) => {
      if (String(url).includes('www.baidu.com')) return new Response('err', { status: 500 });
      if (String(url).includes('cn.bing.com')) return sseBody(BING_HTML);
      return new Response('not found', { status: 404 });
    });
    try {
      const results = await new WebSearchServiceImpl().search('南京天气', 5);
      assert.strictEqual(results[0].title, '南京天气预报');
      const baiduAt = calls.findIndex((u) => u.includes('www.baidu.com'));
      const bingAt = calls.findIndex((u) => u.includes('cn.bing.com'));
      assert.ok(baiduAt >= 0 && bingAt > baiduAt, '回退顺序应为百度在前必应在后');
    } finally {
      globalThis.fetch = restore;
    }
  });
});

test('auto：配置 Tavily Key 时优先使用 Tavily', async () => {
  resetEngineMemory();
  await withTmp(async (dir) => {
    writeSettings(dir, { provider: 'auto', tavilyApiKey: 'tvly-test' });
    const restore = globalThis.fetch;
    const calls = stubFetch((url) => {
      if (String(url).includes('api.tavily.com')) {
        return jsonResponse({ results: [{ title: 'T', url: 'https://t.com/1', content: 'C' }] });
      }
      return new Response('should not reach', { status: 500 });
    });
    try {
      const results = await new WebSearchServiceImpl().search('query', 5);
      assert.strictEqual(results[0].url, 'https://t.com/1');
      assert.ok(calls.every((u) => u.includes('api.tavily.com')), 'Tavily 成功后不应再调必应');
    } finally {
      globalThis.fetch = restore;
    }
  });
});

test('auto 链全部失败：错误信息指名各端点', async () => {
  await withTmp(async (dir) => {
    writeSettings(dir, { provider: 'auto', tavilyApiKey: '' });
    const restore = globalThis.fetch;
    globalThis.fetch = async () => new Response('err', { status: 500 });
    try {
      await assert.rejects(
        new WebSearchServiceImpl().search('query', 5),
        (err) =>
          err.message.includes('www.baidu.com') &&
          err.message.includes('cn.bing.com') &&
          err.message.includes('Tavily')
      );
    } finally {
      globalThis.fetch = restore;
    }
  });
});

test('显式指定 bing 时只使用必应，不回退', async () => {
  await withTmp(async (dir) => {
    writeSettings(dir, { provider: 'bing', tavilyApiKey: '' });
    const restore = globalThis.fetch;
    const calls = stubFetch(() => new Response('err', { status: 500 }));
    try {
      await assert.rejects(new WebSearchServiceImpl().search('query', 5));
      assert.ok(calls.every((u) => u.includes('cn.bing.com')), '指定引擎失败后不得回退其他引擎');
      assert.strictEqual(calls.length, 1);
    } finally {
      globalThis.fetch = restore;
    }
  });
});

test('显式指定 baidu 时只使用百度，不回退', async () => {
  await withTmp(async (dir) => {
    writeSettings(dir, { provider: 'baidu', tavilyApiKey: '' });
    const restore = globalThis.fetch;
    const calls = stubFetch(() => new Response('err', { status: 500 }));
    try {
      await assert.rejects(new WebSearchServiceImpl().search('query', 5));
      assert.ok(calls.every((u) => u.includes('www.baidu.com')), '指定引擎失败后不得回退其他引擎');
      assert.strictEqual(calls.length, 1);
    } finally {
      globalThis.fetch = restore;
    }
  });
});

test('storage：旧配置 duckduckgo 与非法值迁移为 auto，tavily/baidu 保留', () => {
  return withTmp((dir) => {
    writeSettings(dir, { provider: 'duckduckgo', tavilyApiKey: '' });
    assert.strictEqual(getStorage().loadSettings().search.provider, 'auto');

    writeSettings(dir, { provider: 'whatever', tavilyApiKey: '' });
    assert.strictEqual(getStorage().loadSettings().search.provider, 'auto');

    writeSettings(dir, { provider: 'tavily', tavilyApiKey: 'k' });
    assert.strictEqual(getStorage().loadSettings().search.provider, 'tavily');

    writeSettings(dir, { provider: 'baidu', tavilyApiKey: '' });
    assert.strictEqual(getStorage().loadSettings().search.provider, 'baidu');
  });
});
