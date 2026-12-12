/**
 * Client 半的集成冒烟（没有浏览器、也没有 jsdom，所以这里自带一个 ~140 行的极简 hook 运行时）：
 *
 *   mount(WorldbookPanel) → 真跑 useEffect → 等 await 的 fetch 回来 → 再渲染
 *   → 真的点按钮 / 改输入 → 真的发 PUT → 断言请求体和界面文案。
 *
 * 覆盖「纯逻辑测不到、又没有浏览器可点」的那一层：
 *   加载 → 列表/详情渲染、编辑累计脏计数、保存时三个资源各 PUT 一次、
 *   开关即时落盘只 PUT 一个资源、404 错误态、空数据空态、删除二次确认、分组徽标打开绑定弹窗。
 *
 * 跑法：node test/client-flow.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8');

// ── 浏览器环境替身 ─────────────────────────────────────────────────────────────
// setTimeout 只记账不触发：提示条自动消失对断言没意义，真跑定时器还会拖着进程不退出。
function makeWindowStub() {
  const stub = {
    __listeners: {},
    __timers: [],
    __timerId: 0,
    setTimeout(callback) {
      stub.__timers.push(callback);
      stub.__timerId += 1;
      return stub.__timerId;
    },
    clearTimeout() {},
    addEventListener(type, handler) {
      (stub.__listeners[type] || (stub.__listeners[type] = [])).push(handler);
    },
    removeEventListener(type, handler) {
      const list = stub.__listeners[type] || [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
  };
  return stub;
}

let definition = null;
const windowStub = makeWindowStub();
windowStub.__ModuleLoader__ = {
  load(def) {
    definition = def;
  },
};
// 模块顶层的 window 是 new Function 的形参：组件里的 window.setTimeout / addEventListener
// 都会解析到这一个对象，所以下面每个用例只需要重置它的监听器与定时器。
new Function('window', source)(windowStub);

// ── 极简 DOM 节点替身 ─────────────────────────────────────────────────────────
// React 会把 ref 赋成真实节点；这里补上同样的语义，否则 rootRef / inputRef 永远是 null。
// 影响面：⋯ 菜单的浮层定位（openMenuAt 读 rootRef.current.getBoundingClientRect）
// 和两个对话框的自动聚焦（读 inputRef.current.focus）——不补的话
// 「删除分组」这条路径在测试里根本打不开。只实现被测代码真正碰到的几个成员。
function makeFakeNode() {
  return {
    focus() {},
    select() {},
    remove() {},
    contains: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  };
}

// ── 极简 hook 运行时 ───────────────────────────────────────────────────────────
function createHarness() {
  const ReactImpl = {
    createElement(type, config, ...children) {
      const props = { ...(config || {}) };
      if (children.length === 1) props.children = children[0];
      else if (children.length > 1) props.children = children;
      return { type, props };
    },
  };

  const components = new Map(); // path -> { hooks: [] }
  let currentComponent = null;
  let cursor = 0;
  let dirty = false;
  let pendingEffects = [];
  let tree = null;
  let RootComponent = null;

  const sameDeps = (left, right) =>
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]));

  function slotOf(kind) {
    if (!currentComponent) throw new Error('hook 调用发生在组件之外');
    const index = cursor;
    cursor += 1;
    const slots = currentComponent.hooks;
    if (!slots[index]) slots[index] = { kind };
    return slots[index];
  }

  ReactImpl.useState = (initial) => {
    const slot = slotOf('state');
    if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial;
    return [
      slot.value,
      (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
        dirty = true;
      },
    ];
  };
  ReactImpl.useRef = (initial) => {
    const slot = slotOf('ref');
    if (!('value' in slot)) slot.value = { current: initial };
    return slot.value;
  };
  ReactImpl.useMemo = (factory, deps) => {
    const slot = slotOf('memo');
    if (!('deps' in slot) || !sameDeps(slot.deps, deps)) {
      slot.deps = deps;
      slot.value = factory();
    }
    return slot.value;
  };
  ReactImpl.useCallback = (fn, deps) => {
    const slot = slotOf('callback');
    if (!('deps' in slot) || !sameDeps(slot.deps, deps)) {
      slot.deps = deps;
      slot.value = fn;
    }
    return slot.value;
  };
  ReactImpl.useEffect = (create, deps) => {
    const slot = slotOf('effect');
    if (!('deps' in slot) || !sameDeps(slot.deps, deps)) {
      slot.deps = deps;
      pendingEffects.push({ slot, create });
    }
  };

  function renderNode(node, nodePath) {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (Array.isArray(node)) return node.flatMap((child, index) => renderNode(child, `${nodePath}[${index}]`));
    if (typeof node === 'string' || typeof node === 'number') return [{ text: String(node), path: nodePath }];
    if (typeof node.type === 'function') {
      if (!components.has(nodePath)) components.set(nodePath, { hooks: [] });
      const component = components.get(nodePath);
      const previousComponent = currentComponent;
      const previousCursor = cursor;
      currentComponent = component;
      cursor = 0;
      let output;
      try {
        output = node.type(node.props || {});
      } finally {
        currentComponent = previousComponent;
        cursor = previousCursor;
      }
      return renderNode(output, `${nodePath}>`);
    }
    const element = {
      tag: node.type,
      props: node.props || {},
      path: nodePath,
      children: renderNode((node.props || {}).children, nodePath),
    };
    const ref = element.props.ref;
    if (ref && typeof ref === 'object') ref.current = makeFakeNode();
    return [element];
  }

  function runEffects() {
    const effects = pendingEffects;
    pendingEffects = [];
    for (const effect of effects) {
      if (effect.slot.cleanup) {
        try {
          effect.slot.cleanup();
        } catch {
          /* 清理失败不影响断言 */
        }
      }
      const cleanup = effect.create();
      effect.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function renderPass() {
    dirty = false;
    pendingEffects = [];
    tree = renderNode({ type: RootComponent, props: {} }, 'root');
    runEffects();
  }

  return {
    React: ReactImpl,
    mount(Component) {
      RootComponent = Component;
      components.clear();
      dirty = false;
      pendingEffects = [];
      renderPass();
      return tree;
    },
    get tree() {
      return tree;
    },
    async settle() {
      for (let round = 0; round < 12; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!dirty) return tree;
        renderPass();
      }
      throw new Error('渲染没有收敛（可能有 effect 每次渲染都 setState）');
    },
  };
}

