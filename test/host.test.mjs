/**
 * Host 半的接线冒烟测试（不启动 DSH，用假的 ctx + 假的 HTTP req/res）。
 *
 * 覆盖单测覆盖不到的部分：
 *   · 三个 section 的 name/order、pre-step 与路由到底注册上了没有；
 *   · 路由真的能读写数据文件（原子写 → 回读）；
 *   · pre-step 复用原消息 id / source.kind，只改 content；
 *   · 拿不到 session 时原样放行；
 *   · _status.json 里每一格诊断都写对了。
 *
 * 跑法：node test/host.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tempHome = path.join(here, `.tmp-host-${Date.now()}`);
const tempDataDir = path.join(tempHome, 'worldbook');

// 数据目录由 DSH_HOME 决定，所以在 import 之前就把它指向临时目录
process.env.DSH_HOME = tempHome;
const worldbook = await import('../index.js');

function createCtx() {
  const sections = [];
  const listeners = [];
  const routes = [];
  const effects = [];
  const tools = [];
  const ctx = {
    systemPrompt: {
      section(definition) {
        sections.push(definition);
        return () => {};
      },
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    on(event, handler) {
      listeners.push({ event, handler });
      return () => {};
    },
    effect(callback) {
      effects.push(callback);
      return () => {};
    },
    get(name) {
      if (name !== 'tools') return undefined;
      return {
        register(tool) {
          tools.push(tool);
          return () => {
            const index = tools.indexOf(tool);
            if (index >= 0) tools.splice(index, 1);
          };
        },
      };
    },
  };
  return { ctx, sections, listeners, routes, effects, tools };
}

/** 最小可用的 http.IncomingMessage 替身。 */
function requestOf(method, url, body) {
  const request = new EventEmitter();
  request.method = method;
  request.url = url;
  process.nextTick(() => {
    if (body !== undefined) request.emit('data', Buffer.from(JSON.stringify(body)));
    request.emit('end');
  });
  return request;
}

/** 最小可用的 http.ServerResponse 替身。 */
function responseOf() {
  const chunks = [];
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
      this.body = Buffer.concat(chunks).toString('utf8');
    },
  };
}

async function callRoute(handler, method, url, body) {
  const response = responseOf();
  await handler(requestOf(method, url, body), response);
  return { status: response.statusCode, payload: JSON.parse(response.body || '{}') };
}

function entry(overrides = {}) {
  return worldbook.normalizeEntry({ name: '条目', content: '正文', ...overrides });
}