// ── DOM 查询助手 ──────────────────────────────────────────────────────────────
function walk(nodes, visit) {
  for (const node of nodes) {
    visit(node);
    if (node.children) walk(node.children, visit);
  }
}

function textOf(nodes) {
  let out = '';
  walk(nodes, (node) => {
    if (node.text) out += node.text;
    if (node.tag === 'input' && node.props && node.props['aria-label']) out += ` ${node.props['aria-label']}`;
  });
  return out;
}

function findAll(nodes, predicate) {
  const out = [];
  walk(nodes, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

const classList = (node) => String((node.props && node.props.className) || '').split(/\s+/).filter(Boolean);
const byClass = (nodes, cls) => findAll(nodes, (node) => classList(node).includes(cls));

function fire(node, handler, event) {
  assert.equal(typeof node.props[handler], 'function', `节点上没有 ${handler} 处理器`);
  node.props[handler](event);
}

// ── 接口替身 ─────────────────────────────────────────────────────────────────
let requests = [];
let routes = {};

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  };
}

globalThis.fetch = async (url, init = {}) => {
  const method = String(init.method || 'GET').toUpperCase();
  const routePath = String(url).replace('/api/worldbook', '');
  const body = init.body ? JSON.parse(init.body) : null;
  requests.push({ method, path: routePath, body });
  const handler = routes[`${method} ${routePath}`];
  if (!handler) return jsonResponse({ ok: false, error: `未登记的接口：${method} ${routePath}` }, 404);
  const result = handler(body, init);
  return jsonResponse(result.payload, result.status == null ? 200 : result.status);
};

// ── 夹具 ─────────────────────────────────────────────────────────────────────
const presets = [
  { id: 'demo', name: 'Demo', description: '' },
  { id: 'demo-alt', name: '角色A', description: '' },
  { id: 'custom', name: 'Demo（副本）', description: '' },
];

function makeEntry(patch) {
  return {
    id: 'wb_1',
    name: '角色A的世界观',
    content: '雾海镇的雾一年有两百多天。',
    keywords: ['角色A', '雾海'],
    is_regex: false,
    case_sensitive: false,
    whole_word: false,
    always_active: true,
    enabled: true,
    priority: 80,
    scan_depth: 0,
    inject_target: 'system',
    inject_position: 'prepend',
    insertion_depth: 0,
    character_card_id: '',
    secondary_keywords: [],
    secondary_match_mode: 'NONE',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...patch,
  };
}

function makeGroup(patch) {
  return {
    id: 'wg_1',
    name: '世界观',
    entry_ids: ['wb_1', 'wb_2'],
    character_card_ids: ['demo'],
    enabled: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...patch,
  };
}

function stateFixture() {
  return {
    entries: [
      makeEntry(),
      makeEntry({ id: 'wb_2', name: '海边小镇', keywords: ['小镇'], content: '镇子沿着海岸线铺开。' }),
    ],
    groups: [makeGroup()],
    settings: { enabled: true, presetId: '', scanDepth: 12 },
    dataDir: 'C:\\Users\\test\\.dsh\\worldbook',
  };
}

function standardRoutes(state) {
  routes = {
    'GET /state': () => ({ payload: { ok: true, data: state } }),
    'GET /presets': () => ({ payload: { ok: true, data: { presets } } }),
    'PUT /entries': (body) => ({ payload: { ok: true, data: { entries: body.entries } } }),
    'PUT /groups': (body) => ({ payload: { ok: true, data: { groups: body.groups } } }),
    'PUT /settings': (body) => ({ payload: { ok: true, data: { settings: body.settings } } }),
  };
}

/** 每个用例开头重置：监听器/定时器/请求记录/组件树。 */
function freshMount() {
  windowStub.__listeners = {};
  windowStub.__timers = [];
  windowStub.__timerId = 0;
  requests = [];
  return createHarness();
}