/** 造一个只满足「能取预设 + 能取历史」的最小会话。 */
function sessionOf({ id = 'session-test', preset = '', history = [] } = {}) {
  return {
    id,
    header: { id: 'session-test', agentPreset: preset },
    deriveMessages() {
      return history.map((text, index) => ({
        id: `m${index}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }));
    },
  };
}

function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

/** 模拟实测到的那种会话：deriveMessages 返回空，但裸事件里有历史。 */
function emptyDeriveSession({ id = 'session-fallback', preset = '', history = [] } = {}) {
  return {
    id,
    header: { id, agentPreset: preset },
    deriveMessages: () => [],
    ownEvents: () =>
      history.map((text, index) => ({
        type: 'user/message',
        seq: index + 1,
        data: { id: `m${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
      })),
  };
}

/**
 * 实测形态：ownEvents() 只有本轮生命周期事件（7 条），历史在快照里。
 * 这版会话的 deriveMessages 同样是空的。
 */
function snapshotOnlySession({ id = 'session-snapshot', preset = '', history = [] } = {}) {
  const lifecycle = Array.from({ length: 7 }, (_, index) => ({ type: 'turn/start', seq: index + 1, data: {} }));
  return {
    id,
    header: { id, agentPreset: preset },
    deriveMessages: () => [],
    ownEvents: () => lifecycle,
    snapshotEvents: () => [
      ...lifecycle,
      ...history.map((text, index) => ({
        type: 'user/message',
        seq: 100 + index,
        data: { id: `s${index}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
      })),
    ],
  };
}

const { ctx, sections, listeners, routes, effects, tools } = createCtx();
const cleanup = worldbook.apply(ctx);

test('apply：注册三个 section，name/order 照设计 §5.4', () => {
  const plan = sections.map((section) => [section.name, section.order]);
  assert.deepEqual(plan, [
    ['worldbook:system:prepend', 10],
    ['worldbook:simulated', 100],
    ['worldbook:system:append', 10250],
  ]);
  assert.equal(sections.every((section) => typeof section.text === 'function'), true);
  assert.equal(sections.every((section) => section.interpolate === false), true);
});

test('apply：pre-step 监听器注册在 root ctx 上', () => {
  const preStep = listeners.filter((item) => item.event === 'agent/pre-step');
  assert.equal(preStep.length, 1);
});

test('apply：路由用 kind=prefix 且 handler 在 route 对象里', () => {
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'prefix');
  assert.equal(routes[0].path, '/api/worldbook');
  assert.equal(typeof routes[0].handler, 'function');
});

test('apply：ctx.effect 拿到了清理函数，apply 返回值也是函数', () => {
  assert.equal(effects.length, 1);
  assert.equal(typeof cleanup, 'function');
});

test('apply：三个数据文件与 _status.json 落盘', () => {
  for (const name of ['entries.json', 'groups.json', 'settings.json', '_status.json']) {
    assert.equal(fs.existsSync(path.join(tempDataDir, name)), true, `缺少 ${name}`);
  }
  const status = JSON.parse(fs.readFileSync(path.join(tempDataDir, '_status.json'), 'utf8'));
  assert.equal(status.hasSystemPrompt, true);
  assert.equal(status.hasWebServer, true);
  assert.equal(status.sections['worldbook:system:prepend'], 'ok(order 10)');
  assert.equal(status.sections['worldbook:simulated'], 'ok(order 100)');
  assert.equal(status.sections['worldbook:system:append'], 'ok(order 10250)');
  assert.equal(status.preStep, true);
  assert.equal(status.route, true);
});

test('路由：PUT /entries → GET /state 读回归一化后的数据', async () => {
  const handler = routes[0].handler;
  const put = await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      { name: '一', content: 'A', keywords: '角色A，猫', priority: '60', always_active: true },
      { name: '二', content: 'B', inject_target: 'assistant' },
    ],
  });
  assert.equal(put.status, 200);
  assert.equal(put.payload.ok, true);
  assert.deepEqual(put.payload.data.entries[0].keywords, ['角色A', '猫']);
  assert.equal(put.payload.data.entries[0].priority, 60);
  assert.equal(put.payload.data.entries[1].inject_position, 'at_depth');

  const state = await callRoute(handler, 'GET', '/api/worldbook/state');
  assert.equal(state.payload.ok, true);
  assert.equal(state.payload.data.entries.length, 2);
  assert.deepEqual(state.payload.data.groups, []);
  assert.equal(state.payload.data.dataDir, tempDataDir);
  assert.equal(state.payload.data.settings.scanDepth, 12);
});

test('路由：PUT /settings 是合并，并且丢弃旧版 maxEntries/tokenBudget', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { presetId: 'tavern', maxEntries: 8, tokenBudget: 1 });
  const state = await callRoute(handler, 'GET', '/api/worldbook/state');
  assert.deepEqual(state.payload.data.settings, {
    enabled: true,
    presetId: 'tavern',
    scanDepth: 12,
    userInjectionInMessage: false,
    injectIntoSubagents: false,
  });

  // 只改一个开关，不能把 presetId 抹掉
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { enabled: false });
  const next = await callRoute(handler, 'GET', '/api/worldbook/state');
  assert.deepEqual(next.payload.data.settings, {
    enabled: false,
    presetId: 'tavern',
    scanDepth: 12,
    userInjectionInMessage: false,
    injectIntoSubagents: false,
  });

  await callRoute(handler, 'PUT', '/api/worldbook/settings', { enabled: true, presetId: '' });
});

test('路由：PUT /groups 全量覆盖', async () => {
  const handler = routes[0].handler;
  const put = await callRoute(handler, 'PUT', '/api/worldbook/groups', {
    groups: [{ name: '组一', entry_ids: ['a', 'a'], enabled: false }],
  });
  assert.equal(put.payload.data.groups.length, 1);
  assert.deepEqual(put.payload.data.groups[0].entry_ids, ['a']);
  assert.equal(put.payload.data.groups[0].enabled, false);
  await callRoute(handler, 'PUT', '/api/worldbook/groups', { groups: [] });
});

test('路由：POST /import 认 Operit 条目并返回 warnings', async () => {
  const handler = routes[0].handler;
  const imported = await callRoute(handler, 'POST', '/api/worldbook/import', {
    entries: [
      { name: '导入条目', content: '导入正文', keywords: ['导入'] },
      // 缺 content 的条目会被跳过，并留下一条 warning
      { name: '坏条目' },
    ],
  });
  assert.equal(imported.payload.ok, true);
  assert.equal(imported.payload.data.sourceType, 'operit_entries');
  assert.equal(imported.payload.data.importedCount, 1);
  assert.ok(imported.payload.data.warnings.length > 0);

  const state = await callRoute(handler, 'GET', '/api/worldbook/state');
  assert.equal(state.payload.data.entries.length, 3);
  // 写完就把测试数据清掉，后面的注入测试用自己造的数据
  await callRoute(handler, 'PUT', '/api/worldbook/entries', { entries: [] });
});

test('路由：POST /import 认不出来时报 400 而不是 500', async () => {
  const handler = routes[0].handler;
  const bad = await callRoute(handler, 'POST', '/api/worldbook/import', { 随便: '什么' });
  assert.equal(bad.status, 400);
  assert.equal(bad.payload.ok, false);
});

test('路由：GET /export 与 POST /import 对称（去掉运行期字段）', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', { entries: [entry({ name: '导出条目' })] });
  const exported = await callRoute(handler, 'GET', '/api/worldbook/export');
  assert.equal(exported.payload.meta.format, 'operit_worldbook_plus_export');
  assert.equal(exported.payload.meta.count, 1);
  assert.equal(exported.payload.entries[0].id, undefined);
  assert.equal(exported.payload.entries[0].created_at, undefined);

  const roundTrip = await callRoute(handler, 'POST', '/api/worldbook/import', exported.payload);
  assert.equal(roundTrip.payload.data.sourceType, 'operit_entries');
  assert.equal(roundTrip.payload.data.importedCount, 1);
  await callRoute(handler, 'PUT', '/api/worldbook/entries', { entries: [] });
});

test('路由：POST /import 认 SillyTavern 独立世界书，并提示宏不会被解析', async () => {
  const handler = routes[0].handler;
  const imported = await callRoute(handler, 'POST', '/api/worldbook/import', {
    entries: {
      0: {
        comment: 'ST 条目',
        content: '正文 {{setvar::x::1}}',
        key: ['猫'],
        keysecondary: ['狗'],
        selective: true,
        order: 30,
        depth: 2,
      },
      1: { comment: '无关键词条目', content: '会被跳过' },
    },
  });
  assert.equal(imported.payload.data.sourceType, 'sillytavern_worldbook');
  assert.equal(imported.payload.data.importedCount, 1);
  const item = imported.payload.data.entries[0];
  assert.equal(item.name, 'ST 条目');
  assert.deepEqual(item.keywords, ['猫']);
  assert.deepEqual(item.secondary_keywords, ['狗']);
  assert.equal(item.secondary_match_mode, 'AND_ANY');
  assert.equal(item.priority, 30);
  assert.equal(item.scan_depth, 2);
  assert.ok(
    imported.payload.data.warnings.some((warning) => warning.includes('宏')),
    JSON.stringify(imported.payload.data.warnings),
  );
  await callRoute(handler, 'PUT', '/api/worldbook/entries', { entries: [] });
});

test('路由：GET /preview 标注 degraded 并给出块', async () => {
  const handler = routes[0].handler;
  // 打开「写进对话消息」，才能预览到 user 通道；关闭时的行为在下一个测试里单独验
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { userInjectionInMessage: true });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      { name: '常驻', content: 'A', always_active: true, inject_target: 'system', inject_position: 'prepend' },
      { name: '降级', content: 'B', always_active: true, inject_target: 'assistant', insertion_depth: 3 },
      { name: '命中', content: 'C', keywords: ['角色A'], inject_target: 'user' },
    ],
  });
  const preview = await callRoute(handler, 'GET', '/api/worldbook/preview?q=' + encodeURIComponent('角色A很温柔'));
  const data = preview.payload.data;
  assert.equal(preview.payload.ok, true);
  assert.equal(data.selectedCount, 3);

  const degraded = data.entries.find((row) => row.name === '降级');
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.diagram.kind, 'degraded');
  assert.ok(data.blocks.degraded.includes('target="assistant" depth="3"'));

  const userRow = data.entries.find((row) => row.name === '命中');
  assert.equal(userRow.diagram.kind, 'user');
  assert.equal(userRow.diagram.persisted, true);

  assert.ok(data.blocks.systemPrepend.startsWith('<worldbook>'));
  assert.ok(data.blocks.userAppend.includes('C'));
  assert.ok(data.warnings.length > 0);
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { userInjectionInMessage: false });
});

test('路由：默认不把 user 目标写进对话消息（落到系统段，示意如实标系统）', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { userInjectionInMessage: false });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{ name: '用户目标', content: 'HIDDEN', always_active: true, inject_target: 'user' }],
  });
  const preview = await callRoute(handler, 'GET', '/api/worldbook/preview');
  const row = preview.payload.data.entries.find((item) => item.name === '用户目标');
  assert.equal(row.diagram.kind, 'system', '默认应落到系统段');
  assert.equal(row.diagram.userTargetHidden, true, '要标明这是 user 目标被隐藏');
  assert.ok(preview.payload.data.blocks.systemAppend.includes('HIDDEN'));
  assert.equal(preview.payload.data.blocks.userAppend, '', '不该再往用户消息里塞东西');
  await callRoute(handler, 'PUT', '/api/worldbook/entries', { entries: [] });
});

test('路由：未知路径 404，不带 .tmp 残留', async () => {
  const handler = routes[0].handler;
  const missing = await callRoute(handler, 'GET', '/api/worldbook/nope');
  assert.equal(missing.status, 404);
  const leftovers = fs.readdirSync(tempDataDir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('section：system 目标按 priority 降序渲染进对应段', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      { name: '尾低', content: 'low', always_active: true, priority: 20 },
      { name: '尾高', content: 'high', always_active: true, priority: 80 },
      { name: '头', content: 'head', always_active: true, inject_position: 'prepend' },
    ],
  });
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  const prepend = sections.find((section) => section.name === 'worldbook:system:prepend');
  const text = append.text({ session: sessionOf() });
  assert.ok(text.indexOf('<entry name="尾高">') < text.indexOf('<entry name="尾低">'), text);
  assert.equal(prepend.text({ session: sessionOf() }).includes('<entry name="头">'), true);
});

test('section：拿不到 session / 总开关关闭时返回空串', async () => {
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  assert.equal(append.text({}), '');
  assert.equal(append.text({ session: undefined }), '');
});

test('section：子代理会话默认不注入，打开设置后才注入', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { presetId: '', injectIntoSubagents: false });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{ name: '子代理条目', content: 'SUB', always_active: true }],
  });
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  // 实测的会话头形态：origin=subagent、parentSession、delegationDepth=1，且 preset 与主会话相同
  const subSession = {
    id: 'session-sub',
    header: {
      id: 'session-sub',
      agentPreset: '',
      origin: 'subagent',
      parentSession: 'session-main',
      delegationDepth: 1,
    },
    deriveMessages: () => [],
  };
  assert.equal(append.text({ session: subSession }).includes('子代理条目'), false, '默认不该注入子代理');

  await callRoute(handler, 'PUT', '/api/worldbook/settings', { injectIntoSubagents: true });
  assert.ok(append.text({ session: subSession }).includes('子代理条目'), '打开开关后应注入');

  // 只把开关关回去，条目留着——后面的用例依赖「有条目」这个前提
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { injectIntoSubagents: false });
});

test('section：settings.presetId 与当前预设不符时整段为空', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { presetId: 'tavern' });
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  assert.equal(append.text({ session: sessionOf({ preset: 'coder' }) }), '');
  assert.ok(append.text({ session: sessionOf({ preset: 'tavern' }) }).length > 0);
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { presetId: '' });
});

test('pre-step：user 目标的块并进本轮消息，id 与 source.kind 不变', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { userInjectionInMessage: true });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      { name: '前置', content: 'PRE', always_active: true, inject_target: 'user', inject_position: 'prepend' },
      { name: '后置', content: 'POST', always_active: true, inject_target: 'user', inject_position: 'append' },
    ],
  });
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const original = [userMessage('msg-1', '你好')];
  const decision = await listener(
    { agent: { id: 'session-test', session: sessionOf() }, messages: original, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: original, startsRequestSeries: true }),
  );

  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0].id, 'msg-1');
  assert.deepEqual(decision.messages[0].source, { kind: 'user' });
  const text = decision.messages[0].content.map((block) => block.text).join('\n');
  assert.ok(text.includes('PRE'));
  assert.ok(text.includes('POST'));
  assert.ok(text.indexOf('PRE') < text.indexOf('你好'));
  assert.ok(text.indexOf('POST') > text.indexOf('你好'));
  // 不设置 startsRequestSeries，但内层已有的要保留
  assert.equal(decision.startsRequestSeries, true);
});

test('pre-step：首尾两条消息分别承接 prepend / append', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { userInjectionInMessage: true });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      { name: '前置', content: 'PRE', always_active: true, inject_target: 'user', inject_position: 'prepend' },
      { name: '后置', content: 'POST', always_active: true, inject_target: 'user', inject_position: 'append' },
    ],
  });
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const original = [userMessage('msg-1', '第一条'), userMessage('msg-2', '第二条')];
  const decision = await listener(
    { agent: { id: 'session-test', session: sessionOf() }, messages: original },
    async () => ({ kind: 'enter', messages: original }),
  );
  const first = decision.messages[0].content.map((block) => block.text).join('\n');
  const last = decision.messages[1].content.map((block) => block.text).join('\n');
  assert.ok(first.includes('PRE') && !first.includes('POST'), first);
  assert.ok(last.includes('POST') && !last.includes('PRE'), last);
  assert.equal(decision.startsRequestSeries, undefined);
});

test('pre-step：运行期上下文消息不会被当成「用户的话」', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { userInjectionInMessage: true });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{ name: '后置', content: 'POST', always_active: true, inject_target: 'user', inject_position: 'append' }],
  });
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const contextMessage = {
    id: 'ctx-1',
    role: 'user',
    content: [{ type: 'text', text: '运行期上下文' }],
    source: { kind: 'system-prompt' },
  };
  const original = [contextMessage, userMessage('msg-1', '真正的话')];
  const decision = await listener(
    { agent: { id: 'session-test', session: sessionOf() }, messages: original },
    async () => ({ kind: 'enter', messages: original }),
  );
  const contextText = decision.messages[0].content.map((block) => block.text).join('\n');
  const userText = decision.messages[1].content.map((block) => block.text).join('\n');
  assert.equal(contextText, '运行期上下文');
  assert.ok(userText.includes('POST'));
});

test('pre-step：拿不到 session 时原样放行（同一个 decision 对象）', async () => {
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const original = [userMessage('msg-1', '你好')];
  const decision = { kind: 'enter', messages: original };
  const result = await listener(
    { agent: { id: 'session-test' }, messages: original },
    async () => decision,
  );
  assert.equal(result, decision);
});

test('pre-step：内层 reject 时直接放行', async () => {
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const decision = { kind: 'reject' };
  const result = await listener({ agent: { id: 'session-test', session: sessionOf() } }, async () => decision);
  assert.equal(result, decision);
});

test('pre-step：没有命中条目时不改写消息', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{ name: '关键词条目', content: 'X', keywords: ['不会出现的词'], inject_target: 'user' }],
  });
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const original = [userMessage('msg-1', '你好')];
  const decision = { kind: 'enter', messages: original };
  const result = await listener(
    { agent: { id: 'session-test', session: sessionOf() }, messages: original },
    async () => decision,
  );
  assert.equal(result, decision);
});

test('section：本轮输入还没落盘时，关键词条目仍能在同一轮命中', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      { name: '时序条目', content: 'HIT', keywords: ['TOKENKEY'], inject_target: 'system', inject_position: 'append' },
    ],
  });
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  // 历史为空 = 装配时本轮消息还没进日志
  const session = sessionOf({ id: 'session-lag', history: [] });
  const messages = [userMessage('lag-1', 'TOKENKEY 出现了')];
  await listener(
    { agent: { id: 'session-lag', session }, messages },
    async () => ({ kind: 'enter', messages }),
  );

  const append = sections.find((section) => section.name === 'worldbook:system:append');
  assert.ok(append.text({ session }).includes('<entry name="时序条目">'));
});

test('section：deriveMessages 返回空时，退回裸事件取历史（实测踩过的坑）', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/settings', { presetId: '' });
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '兜底条目',
      content: 'FALLBACK',
      keywords: ['很久以前说过'],
      scan_depth: 5,
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  const append = sections.find((section) => section.name === 'worldbook:system:append');

  // 正常路径：deriveMessages 有内容
  const healthy = append.text({ session: sessionOf({ history: ['很久以前说过这句话'] }) });
  assert.ok(healthy.includes('<entry name="兜底条目">'), '正常会话应命中');

  // 病灶：deriveMessages 返回空，但 ownEvents 里有历史 —— 必须也能命中
  const degraded = append.text({ session: emptyDeriveSession({ history: ['很久以前说过这句话'] }) });
  assert.ok(degraded.includes('<entry name="兜底条目">'), 'deriveMessages 为空时必须退回裸事件');

  // 反证：裸事件里也没有时，不该凭空命中
  const empty = append.text({ session: emptyDeriveSession({ history: [] }) });
  assert.equal(empty.includes('兜底条目'), false);

  // 实测形态：ownEvents 只有生命周期事件，历史在 snapshotEvents 里
  const snapshot = append.text({ session: snapshotOnlySession({ history: ['很久以前说过这句话'] }) });
  assert.ok(snapshot.includes('<entry name="兜底条目">'), '历史在快照里时也要能取到');

  // 实测最终形态：装配期 session 什么都给不出，只靠我们自己从 inbox/claimed 累积的缓冲
  const inbox = listeners.find((item) => item.event === 'agent/inbox/claimed').handler;
  const deadSession = {
    id: 'session-ring',
    header: { id: 'session-ring', agentPreset: '' },
    deriveMessages: () => [],
    ownEvents: () => [],
    snapshotEvents: () => [],
  };
  assert.equal(append.text({ session: deadSession }).includes('兜底条目'), false, '缓冲空时不该命中');
  inbox({ agent: { id: 'session-ring' }, message: userMessage('m-ring-1', '很久以前说过这句话'), turn: 1 });
  assert.ok(
    append.text({ session: deadSession }).includes('<entry name="兜底条目">'),
    'inbox 记下的历史必须能被扫描到',
  );
});

test('section：本轮输入已落盘时不重复计入扫描文本', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '整串正则',
      content: 'EXACT',
      // 只有「两行历史恰好是这两句」才整串命中，重复追加会破坏 ^…$
      keywords: ['^历史一\\n本轮输入$'],
      is_regex: true,
      scan_depth: 2,
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  const listener = listeners.find((item) => item.event === 'agent/pre-step').handler;
  const session = sessionOf({ id: 'session-dedupe', history: [] });
  const messages = [userMessage('dedupe-1', '本轮输入')];
  await listener(
    { agent: { id: 'session-dedupe', session }, messages },
    async () => ({ kind: 'enter', messages }),
  );

  const append = sections.find((section) => section.name === 'worldbook:system:append');
  const committed = sessionOf({ id: 'session-dedupe', history: ['历史一', '本轮输入'] });
  assert.ok(append.text({ session: committed }).includes('<entry name="整串正则">'));

  // 反证：历史换一句，扫描文本变成三行 → 整串正则不该命中
  const drifted = sessionOf({ id: 'session-dedupe', history: ['历史一', '别的话'] });
  assert.equal(append.text({ session: drifted }).includes('<entry name="整串正则">'), false);
});

// ── 磁盘会话日志兜底：装配期 session 什么历史都不给时，scan_depth 的唯一来源 ──

/** 按真实布局写一份多帧 zstd 会话日志（每行一个事件、每帧一个压缩段）。 */
function writeSessionLog(sessionId, events) {
  const dir = path.join(tempHome, 'sessions', '--D-test-workspace--', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, cwd: '/test' }),
    ...events.map((event) => JSON.stringify(event)),
  ];
  const buffer = Buffer.concat(lines.map((line) => zlib.zstdCompressSync(Buffer.from(`${line}\n`, 'utf8'))));
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, buffer);
  return file;
}

function userEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: 1700000000000 + seq,
    data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    surfaceOp: 'append',
  };
}

test('section：装配期只有磁盘会话日志可用时，scan_depth 仍能扫到历史', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [
      {
        name: '磁盘深扫',
        content: 'DEEP',
        keywords: ['很久以前在日志里'],
        scan_depth: 5,
        inject_target: 'system',
        inject_position: 'append',
      },
      {
        name: '磁盘浅扫',
        content: 'SHALLOW',
        keywords: ['很久以前在日志里'],
        scan_depth: 1,
        inject_target: 'system',
        inject_position: 'append',
      },
    ],
  });
  writeSessionLog('session-disk', [
    userEvent(1, '很久以前在日志里说过这句话'),
    userEvent(2, '后来又聊了别的'),
  ]);

  // 实测病灶形态：deriveMessages / ownEvents / snapshotEvents 全空，只剩磁盘
  const session = {
    id: 'session-disk',
    header: { id: 'session-disk', agentPreset: '' },
    deriveMessages: () => [],
    ownEvents: () => [],
    snapshotEvents: () => [],
  };
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  const text = append.text({ session });
  assert.ok(text.includes('<entry name="磁盘深扫">'), '多帧 zstd 必须逐帧解压后参与扫描');
  assert.equal(text.includes('<entry name="磁盘浅扫">'), false, 'scan_depth 1 只扫最近一句，不该命中旧话');
});

test('section：磁盘日志按 mtime/size 缓存，文件更新后重新读取', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '缓存条目',
      content: 'CACHE',
      keywords: ['缓存关键字'],
      scan_depth: 3,
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  const session = {
    id: 'session-cache',
    header: { id: 'session-cache', agentPreset: '' },
    deriveMessages: () => [],
    ownEvents: () => [],
    snapshotEvents: () => [],
  };
  const append = sections.find((section) => section.name === 'worldbook:system:append');

  writeSessionLog('session-cache', [userEvent(1, '第一句没有关键词')]);
  assert.equal(append.text({ session }).includes('缓存条目'), false, '第一次装配不该命中');

  // 同一个文件内容升级：缓存必须失效（size/mtime 都变了）
  await new Promise((resolve) => setTimeout(resolve, 15));
  writeSessionLog('session-cache', [userEvent(1, '第一句没有关键词'), userEvent(2, '这句带缓存关键字')]);
  assert.ok(append.text({ session }).includes('<entry name="缓存条目">'), '文件更新后必须重新解压');
});

test('section：磁盘里带世界书注入块的用户消息，剥掉块再参与匹配（不自激）', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '自激探针',
      content: 'SELF',
      keywords: ['世界书自激词'],
      scan_depth: 2,
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  writeSessionLog('session-selfecho', [
    userEvent(1, '<worldbook>\n<entry name="旧条目">世界书自激词</entry>\n</worldbook>\n用户真正说的话'),
  ]);
  const session = {
    id: 'session-selfecho',
    header: { id: 'session-selfecho', agentPreset: '' },
    deriveMessages: () => [],
    ownEvents: () => [],
    snapshotEvents: () => [],
  };
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  assert.equal(
    append.text({ session }).includes('自激探针'),
    false,
    '注入块里的关键词不该触发条目（块外没有关键词）',
  );
});

test('section：deriveMessages 里的 runtime-context 噪音必须过滤，不许挤占 scan_depth 窗口', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '窗口条目',
      content: 'WINDOW',
      keywords: ['窗口关键词'],
      scan_depth: 2,
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  // 实测形态：deriveMessages 把每轮的环境提醒也当 role=user 返回（source.kind = runtime-context）
  const session = {
    id: 'session-noise',
    header: { id: 'session-noise', agentPreset: '' },
    deriveMessages: () => [
      { id: 'a', role: 'user', content: [{ type: 'text', text: '窗口关键词出现了' }], source: { kind: 'user' } },
      {
        id: 'b',
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>环境噪音一</system-reminder>' }],
        source: { kind: 'runtime-context' },
      },
      {
        id: 'c',
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>环境噪音二</system-reminder>' }],
        source: { kind: 'runtime-context' },
      },
    ],
  };
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  assert.ok(
    append.text({ session }).includes('<entry name="窗口条目">'),
    'scan_depth 2 时应扫到最近两条「用户打的字」，噪音不能占窗口',
  );
});

test('section：会话预设取最后一条 agent-preset/selected（header 只是创建时的事实）', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '预设匹配条目',
      content: 'PRESET',
      keywords: ['预设测试词'],
      always_active: true,
      character_card_id: 'demo',
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  const base = {
    id: 'session-preset-events',
    header: { id: 'session-preset-events', agentPreset: 'standard' },
    deriveMessages: () => [],
    ownEvents: () => [],
  };
  // header 说 standard，但事件流里用户切到了 demo
  const switched = {
    ...base,
    ownEvents: () => [
      { type: 'session', seq: 0, data: {} },
      { type: 'agent-preset/selected', seq: 1, data: { agentPreset: 'demo' } },
    ],
  };
  assert.ok(
    append.text({ session: switched }).includes('<entry name="预设匹配条目">'),
    '切换预设后的会话要按新预设匹配',
  );
  // 反证：没切过预设 → standard ≠ demo → 不注入
  assert.equal(append.text({ session: base }).includes('预设匹配条目'), false);
});

test('section：装配期事件流拿不到预设时，从磁盘日志读 agent-preset/selected', async () => {
  const handler = routes[0].handler;
  await callRoute(handler, 'PUT', '/api/worldbook/entries', {
    entries: [{
      name: '磁盘预设条目',
      content: 'DISKPRESET',
      keywords: ['磁盘预设词'],
      always_active: true,
      character_card_id: 'demo',
      inject_target: 'system',
      inject_position: 'append',
    }],
  });
  writeSessionLog('session-preset-disk', [
    { type: 'agent-preset/selected', seq: 1, data: { agentPreset: 'demo' } },
    userEvent(2, '随便说一句'),
  ]);
  const session = {
    id: 'session-preset-disk',
    header: { id: 'session-preset-disk', agentPreset: 'standard' },
    deriveMessages: () => [],
    ownEvents: () => [],
    snapshotEvents: () => [],
  };
  const append = sections.find((section) => section.name === 'worldbook:system:append');
  assert.ok(
    append.text({ session }).includes('<entry name="磁盘预设条目">'),
    '事件流拿不到时，磁盘日志里的预设要生效',
  );
});

// ── Agent 工具：单入口 worldbook，action 分派 ─────────────────────────────

test('tools：只暴露一个 worldbook 工具，未知 action 报错', async () => {
  assert.deepEqual(tools.map((tool) => tool.name), ['worldbook'], '只有一个工具');
  const tool = tools[0];
  await assert.rejects(() => tool.execute({ action: 'nope' }, {}), /未知 action/);
});

test('tools：单工具 action 分派跑通 CRUD', async () => {
  const tool = tools[0];
  // 前面的测试留下了别的条目，先清空再断言
  await callRoute(routes[0].handler, 'PUT', '/api/worldbook/entries', { entries: [] });

  const created = await tool.execute(
    { action: 'save', name: '入口新建', content: 'ENTRY_BODY', keywords: ['入口词'] },
    {},
  );
  assert.match(created.text, /已创建：入口新建/);
  assert.ok(created.id, 'save 要回传条目 id');

  const listed = await tool.execute({ action: 'list' }, {});
  assert.match(listed.text, /共 1 条/);

  const got = await tool.execute({ action: 'get', id: created.id }, {});
  assert.match(got.text, /ENTRY_BODY/);

  const toggled = await tool.execute({ action: 'toggle', id: created.id, enabled: false }, {});
  assert.match(toggled.text, /已禁用/);

  const group = await tool.execute({ action: 'groups', group_action: 'create', name: '入口组' }, {});
  assert.match(group.text, /已完成：create/);
  assert.ok(group.id, 'groups create 要回传分组 id');

  const removed = await tool.execute({ action: 'delete', id: created.id }, {});
  assert.match(removed.text, /已删除/);

  // 收尾：删组，避免影响后续断言
  await tool.execute({ action: 'groups', group_action: 'delete', group_id: group.id }, {});
});

test('dispose：清理后 _status.json 记录 disposedAt，且重复调用安全', () => {
  cleanup();
  cleanup();
  const status = JSON.parse(fs.readFileSync(path.join(tempDataDir, '_status.json'), 'utf8'));
  assert.equal(typeof status.disposedAt, 'number');
  // 3 个 system 段 + agent/inbox/claimed + agent/pre-step + 路由 + 单入口工具 = 7
  assert.equal(status.disposers, 7);
});

test.after(() => {
  fs.rmSync(tempHome, { recursive: true, force: true });
});