function clientFor(harness) {
  return definition.factory((name) => {
    if (name === 'react') return harness.React;
    throw new Error(`客户端模块只允许 require('react')，实际：${name}`);
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// 用例
// ══════════════════════════════════════════════════════════════════════════════

test('集成：加载后渲染列表与详情，绑定预设是真下拉，脏计数为 0', async () => {
  standardRoutes(stateFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const text = textOf(harness.tree);
  assert.ok(!text.includes('世界书数据加载失败'), '不该进错误态');
  assert.equal(byClass(harness.tree, 'wb-row').length, 2, '两个条目都要画出来');
  assert.equal(byClass(harness.tree, 'wb-dirty').length, 0, '刚加载没有未保存');
  assert.match(text, /2 条/);
  assert.match(text, /角色A的世界观/);
  assert.match(text, /基础信息/, '默认选中第一条并渲染详情');

  const select = findAll(
    harness.tree,
    (node) => node.tag === 'select' && node.props['aria-label'] === '绑定预设',
  )[0];
  assert.ok(select, '绑定预设必须是下拉');
  assert.equal(select.props.disabled, false);
  const optionValues = findAll([select], (node) => node.tag === 'option').map((node) => node.props.value);
  assert.deepEqual(optionValues, ['', 'demo', 'demo-alt', 'custom'], '全局 + 宿主返回的三个预设');
  assert.equal(requests.filter((request) => request.path === '/presets').length, 1, '只请求一次预设');
});

test('集成：编辑累计脏计数，保存时条目/分组/设置各 PUT 一次', async () => {
  standardRoutes(stateFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const textarea = byClass(harness.tree, 'wb-textarea')[0];
  assert.ok(textarea, '详情里要有注入内容多行框');
  fire(textarea, 'onChange', { target: { value: '改过的正文' } });
  await harness.settle();

  assert.ok(textOf(harness.tree).includes('1 处未保存'), '编辑后脏计数应为 1');

  const saveButton = byClass(harness.tree, 'wb-btn--primary').find((node) => textOf([node]).includes('保存'));
  assert.ok(saveButton, '要有保存按钮');
  fire(saveButton, 'onClick', {});

  await new Promise((resolve) => setTimeout(resolve, 0));
  const putEntries = requests.filter((request) => request.method === 'PUT' && request.path === '/entries');
  const putGroups = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  const putSettings = requests.filter((request) => request.method === 'PUT' && request.path === '/settings');
  assert.equal(putEntries.length, 1, '条目 PUT 一次');
  assert.equal(putGroups.length, 1, '分组 PUT 一次');
  assert.equal(putSettings.length, 1, '设置 PUT 一次');
  assert.equal(putEntries[0].body.entries[0].content, '改过的正文', 'PUT 的正文就是编辑器里的内容');
  assert.equal(putSettings[0].body.enabled, true);

  await harness.settle();
  assert.ok(!textOf(harness.tree).includes('处未保存'), '保存成功后脏计数清零');
  assert.ok(textOf(harness.tree).includes('已保存'), '要有保存成功提示');
});

test('集成：条目开关即时落盘（只 PUT 条目），分组开关只 PUT 分组', async () => {
  standardRoutes(stateFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const enabledSwitch = findAll(
    harness.tree,
    (node) => node.tag === 'input' && node.props['aria-label'] === '启用条目',
  )[0];
  assert.ok(enabledSwitch, '详情头部要有启用开关');
  fire(enabledSwitch, 'onChange', { target: { checked: false } });
  await harness.settle();

  const entryPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/entries');
  assert.equal(entryPuts.length, 1, '条目开关要即时落盘');
  assert.equal(entryPuts[0].body.entries.find((entry) => entry.id === 'wb_1').enabled, false);
  assert.equal(
    requests.filter((request) => request.method === 'PUT' && request.path === '/settings').length,
    0,
    '开关不该顺手写设置',
  );
  assert.equal(
    requests.filter((request) => request.method === 'PUT' && request.path === '/groups').length,
    0,
    '条目开关不该写分组',
  );
  assert.ok(!textOf(harness.tree).includes('处未保存'), '即时落盘后不应留下未保存');

  requests = [];
  const groupSwitch = findAll(
    harness.tree,
    (node) => node.tag === 'input' && node.props['aria-label'] === '启用分组「世界观」',
  )[0];
  assert.ok(groupSwitch, '分组头要有开关');
  fire(groupSwitch, 'onChange', { target: { checked: false } });
  await harness.settle();

  const groupPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(groupPuts.length, 1, '分组开关即时落盘');
  assert.equal(groupPuts[0].body.groups[0].enabled, false);
  assert.equal(
    requests.filter((request) => request.method === 'PUT' && request.path === '/entries').length,
    0,
    '分组开关不该写条目',
  );
});

test('集成：state 404 → 可读错误态 + 重试按钮，不白屏', async () => {
  routes = {
    'GET /state': () => ({ payload: { ok: false, error: '未知接口：GET /api/worldbook/state' }, status: 404 }),
    'GET /presets': () => ({ payload: { ok: false, error: '未知接口' }, status: 404 }),
  };
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const text = textOf(harness.tree);
  assert.match(text, /世界书数据加载失败/);
  assert.match(text, /HTTP 404/);
  assert.match(text, /接口不存在|没加载/, '404 要提示宿主侧插件可能没加载');
  assert.equal(byClass(harness.tree, 'wb-errorbox').length, 1);
  const retry = byClass(harness.tree, 'wb-btn--primary').find((node) => textOf([node]).includes('重试'));
  assert.ok(retry, '错误态要能重试');
});

test('集成：只有空分组、没有条目时，分组必须画出来（不能掉进空态）', async () => {
  standardRoutes({
    entries: [],
    groups: [makeGroup({ id: 'wg_1', name: '世界观', entry_ids: [] })],
    settings: { enabled: true, presetId: '', scanDepth: 12 },
    dataDir: '',
  });
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const text = textOf(harness.tree);
  assert.equal(text.includes('还没有条目'), false, '有分组时不该显示空态');
  assert.ok(text.includes('世界观'), '空分组也要画出来，否则建完分组看不到');
  assert.equal(byClass(harness.tree, 'wb-group').length, 1);
});

test('集成：空数据 → 空态文案，不报错', async () => {
  standardRoutes({ entries: [], groups: [], settings: { enabled: true, presetId: '', scanDepth: 12 }, dataDir: '' });
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const text = textOf(harness.tree);
  assert.match(text, /还没有条目/);
  assert.ok(!text.includes('世界书数据加载失败'));
  assert.equal(byClass(harness.tree, 'wb-row').length, 0);
});

test('集成：删除条目要走二次确认浮层，确认后立即落盘并从列表消失', async () => {
  standardRoutes(stateFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const deleteButton = findAll(harness.tree, (node) => node.props && node.props['aria-label'] === '删除条目')[0];
  assert.ok(deleteButton);
  fire(deleteButton, 'onClick', {});
  await harness.settle();

  assert.equal(byClass(harness.tree, 'wb-overlay').length, 1, '删除必须弹确认浮层');
  assert.match(textOf(harness.tree), /不可撤销/);

  const confirm = findAll(
    harness.tree,
    (node) => node.tag === 'button' && textOf([node]).trim() === '删除',
  ).pop();
  assert.ok(confirm, '确认按钮要存在');
  fire(confirm, 'onClick', {});
  await harness.settle();

  assert.equal(byClass(harness.tree, 'wb-row').length, 1, '删掉一条后只剩一条');
  // 删除是一次完成态：条目与分组各 PUT 一次，而不是留成「未保存」
  const entryPuts = requests.filter((request) => request.path === '/entries' && request.method === 'PUT');
  const groupPuts = requests.filter((request) => request.path === '/groups' && request.method === 'PUT');
  assert.equal(entryPuts.length, 1, '删除应立即 PUT 条目');
  assert.equal(groupPuts.length, 1, '删除应立即 PUT 分组（摘掉 entry_ids）');
  assert.equal(entryPuts[0].body.entries.length, 1, 'PUT 的条目数组里已经没有被删的那条');
  assert.equal(
    groupPuts[0].body.groups.some((group) => group.entry_ids.includes('wb-1')),
    false,
    '分组里也要摘掉被删条目',
  );
  assert.equal(textOf(harness.tree).includes('处未保存'), false, '删除后不该留下脏计数');
  assert.equal(byClass(harness.tree, 'wb-overlay').length, 0, '确认后浮层关闭');
});

test('集成：分组徽标点开绑定弹窗；绑定失效的条目整行带警告', async () => {
  const state = stateFixture();
  state.entries[1].character_card_id = 'gone-preset';
  standardRoutes(state);
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const rows = byClass(harness.tree, 'wb-row');
  assert.equal(rows[1].props['data-binding'], 'stale', '失效绑定要标出来');
  assert.equal(byClass(harness.tree, 'wb-rowwarn').length, 1);

  const badge = byClass(harness.tree, 'wb-bind')[0];
  assert.equal(badge.props['data-state'], 'bound', '分组绑定了 demo');
  fire(badge, 'onClick', {});
  await harness.settle();

  const text = textOf(harness.tree);
  assert.match(text, /分组绑定 · 世界观/);
  const overlay = byClass(harness.tree, 'wb-overlay')[0];
  assert.ok(overlay, '绑定弹窗要画出来');
  assert.equal(
    findAll([overlay], (node) => node.tag === 'input' && node.props.type === 'checkbox').length,
    presets.length,
    '预设列表每项一个勾选框',
  );
});

// ══════════════════════════════════════════════════════════════════════════════
// 分组交互语言：组头一级入口（＋ 加条目 / ✎ 重命名）+ 详情页「所属分组」
//
// 这几个用例存在的理由：旧版所有组级动作都藏在 ⋯ 菜单里、并且依赖「当前选中哪条」，
// 于是「往组里加条目」变成了隐式两步操作。新交互要求动作一级可见且与选中项无关，
// 所以这里一律不先选中条目，直接点组头按钮。
// ══════════════════════════════════════════════════════════════════════════════

/** 比 stateFixture 多两组素材：一条在别的组、一条未分组——才测得出跨组移动和三种归属提示。 */
function groupingFixture() {
  const state = stateFixture();
  state.entries.push(makeEntry({ id: 'wb_3', name: '潮汐表', keywords: ['潮汐'], content: '涨落表。' }));
  state.entries.push(makeEntry({ id: 'wb_4', name: '灯塔守夜人', keywords: ['灯塔', '守夜'], content: '灯塔上只留一盏灯。' }));
  state.groups.push(makeGroup({ id: 'wg_2', name: '人物', entry_ids: ['wb_3'], character_card_ids: [] }));
  return state;
}

const buttonByAria = (nodes, label) =>
  findAll(nodes, (node) => node.tag === 'button' && node.props && node.props['aria-label'] === label);

test('集成：组头 ＋ 是一级入口，点开是「添加条目到「…」」选择器（含归属提示与搜索）', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const addButtons = buttonByAria(harness.tree, '向分组添加条目');
  assert.equal(addButtons.length, 2, '每个分组头都要有一级可见的 ＋（两个分组）');
  // 关键：此时没有任何「选中条目→组菜单」的前置动作，直接点 ＋ 就够
  fire(addButtons[0], 'onClick', {});
  await harness.settle();

  assert.equal(byClass(harness.tree, 'wb-overlay').length, 1, '＋ 要弹出选择器');
  const text = textOf(harness.tree);
  assert.match(text, /添加条目到「世界观」/);
  assert.match(text, /已在本组/, '组内既有条目要标出来');
  assert.match(text, /未分组/, '未分组条目要标出来');
  assert.match(text, /已在「人物」/, '在别的组的条目要说明会被移过来');

  // 排序：未分组 → 已在本组 → 已在其他组（真实数据几百条，混着排就没法用了）
  const rowText = byClass(harness.tree, 'wb-picker-row').map((row) => textOf([row]));
  assert.equal(rowText.length, 4, '四个条目都要列出来');
  assert.match(rowText[0], /灯塔守夜人/, '未分组的排最前');
  assert.match(rowText[1], /角色A的世界观/, '已在本组的次之');
  assert.match(rowText[2], /海边小镇/);
  assert.match(rowText[3], /潮汐表/, '已在其他组的排最后');

  // 搜索：空格分词全部命中（关键词里是「灯塔」「守夜」）
  const search = findAll(
    harness.tree,
    (node) => node.tag === 'input' && node.props['aria-label'] === '筛选条目',
  )[0];
  assert.ok(search, '选择器要有筛选框');
  fire(search, 'onChange', { target: { value: '灯塔 守夜' } });
  await harness.settle();
  const rows = byClass(harness.tree, 'wb-picker-row');
  assert.equal(rows.length, 1, '两个词都命中才留下');
  assert.match(textOf(rows), /灯塔守夜人/);
});

test('集成：选择器勾选一条 → 「加入 1 条」→ PUT 目标组 entry_ids（并摘出其它组）', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  fire(buttonByAria(harness.tree, '向分组添加条目')[0], 'onClick', {});
  await harness.settle();

  // 已在本组的两条：勾上但禁用，避免用户误以为能「再加一次」
  const memberBoxes = findAll(
    harness.tree,
    (node) =>
      node.tag === 'input' &&
      node.props.type === 'checkbox' &&
      ['角色A的世界观', '海边小镇'].includes(node.props['aria-label']),
  );
  assert.equal(memberBoxes.length, 2);
  for (const box of memberBoxes) {
    assert.equal(box.props.checked, true);
    assert.equal(box.props.disabled, true);
  }

  const submitIdle = findAll(
    harness.tree,
    (node) => node.tag === 'button' && textOf([node]).trim() === '加入 0 条',
  )[0];
  assert.ok(submitIdle, '没勾选时按钮显示「加入 0 条」');
  assert.equal(submitIdle.props.disabled, true, '没勾选不能提交');

  const targetBox = findAll(
    harness.tree,
    (node) => node.tag === 'input' && node.props.type === 'checkbox' && node.props['aria-label'] === '灯塔守夜人',
  )[0];
  assert.ok(targetBox, '未分组的那条要能勾');
  assert.equal(targetBox.props.checked, false);
  assert.equal(targetBox.props.disabled, false);
  fire(targetBox, 'onChange', { target: { checked: true } });
  await harness.settle();

  const submit = findAll(
    harness.tree,
    (node) => node.tag === 'button' && textOf([node]).trim() === '加入 1 条',
  )[0];
  assert.ok(submit, '勾一条后按钮文案变成「加入 1 条」');
  assert.equal(submit.props.disabled, false);
  fire(submit, 'onClick', {});
  await harness.settle();

  const groupPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(groupPuts.length, 1, '加条目要即时落盘，只 PUT 分组');
  const saved = groupPuts[0].body.groups;
  assert.ok(saved.find((group) => group.id === 'wg_1').entry_ids.includes('wb_4'), '目标组的 entry_ids 里要有它');
  assert.deepEqual(
    saved.find((group) => group.id === 'wg_2').entry_ids,
    ['wb_3'],
    '一条只属一组：别的组原样不动',
  );
  assert.equal(
    requests.filter((request) => request.method === 'PUT' && request.path === '/entries').length,
    0,
    '归属变更不该写条目',
  );
  assert.equal(byClass(harness.tree, 'wb-overlay').length, 0, '提交后弹窗关闭');
  assert.match(textOf(harness.tree), /已向「世界观」加入 1 条/);
  assert.equal(textOf(harness.tree).includes('处未保存'), false, '即时落盘后不留脏计数');
});

test('集成：组头 ✎ → 重命名弹窗；提交后 PUT /groups（名称已改）', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const renameButtons = buttonByAria(harness.tree, '重命名分组');
  assert.equal(renameButtons.length, 2, '每个分组头都要有一级可见的 ✎');
  fire(renameButtons[0], 'onClick', {});
  await harness.settle();

  assert.match(textOf(harness.tree), /重命名分组/, '要弹出重命名对话框');
  const input = findAll(
    harness.tree,
    (node) => node.tag === 'input' && node.props.value === '世界观',
  )[0];
  assert.ok(input, '输入框预填当前组名');
  fire(input, 'onChange', { target: { value: '世界观与地理' } });
  await harness.settle();

  const form = findAll(harness.tree, (node) => node.tag === 'form')[0];
  assert.ok(form, '重命名对话框是表单，回车也能提交');
  fire(form, 'onSubmit', { preventDefault() {} });
  await harness.settle();

  const groupPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(groupPuts.length, 1);
  assert.equal(groupPuts[0].body.groups.find((group) => group.id === 'wg_1').name, '世界观与地理');
  assert.match(textOf(harness.tree), /世界观与地理/, '列表里组名要跟着变');
  assert.equal(byClass(harness.tree, 'wb-overlay').length, 0);
});

test('集成：详情页「所属分组」下拉改归属 → 即时 PUT 分组；选「未分组」摘出所有组', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const select = findAll(
    harness.tree,
    (node) => node.tag === 'select' && node.props['aria-label'] === '所属分组',
  )[0];
  assert.ok(select, '基础信息里要有「所属分组」下拉');
  assert.equal(select.props.value, 'wg_1', '默认选中当前所属分组');
  const optionValues = findAll([select], (node) => node.tag === 'option').map((node) => node.props.value);
  assert.deepEqual(optionValues, ['', 'wg_1', 'wg_2'], '未分组 + 全部组名');

  fire(select, 'onChange', { target: { value: 'wg_2' } });
  await harness.settle();

  const groupPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(groupPuts.length, 1, '换组要即时落盘');
  const saved = groupPuts[0].body.groups;
  assert.ok(saved.find((group) => group.id === 'wg_2').entry_ids.includes('wb_1'), '目标组收下这条');
  assert.equal(saved.find((group) => group.id === 'wg_1').entry_ids.includes('wb_1'), false, '原组摘掉这条');
  assert.ok(saved.find((group) => group.id === 'wg_1').entry_ids.includes('wb_2'), '同组其它条目不受影响');
  assert.equal(
    requests.filter((request) => request.method === 'PUT' && request.path === '/entries').length,
    0,
    '换组只写分组，不动条目草稿',
  );
  assert.match(textOf(harness.tree), /已移到「人物」/);

  // 再选「未分组」：从所有组里摘掉
  const backToNone = findAll(
    harness.tree,
    (node) => node.tag === 'select' && node.props['aria-label'] === '所属分组',
  )[0];
  fire(backToNone, 'onChange', { target: { value: '' } });
  await harness.settle();

  const lastPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(lastPuts.length, 2);
  const cleared = lastPuts[1].body.groups;
  assert.equal(
    cleared.some((group) => group.entry_ids.includes('wb_1')),
    false,
    '选「未分组」后哪个组都不该再有它',
  );
  assert.match(textOf(harness.tree), /已移出分组/);
});

// ══════════════════════════════════════════════════════════════════════════════
// 删除分组二选一（措辞对齐世界书Plus 的 groupDeleteOnlyGroup / groupDeleteWithEntries）
// ══════════════════════════════════════════════════════════════════════════════

/** 打开某个分组的 ⋯ 菜单并点「删除分组」，返回面前这个二选一弹窗。 */
async function openGroupDeleteDialog(harness) {
  fire(buttonByAria(harness.tree, '分组操作')[0], 'onClick', { currentTarget: makeFakeNode() });
  await harness.settle();
  const item = findAll(
    harness.tree,
    (node) => node.tag === 'button' && node.props.role === 'menuitem' && textOf([node]).includes('删除分组'),
  )[0];
  assert.ok(item, '⋯ 菜单里要有「删除分组」');
  fire(item, 'onClick', {});
  await harness.settle();
}

test('集成：删除分组默认「仅删除分组（条目归为未分组）」→ 只 PUT 分组，条目留着', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  await openGroupDeleteDialog(harness);
  const text = textOf(harness.tree);
  assert.match(text, /删除分组/);
  assert.match(text, /仅删除分组（条目归为未分组）/, '默认项文案对齐世界书Plus');
  assert.match(text, /删除分组及所有条目/);
  assert.match(text, /2 条条目/, '正文要说清组里有几条');

  const onlyGroup = findAll(
    harness.tree,
    (node) => node.tag === 'button' && textOf([node]).trim() === '仅删除分组（条目归为未分组）',
  )[0];
  assert.ok(onlyGroup);
  fire(onlyGroup, 'onClick', {});
  await harness.settle();

  const groupPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(groupPuts.length, 1, '只删组就只写分组');
  assert.equal(groupPuts[0].body.groups.some((group) => group.id === 'wg_1'), false, '组已不在 PUT 里');
  assert.equal(
    requests.filter((request) => request.method === 'PUT' && request.path === '/entries').length,
    0,
    '只删组不该动条目',
  );
  assert.match(textOf(harness.tree), /已删除，组内条目回到「未分组」/);
  assert.equal(byClass(harness.tree, 'wb-row').length, 4, '四条条目都在，只是回到未分组');
});

test('集成：删除分组选「删除分组及所有条目」→ 先二次确认，再 PUT 条目 + PUT 分组各一次', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  await openGroupDeleteDialog(harness);
  const wipe = findAll(
    harness.tree,
    (node) => node.tag === 'button' && textOf([node]).trim() === '删除分组及所有条目',
  )[0];
  assert.ok(wipe, '第二项是连条目一起删');
  fire(wipe, 'onClick', {});
  await harness.settle();

  // 第一次点击只进二次确认，绝不当场落盘
  assert.equal(requests.filter((request) => request.method === 'PUT').length, 0, '进确认页时还没写盘');
  assert.match(textOf(harness.tree), /不可撤销/);
  assert.match(textOf(harness.tree), /确认删除分组及条目/);

  const confirm = findAll(
    harness.tree,
    (node) => node.tag === 'button' && textOf([node]).trim() === '确认删除',
  )[0];
  assert.ok(confirm, '二次确认按钮');
  fire(confirm, 'onClick', {});
  await harness.settle();

  const entryPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/entries');
  const groupPuts = requests.filter((request) => request.method === 'PUT' && request.path === '/groups');
  assert.equal(entryPuts.length, 1, '连带删条目：PUT 一次条目');
  assert.equal(groupPuts.length, 1, '连带删条目：PUT 一次分组');
  assert.deepEqual(
    entryPuts[0].body.entries.map((entry) => entry.id),
    ['wb_3', 'wb_4'],
    '组内两条已移除，组外两条保留',
  );
  assert.equal(
    groupPuts[0].body.groups.some((group) => group.id === 'wg_1'),
    false,
    '分组已移除',
  );
  assert.equal(byClass(harness.tree, 'wb-overlay').length, 0, '确认后弹窗关闭');
  assert.equal(byClass(harness.tree, 'wb-row').length, 2, '列表里只剩组外那两条');
  assert.equal(textOf(harness.tree).includes('处未保存'), false, '两步都落盘后不留脏计数');
});

// ══════════════════════════════════════════════════════════════════════════════
// 组名 = 展开/收起（照世界书Plus 的组头；重命名只走 ✎，不许再占组名按钮）
// ══════════════════════════════════════════════════════════════════════════════

test('集成：点组名是展开/收起，不弹任何对话框', async () => {
  standardRoutes(groupingFixture());
  const harness = freshMount();
  const client = clientFor(harness);
  harness.mount(definition.factory.__components.WorldbookPanel);
  await harness.settle();

  const findNameButton = () =>
    findAll(
      harness.tree,
      (node) =>
        node.tag === 'button' &&
        node.props &&
        node.props.className === 'wb-gname' &&
        textOf([node]) === '世界观',
    )[0];

  const nameButton = findNameButton();
  assert.ok(nameButton, '组名是按钮');
  assert.equal(byClass(harness.tree, 'wb-row').length, 4, '默认展开：两个组的条目 + 未分组都可见');

  fire(nameButton, 'onClick', {});
  await harness.settle();

  assert.equal(byClass(harness.tree, 'wb-overlay').length, 0, '点组名绝不能弹重命名对话框');
  assert.equal(
    byClass(harness.tree, 'wb-row').length,
    2,
    '收起「世界观」后，只剩另一组和未分组的条目',
  );

  // 再点一次展开回来（重新找按钮：重渲染换了节点对象）
  fire(findNameButton(), 'onClick', {});
  await harness.settle();
  assert.equal(byClass(harness.tree, 'wb-row').length, 4, '再点一次展开');
  assert.equal(byClass(harness.tree, 'wb-overlay').length, 0, '展开也不该有弹窗');
});
