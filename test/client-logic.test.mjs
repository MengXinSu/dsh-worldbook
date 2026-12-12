/**
 * Client 半的纯逻辑 + 渲染冒烟测试（没有浏览器可用，所以这里做三层覆盖）：
 *
 *   1. 纯逻辑：从 client.js 里通过 vm 取 `factory.__pure`（不是复制一份实现，测的就是发出去的那份）。
 *   2. 渲染冒烟：`factory.__components` + 一个 60 行的极简渲染器，直接调用组件，
 *      检查列表行/详情五区块/注入示意三形态/预设下拉真能画出 DOM 树。
 *   3. 静态审计：`factory.__styles` 与源码文本，逐条验 VISUAL.md 的硬规则
 *      （box-shadow 只在浮层、选中态无边框、颜色只取 B 表令牌、零 emoji、无 import/export）。
 *
 * 跑法：node test/client-logic.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const clientSource = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8');

// ── 载入 client.js（浏览器模块：给一个 window.__ModuleLoader__ 就能在 node 里跑）────────
// 用 new Function 而不是 vm：在同一个 realm 里求值，断言的数组/对象原型才跟宿主机一致。
let definition = null;
const windowStub = {
  __ModuleLoader__: {
    load(def) {
      definition = def;
    },
  },
};
const runClient = new Function('window', `${clientSource}\n//# sourceURL=dsh-worldbook/client.js`);
runClient(windowStub);

assert.ok(definition, 'client.js 必须通过 window.__ModuleLoader__.load 注册');
assert.equal(definition.id, 'dsh-worldbook', '插件 id 不能变');

// ── 极简 React + 渲染器（只覆盖本插件用到的 API）────────────────────────────────
let hookIndex = 0;

const ReactStub = {
  createElement(type, config, ...children) {
    const props = { ...(config || {}) };
    if (children.length === 1) props.children = children[0];
    else if (children.length > 1) props.children = children;
    return { type, props };
  },
  useState(initial) {
    hookIndex += 1;
    return [typeof initial === 'function' ? initial() : initial, () => {}];
  },
  useRef(initial) {
    hookIndex += 1;
    return { current: initial };
  },
  useMemo(factory) {
    hookIndex += 1;
    return factory();
  },
  useCallback(fn) {
    hookIndex += 1;
    return fn;
  },
  useEffect() {
    hookIndex += 1;
  },
};

function render(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (Array.isArray(node)) return node.flatMap(render);
  if (typeof node === 'string' || typeof node === 'number') return [{ text: String(node) }];
  if (typeof node.type === 'function') {
    hookIndex = 0; // 一次渲染就是一次组件调用，hook 序号从 0 开始
    return render(node.type(node.props));
  }
  return [{ tag: node.type, props: node.props || {}, children: render((node.props || {}).children) }];
}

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

const classesOf = (node) => String((node.props && node.props.className) || '').split(/\s+/).filter(Boolean);
const byClass = (nodes, cls) => findAll(nodes, (node) => classesOf(node).includes(cls));

// ── 载入插件对象与纯函数/样式出口 ────────────────────────────────────────────────
const requireStub = (name) => {
  if (name === 'react') return ReactStub;
  throw new Error(`客户端模块只允许 require('react')，实际请求了：${name}`);
};
const plugin = definition.factory(requireStub);
const pure = definition.factory.__pure;
const components = definition.factory.__components;
const styles = definition.factory.__styles;

// ── 夹具 ────────────────────────────────────────────────────────────────────────
const presets = [
  { id: 'demo', name: 'Demo', description: '' },
  { id: 'demo-alt', name: '角色A', description: '' },
];

const entryBase = pure.fillEntry({
  id: 'wb_1',
  name: '角色A的世界观',
  content: '雾海镇的雾一年有两百多天。',
  keywords: ['角色A', '雾海'],
  always_active: true,
  priority: 80,
});

function makeEntry(patch) {
  return pure.fillEntry({ ...entryBase, id: 'wb_' + Math.random().toString(36).slice(2, 7), ...patch });
}

function makeGroup(patch) {
  return pure.fillGroup({ id: 'wg_1', name: '世界观', entry_ids: [], ...patch });
}

function noop() {}

// ══════════════════════════════════════════════════════════════════════
// 一、纯逻辑
// ══════════════════════════════════════════════════════════════════════

test('关键词：中英文逗号/顿号/换行都拆，去空去重，合并用中文逗号', () => {
  assert.deepEqual(pure.splitKeywords('角色A，雾海、灯塔\n角色A,  白桦 '), ['角色A', '雾海', '灯塔', '白桦']);
  assert.deepEqual(pure.splitKeywords(''), []);
  assert.deepEqual(pure.splitKeywords(undefined), []);
  assert.equal(pure.joinKeywords(['角色A', '雾海']), '角色A，雾海');
  assert.equal(pure.joinKeywords(['角色A', '', '雾海']), '角色A，雾海');
  assert.equal(pure.joinKeywords(null), '');
  // 往返不丢词
  assert.deepEqual(pure.splitKeywords(pure.joinKeywords(['a b', 'c'])), ['a b', 'c']);
});

test('关键词摘要：最多 3 个，正则加 .* 前缀，空值给可读文案', () => {
  assert.equal(pure.keywordSummary({ keywords: ['a', 'b', 'c', 'd'] }), 'a · b · c');
  assert.equal(pure.keywordSummary({ keywords: ['a'], is_regex: true }), '.* a');
  assert.equal(pure.keywordSummary({ keywords: [], always_active: true }), '常驻激活');
  assert.equal(pure.keywordSummary({ keywords: [] }), '无关键词');
});

test('token 估算：CJK 按 2/3、其余按 1/4，纯空白为 0', () => {
  assert.equal(pure.estimateTokens(''), 0);
  assert.equal(pure.estimateTokens(null), 0);
  assert.equal(pure.estimateTokens('abcd'), 1); // 4 字符 / 4
  assert.equal(pure.estimateTokens('中文三'), 2); // 3 * 2/3
  const long = '字'.repeat(1240);
  assert.equal(pure.estimateTokens(long), Math.ceil((1240 * 2) / 3)); // ≈ 827
  assert.equal(pure.formatCount(1240), '1,240');
  assert.equal(pure.formatCount(0), '0');
  assert.equal(pure.formatCount('abc'), '0');
});

test('注入示意：system/user 是框体，assistant/at_depth 是时间线+降级', () => {
  const sys = pure.computeDiagram({ inject_target: 'system', inject_position: 'prepend' });
  assert.deepEqual(
    { kind: sys.kind, position: sys.position, degraded: sys.degraded, depth: sys.depth },
    { kind: 'system', position: 'prepend', degraded: false, depth: 0 },
  );

  // 打开「写进对话消息」时才画成用户消息框体
  const user = pure.computeDiagram({ inject_target: 'user', inject_position: 'append' }, true);
  assert.equal(user.kind, 'user');
  assert.equal(user.persisted, true, 'user 目标必须标记「会写进对话记录」');

  // 默认（关闭）时 user 目标实际落在系统段，示意必须跟着画系统段
  const hiddenUser = pure.computeDiagram({ inject_target: 'user', inject_position: 'append' });
  assert.equal(hiddenUser.kind, 'system');
  assert.equal(hiddenUser.hiddenUser, true);
  assert.equal(hiddenUser.persisted, false);

  const assistant = pure.computeDiagram({ inject_target: 'assistant', inject_position: 'append' });
  assert.equal(assistant.kind, 'timeline');
  assert.equal(assistant.degraded, true);

  const atDepth = pure.computeDiagram({ inject_target: 'system', inject_position: 'at_depth', insertion_depth: 2 });
  assert.equal(atDepth.kind, 'timeline');
  assert.equal(atDepth.depth, 2);

  // clamp：下限 0、上限 20、非法字符串回落 0
  assert.equal(pure.computeDiagram({ insertion_depth: -5 }).depth, 0);
  assert.equal(pure.computeDiagram({ insertion_depth: 99 }).depth, 20);
  assert.equal(pure.computeDiagram({ insertion_depth: '7' }).depth, 7);
  assert.equal(pure.computeDiagram({ insertion_depth: 'abc' }).depth, 0);
  // 非法目标/位置回落默认值
  const fallback = pure.computeDiagram({ inject_target: 'nope', inject_position: 'nope' });
  assert.equal(fallback.kind, 'system');
  assert.equal(fallback.position, 'append');
});

test('时间线说明：深度 0 不说「倒数第 0 条」', () => {
  assert.equal(pure.timelineCaption(2), '在这里插入（倒数第 2 条之前）');
  assert.equal(pure.timelineCaption(0), '在这里插入（历史末尾）');
  assert.equal(pure.timelineCaption(99), '在这里插入（倒数第 20 条之前）');
});

test('脏计数：按条目/分组/设置项算，改回去会归零', () => {
  const saved = {
    entries: [makeEntry({ id: 'a' }), makeEntry({ id: 'b' })],
    groups: [makeGroup({ id: 'g1', name: '世界观' })],
    settings: pure.fillSettings({ enabled: true, presetId: '', scanDepth: 12 }),
  };
  const clone = () => JSON.parse(JSON.stringify(saved));

  assert.equal(pure.countDirty(saved, saved), 0);
  assert.equal(pure.countDirty(clone(), saved), 0, '纯克隆不算脏');

  const renamed = clone();
  renamed.entries[0].name = '改名';
  assert.equal(pure.countDirty(renamed, saved), 1);

  const contentChanged = clone();
  contentChanged.entries[1].content = '正文改了一句';
  assert.equal(pure.countDirty(contentChanged, saved), 1);

  const added = clone();
  added.entries.push(makeEntry({ id: 'c' }));
  assert.equal(pure.countDirty(added, saved), 1);

  const removed = clone();
  removed.entries.splice(0, 1);
  assert.equal(pure.countDirty(removed, saved), 1);

  // 只刷新 updated_at 不该算脏（否则「N 处未保存」永远清不掉）
  const touched = clone();
  touched.entries[0].updated_at = '2030-01-01T00:00:00.000Z';
  assert.equal(pure.countDirty(touched, saved), 0);

  const groupRenamed = clone();
  groupRenamed.groups[0].name = '新组名';
  assert.equal(pure.countDirty(groupRenamed, saved), 1);

  const groupDisabled = clone();
  groupDisabled.groups[0].enabled = false;
  assert.equal(pure.countDirty(groupDisabled, saved), 1);

  // 设置按字段计：改两个字段 = 2 处
  const settingsChanged = clone();
  settingsChanged.settings.enabled = false;
  settingsChanged.settings.scanDepth = 20;
  assert.equal(pure.countDirty(settingsChanged, saved), 2);

  assert.equal(pure.countDirty(null, null), 0, '空数据不能崩');
});

test('搜索：只搜名称/关键词/绑定预设，不搜正文', () => {
  const entries = [
    makeEntry({ id: 'a', name: '角色A的世界观', keywords: ['雾海'] }),
    makeEntry({ id: 'b', name: '灯塔守望人', keywords: ['灯塔'], character_card_id: 'demo-alt' }),
    makeEntry({ id: 'c', name: '无关条目', keywords: [], content: '这里提到了角色A' }),
  ];
  assert.equal(pure.searchEntries(entries, '').length, 3, '空查询返回全部');
  assert.deepEqual(pure.searchEntries(entries, '角色A').map((entry) => entry.id), ['a'], '正文里的角色A不该命中');
  assert.deepEqual(pure.searchEntries(entries, '灯塔').map((entry) => entry.id), ['b'], '关键词命中');
  assert.deepEqual(pure.searchEntries(entries, 'DEMO').map((entry) => entry.id), ['b'], '大小写不敏感');
  assert.equal(pure.searchEntries(entries, '不存在的词').length, 0);
  assert.deepEqual(pure.searchEntries(null, 'x'), []);
});

test('分组结构：分组按文件序，未分组固定最后，空组保留，跨组不重复', () => {
  const entries = [
    makeEntry({ id: 'e1' }),
    makeEntry({ id: 'e2' }),
    makeEntry({ id: 'e3' }),
  ];
  const groups = [
    makeGroup({ id: 'g1', name: '甲', entry_ids: ['e1', 'e2'] }),
    makeGroup({ id: 'g2', name: '乙', entry_ids: ['e2', 'missing'] }),
    makeGroup({ id: 'g3', name: '空组', entry_ids: [] }),
  ];
  const { sections, ungrouped } = pure.buildGroups(entries, groups);
  assert.deepEqual(sections.map((section) => section.group.id), ['g1', 'g2', 'g3'], '空组也要留');
  assert.deepEqual(sections[0].entries.map((entry) => entry.id), ['e1', 'e2']);
  assert.deepEqual(sections[1].entries.map((entry) => entry.id), [], '同一个条目只归第一个组');
  assert.deepEqual(ungrouped.map((entry) => entry.id), ['e3'], '未分组在最后');
  assert.equal(pure.groupOfEntry('e2', groups).id, 'g1');
  assert.equal(pure.groupOfEntry('e3', groups), null);
});

test('数据归一化：空/缺字段/非数组都不能让面板崩', () => {
  const empty = pure.normalizeState(null);
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.groups, []);
  assert.deepEqual(empty.settings, { enabled: true, presetId: '', scanDepth: 12 });
  assert.equal(empty.dataDir, '');

  const broken = pure.normalizeState({ entries: 'nope', groups: null, settings: { scanDepth: 'abc', enabled: 0 } });
  assert.deepEqual(broken.entries, []);
  assert.deepEqual(broken.groups, []);
  assert.equal(broken.settings.scanDepth, 12, '非法深度回落 12');
  assert.equal(broken.settings.enabled, true, '非 false 一律视为开');

  const partial = pure.normalizeState({
    entries: [{ name: '只有名字' }],
    groups: [{ name: '无 id 组' }],
    settings: { enabled: false, presetId: 'demo', scanDepth: 0 },
    dataDir: 'C:\\data',
  });
  assert.equal(partial.entries.length, 1);
  assert.ok(partial.entries[0].id, '缺 id 的条目补一个，别丢数据');
  assert.equal(partial.entries[0].inject_target, 'system');
  assert.equal(partial.entries[0].inject_position, 'append');
  assert.equal(partial.entries[0].enabled, true);
  assert.equal(partial.groups[0].enabled, true);
  assert.equal(partial.settings.scanDepth, 0, '0 是合法值，不能当缺省');
});

test('接口应答解析：ok/false/非 JSON/缺 ok 都翻成人话', () => {
  assert.deepEqual(pure.readApiPayload({ ok: true, data: { a: 1 } }, 200), { ok: true, data: { a: 1 } });
  assert.equal(pure.readApiPayload({ ok: false, error: '磁盘只读' }, 400).error, 'HTTP 400：磁盘只读');
  assert.match(pure.readApiPayload(null, 502).error, /HTTP 502.*不是 JSON/);
  assert.match(pure.readApiPayload('<html>', 200).error, /不是 JSON/);
  assert.match(pure.readApiPayload({ data: 1 }, 200).error, /失败但没有给出原因/);
  assert.deepEqual(pure.readApiPayload({ ok: true }, 200), { ok: true, data: null }, 'data 缺失返回 null 而不是 undefined');
});

test('预设列表归一化：去空、去重、id/name 兜底', () => {
  assert.deepEqual(pure.normalizePresets({ presets: [{ id: 'demo', name: 'Demo' }] }), [
    { id: 'demo', name: 'Demo', description: '' },
  ]);
  assert.deepEqual(pure.normalizePresets(null), []);
  assert.deepEqual(pure.normalizePresets({ presets: 'x' }), []);
  const messy = pure.normalizePresets({
    presets: [{ id: 'a', name: '' }, { id: 'a', name: '重复' }, { name: '没有 id' }, { id: 'b' }, null],
  });
  assert.deepEqual(messy.map((preset) => preset.id), ['a', 'b']);
  assert.equal(messy[0].name, 'a', 'name 为空时回落到 id');
  assert.equal(messy[1].name, 'b');
});

test('绑定三态：全局 / 绑定中 / 失效；三层优先级条目 > 分组 > 全局', () => {
  assert.equal(pure.resolveBinding('', presets).state, 'none');
  assert.equal(pure.resolveBinding([], presets).state, 'none');

  const bound = pure.resolveBinding('demo', presets);
  assert.equal(bound.state, 'bound');
  assert.deepEqual(bound.names, ['Demo']);
  assert.equal(pure.bindingLabel(bound), 'Demo');

  const stale = pure.resolveBinding('gone', presets);
  assert.equal(stale.state, 'stale');
  assert.equal(pure.bindingLabel(stale), '失效：gone');

  // 预设列表为空 = 服务没就绪：不判失效，标 unverified
  const unverified = pure.resolveBinding('demo', []);
  assert.equal(unverified.state, 'unverified');
  assert.equal(pure.bindingLabel(unverified), 'demo');

  // 组级多个 id：命中任一即 bound，全不命中才 stale
  assert.equal(pure.resolveBinding(['gone', 'demo'], presets).state, 'bound');
  assert.equal(pure.resolveBinding(['gone1', 'gone2'], presets).state, 'stale');

  // 三层优先级
  const group = makeGroup({ character_card_ids: ['demo'] });
  const entryNoOwn = makeEntry({ character_card_id: '' });
  const fromGroup = pure.effectiveEntryBinding(entryNoOwn, group, presets);
  assert.equal(fromGroup.state, 'bound');
  assert.equal(fromGroup.source, 'group');

  const entryOwn = makeEntry({ character_card_id: 'demo-alt' });
  const ownWins = pure.effectiveEntryBinding(entryOwn, group, presets);
  assert.equal(ownWins.source, 'entry');
  assert.deepEqual(ownWins.names, ['角色A']);

  const entryStale = makeEntry({ character_card_id: 'gone' });
  assert.equal(pure.effectiveEntryBinding(entryStale, group, presets).state, 'stale', '条目级失效不回落分组');

  const none = pure.effectiveEntryBinding(entryNoOwn, makeGroup({ character_card_ids: [] }), presets);
  assert.equal(none.state, 'none');
  assert.equal(none.source, 'none');
  assert.equal(pure.bindingLabel(none), '全局');
});

test('即时落盘应答合并：服务器归一化替换未改动项，请求期间的新编辑不被吞', () => {
  const sent = [makeEntry({ id: 'a', enabled: false }), makeEntry({ id: 'b' })];
  const current = [
    { ...sent[0], name: '请求期间改的名字' }, // 本地又改了
    sent[1],
    makeEntry({ id: 'c' }), // 请求期间新增的条目
  ];
  const canonical = [
    { ...sent[0], enabled: false, updated_at: 'server' },
    { ...sent[1], updated_at: 'server' },
  ];
  const merged = pure.mergeCanonical(current, sent, canonical, pure.entryFingerprint);
  assert.equal(merged.length, 3, '本地新增的条目不能被服务器应答吞掉');
  assert.equal(merged[0].name, '请求期间改的名字', '请求期间的新编辑保留');
  assert.equal(merged[1].updated_at, 'server', '没改动的条目用服务器版本');
  assert.equal(merged[2].id, 'c');
});

test('assistant 目标强制 at_depth；其它目标保持用户选择', () => {
  const entry = makeEntry({ inject_target: 'system', inject_position: 'append' });
  const assistant = pure.patchEntryField(entry, 'inject_target', 'assistant');
  assert.equal(assistant.inject_target, 'assistant');
  assert.equal(assistant.inject_position, 'at_depth');

  const user = pure.patchEntryField(assistant, 'inject_target', 'user');
  assert.equal(user.inject_position, 'at_depth', '切走 assistant 时不要把位置改回去（at_depth 对 user 合法）');

  const renamed = pure.patchEntryField(entry, 'name', '新名字');
  assert.equal(renamed.name, '新名字');
  assert.equal(renamed.inject_position, 'append');
});

// ══════════════════════════════════════════════════════════════════════
// 二、渲染冒烟
// ══════════════════════════════════════════════════════════════════════

test('渲染：列表行 40px 骨架 + 选中态 + 失效绑定降透明 + token 估算', () => {
  const boundGroup = makeGroup({
    id: 'g1',
    name: '常驻',
    entry_ids: ['wb_1'],
    character_card_ids: ['demo'],
  });
  const rows = render(
    components.ListPane({
      query: '',
      sections: [
        {
          group: boundGroup,
          entries: [entryBase],
        },
      ],
      flat: [],
      ungrouped: [],
      presets,
      groups: [boundGroup],
      selectedId: 'wb_1',
      openGroups: {},
      onSelect: noop,
      onNewEntry: noop,
      onNewGroup: noop,
      onClearQuery: noop,
      onToggleGroup: noop,
      onToggleGroupEnabled: noop,
      onGroupMenu: noop,
      onRenameGroup: noop,
      onGroupBinding: noop,
    }),
  );

  const rows2 = byClass(rows, 'wb-row');
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].props['aria-selected'], 'true');
  assert.equal(rows2[0].props['data-always'], 'true', '常驻条目状态点走蓝色分支');
  assert.equal(rows2[0].props['data-disabled'], 'false');
  assert.equal(textOf(rows2), '角色A的世界观角色A · 雾海≈' + pure.formatCount(pure.estimateTokens(entryBase.content)));
  assert.equal(byClass(rows, 'wb-tokens').length, 1);
  assert.equal(byClass(rows, 'wb-grouphead').length, 1, '分组头要画出来');
  assert.equal(byClass(rows, 'wb-bind')[0].props['data-state'], 'bound', '分组绑定徽标');
});

test('渲染：失效绑定 → data-binding=stale + 行尾警告图标；禁用 → data-disabled', () => {
  const stale = makeEntry({ id: 'wb_stale', name: '失效条目', character_card_id: 'gone' });
  const disabled = makeEntry({ id: 'wb_off', name: '禁用条目', enabled: false });
  const tree = render(
    components.ListPane({
      query: '',
      sections: [],
      flat: [],
      ungrouped: [stale, disabled],
      presets,
      groups: [],
      selectedId: '',
      openGroups: {},
      onSelect: noop,
      onNewEntry: noop,
      onNewGroup: noop,
      onClearQuery: noop,
      onToggleGroup: noop,
      onToggleGroupEnabled: noop,
      onGroupMenu: noop,
      onRenameGroup: noop,
      onGroupBinding: noop,
    }),
  );
  const rows = byClass(tree, 'wb-row');
  assert.equal(rows[0].props['data-binding'], 'stale');
  assert.equal(rows[1].props['data-disabled'], 'true');
  assert.equal(byClass(tree, 'wb-rowwarn').length, 1, '只有失效绑定那行带警告图标');
});

test('渲染：空态两种文案（无条目 / 搜索无结果）', () => {
  const empty = render(
    components.ListPane({
      query: '',
      sections: [],
      flat: [],
      ungrouped: [],
      presets,
      groups: [],
      selectedId: '',
      openGroups: {},
      onSelect: noop,
      onNewEntry: noop,
      onNewGroup: noop,
      onClearQuery: noop,
      onToggleGroup: noop,
      onToggleGroupEnabled: noop,
      onGroupMenu: noop,
      onRenameGroup: noop,
      onGroupBinding: noop,
    }),
  );
  assert.match(textOf(empty), /还没有条目/);

  const noResult = render(
    components.ListPane({
      query: '不存在',
      sections: [],
      flat: [],
      ungrouped: [],
      presets,
      groups: [],
      selectedId: '',
      openGroups: {},
      onSelect: noop,
      onNewEntry: noop,
      onNewGroup: noop,
      onClearQuery: noop,
      onToggleGroup: noop,
      onToggleGroupEnabled: noop,
      onGroupMenu: noop,
      onRenameGroup: noop,
      onGroupBinding: noop,
    }),
  );
  assert.match(textOf(noResult), /没有匹配的条目/);
  assert.match(textOf(noResult), /不存在/);
});

test('渲染：详情五个区块 + 五个开关 + 注入策略控件', () => {
  const tree = render(
    components.EntryDetail({
      entry: entryBase,
      group: null,
      presets,
      presetsEmptyHint: '宿主没有返回预设列表',
      onPatch: noop,
      onToggleEnabled: noop,
      onDelete: noop,
      onBack: noop,
    }),
  );
  const text = textOf(tree);
  for (const title of ['基础信息', '匹配与启用', '次级关键词', '注入策略', '预览']) {
    assert.ok(text.includes(title), `缺少区块：${title}`);
  }
  for (const label of ['启用', '常驻激活', '正则表达式', '大小写敏感', '整词匹配']) {
    assert.ok(text.includes(label), `缺少开关：${label}`);
  }
  assert.equal(byClass(tree, 'wb-toggle').length, 5, '匹配与启用正好 5 个开关行');

  const radios = findAll(tree, (node) => node.tag === 'input' && node.props.type === 'radio');
  assert.equal(radios.length, 6, '注入目标 3 + 注入位置 3');
  const selects = findAll(tree, (node) => node.tag === 'select');
  assert.ok(selects.length >= 2, '绑定预设 + 判定模式');
  assert.equal(byClass(tree, 'wb-textarea').length, 1);
  assert.equal(byClass(tree, 'wb-diagram').length, 0, '注入示意默认折叠');
});

test('渲染：assistant 时位置禁用并强制 at_depth、插入深度行出现', () => {
  const assistant = makeEntry({ inject_target: 'assistant', inject_position: 'at_depth', insertion_depth: 2 });
  const tree = render(
    components.EntryDetail({
      entry: assistant,
      group: null,
      presets,
      presetsEmptyHint: '',
      onPatch: noop,
      onToggleEnabled: noop,
      onDelete: noop,
      onBack: noop,
    }),
  );
  assert.equal(byClass(tree, 'wb-seg').filter((node) => node.props['aria-label'] === '注入位置')[0].props.className, 'wb-seg is-disabled');
  const depthInputs = findAll(tree, (node) => node.tag === 'input' && node.props.type === 'number');
  assert.equal(depthInputs.length, 3, '优先级 / 扫描深度 / 插入深度');
  assert.ok(textOf(tree).includes('插入深度'));
  assert.ok(textOf(tree).includes('assistant 目标下位置固定为「按深度插入」'));
});

test('渲染：注入示意三种形态（框体前后顺序 / user 提示 / 时间线降级）', () => {
  const prepend = render(components.Diagram({ entry: makeEntry({ inject_position: 'prepend' }) }));
  const prependFrame = byClass(prepend, 'wb-frame')[0];
  assert.ok(classesOf(prependFrame.children[0]).includes('wb-block'), 'prepend：条目块在前');
  assert.ok(classesOf(prependFrame.children[1]).includes('wb-frame-rest'));

  const append = render(components.Diagram({ entry: makeEntry({ inject_position: 'append' }) }));
  const appendFrame = byClass(append, 'wb-frame')[0];
  assert.ok(classesOf(appendFrame.children[0]).includes('wb-frame-rest'), 'append：条目块在后');
  assert.ok(classesOf(appendFrame.children[1]).includes('wb-block'));

  const user = render(components.Diagram({ entry: makeEntry({ inject_target: 'user' }), userInMessage: true }));
  assert.match(textOf(user), /你的消息 · 会出现在对话记录里/);
  assert.match(textOf(user), /内容会出现在对话记录里/);

  // 默认关闭：user 目标画成系统段，并说明「不会出现在对话记录里」
  const hiddenUser = render(components.Diagram({ entry: makeEntry({ inject_target: 'user' }) }));
  assert.match(textOf(hiddenUser), /不会出现在对话记录里/);

  const timeline = render(
    components.Diagram({ entry: makeEntry({ inject_target: 'assistant', insertion_depth: 2 }) }),
  );
  assert.match(textOf(timeline), /系统段模拟 · 非真实历史插入/);
  assert.match(textOf(timeline), /DSH 下以系统提示词段落模拟，不改变历史/);
  assert.match(textOf(timeline), /倒数第 2 条之前/);
  assert.equal(byClass(timeline, 'wb-tl-mark').length, 1);
  assert.equal(byClass(timeline, 'wb-tl-cell').length, 5);
});

test('渲染：预设下拉——列表空时禁用并说明，失效绑定仍显示原始 id', () => {
  const empty = render(components.PresetSelect({ value: 'demo', presets: [], emptyHint: '预设服务未就绪', onChange: noop }));
  const select = findAll(empty, (node) => node.tag === 'select')[0];
  assert.equal(select.props.disabled, true);
  assert.match(textOf(empty), /预设服务未就绪/);

  const stale = render(
    components.PresetSelect({ value: 'gone', presets, emptyHint: '', onChange: noop }),
  );
  const options = findAll(stale, (node) => node.tag === 'option');
  assert.deepEqual(options.map((node) => node.props.value), ['', 'demo', 'demo-alt', 'gone']);
  assert.equal(textOf(stale).includes('失效：gone'), true);
});

test('渲染：主面板首屏（loading 态）不白屏，标题与保存按钮都在', () => {
  const tree = render(components.WorldbookPanel({}));
  const text = textOf(tree);
  assert.ok(text.includes('世界书'));
  assert.ok(text.includes('加载中…'));
  assert.equal(byClass(tree, 'wb-btn--primary').length, 1, '保存按钮存在');
});

test('渲染：对话框（确认 / 输入 / 警告 / 设置 / 分组绑定）都能画出来', () => {
  const confirm = render(
    components.ConfirmDialog({ title: '删除条目', message: '不可撤销', danger: true, onConfirm: noop, onCancel: noop }),
  );
  assert.match(textOf(confirm), /删除条目/);
  assert.equal(byClass(confirm, 'wb-btn--danger').length, 1, '危险操作用描边危险按钮，不做实心大红块');

  const prompt = render(
    components.PromptDialog({ title: '重命名分组', label: '分组名称', value: '世界观', onSubmit: noop, onCancel: noop }),
  );
  assert.equal(findAll(prompt, (node) => node.tag === 'input')[0].props.value, '世界观');

  const warnings = render(
    components.WarningsDialog({ title: '导入完成', warnings: ['宏不会被展开'], onCancel: noop }),
  );
  assert.match(textOf(warnings), /宏不会被展开/);

  const settings = render(
    components.SettingsDialog({
      settings: pure.fillSettings({ enabled: true, presetId: 'demo', scanDepth: 12 }),
      presets,
      dataDir: 'C:\\data\\worldbook',
      presetsEmptyHint: '',
      onPatch: noop,
      onClose: noop,
    }),
  );
  assert.match(textOf(settings), /世界书总开关/);
  assert.match(textOf(settings), /C:\\data\\worldbook/);
  assert.equal(findAll(settings, (node) => node.tag === 'select')[0].props.value, 'demo');

  const binding = render(
    components.GroupBindingDialog({
      group: makeGroup({ character_card_ids: ['demo', 'gone'] }),
      presets,
      presetsEmptyHint: '',
      onApply: noop,
      onCancel: noop,
    }),
  );
  // 已知预设给勾选框，未知的 id 只在「已存绑定」里出现，不伪造一个选项
  assert.equal(findAll(binding, (node) => node.tag === 'input' && node.props.type === 'checkbox').length, 2);
  assert.match(textOf(binding), /已存绑定：demo、gone/);
  assert.equal(byClass(binding, 'wb-btn--ghost').length, 1, '有已存绑定时提供「清空绑定」');
});

// ══════════════════════════════════════════════════════════════════════
// 三、静态审计（VISUAL.md 硬规则 + 技术契约）
// ══════════════════════════════════════════════════════════════════════

/** 把样式表切成「选择器 + 声明块」，flat CSS（@container 里也是平铺规则）够用。 */
function cssBlocks(css) {
  const blocks = [];
  let selector = '';
  for (const chunk of css.split('}')) {
    const brace = chunk.lastIndexOf('{');
    if (brace === -1) {
      selector = chunk.trim();
      continue;
    }
    const head = chunk.slice(0, brace).trim();
    const body = chunk.slice(brace + 1);
    // @container 的前缀会粘在第一条规则上，去掉它只留选择器部分
    const selectorText = head.includes('{') ? head.slice(head.lastIndexOf('{') + 1).trim() : head;
    blocks.push({ selector: selectorText, body });
    selector = '';
  }
  return blocks;
}

test('视觉硬规则 1：选中态只由底色 + 左条构成，没有任何 border', () => {
  const blocks = cssBlocks(styles).filter((block) => block.selector.includes("aria-selected='true'"));
  assert.ok(blocks.length >= 2, '选中态至少有底色规则和伪元素规则');
  for (const block of blocks) {
    assert.ok(
      !/(^|[;{\s])border(-(top|right|bottom|left))?\s*:/.test(block.body),
      `选中态出现了边框：${block.selector} ${block.body}`,
    );
  }
  const before = blocks.find((block) => block.selector.includes('::before'));
  assert.ok(before, '选中态必须有 ::before 左条');
  assert.match(before.body, /width:\s*3px/, '左条宽度按 VISUAL §E 是 3px');
  assert.match(before.body, /background:\s*var\(--dsw-static-deepseek-450/);
});

test('视觉硬规则 3：box-shadow 只出现在浮层（菜单/对话框）', () => {
  const withShadow = cssBlocks(styles).filter((block) => block.body.includes('box-shadow'));
  assert.ok(withShadow.length >= 1, '浮层应该有阴影');
  for (const block of withShadow) {
    assert.match(
      block.selector,
      /\.wb-(menu|dialog|overlay)/,
      `box-shadow 出现在非浮层选择器上：${block.selector}`,
    );
  }
});

test('颜色只取 VISUAL §B 令牌的兜底值（不允许自定义色值散落）', () => {
  const allowed = new Set(
    [
      '#151517', '#1b1c1f', '#232324', '#2c2c2e', // 底/面板/卡片/浮层
      '#e8e9ec', '#a6aab3', '#888d97', // 主/次/三级文字
      'rgba(255,255,255,.06)', 'rgba(255,255,255,.10)', 'rgba(255,255,255,.05)', // 细边/边框/hover
      'rgba(255,255,255,.08)', // 选中底
      '#646a7a', // 控件边
      '#5686fe', 'rgba(86,134,254,.18)', // 强调 / 强调底
      '#4176e6', // 主按钮
      '#46c46a', '#e3b341', '#f0616d', // 成功/警告/危险
      '#8e97f8', // 焦点环
      '#ffffff', // on-color（主按钮前景；B 表无 pair，取宿主 label-on-color 的兜底白）
      'rgba(0,0,0,.4)', // 浮层阴影，不是调色板颜色
    ].map((value) => value.replace(/\s+/g, '').toLowerCase()),
  );

  const hexes = styles.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  for (const hex of hexes) {
    assert.ok(allowed.has(hex.toLowerCase()), `样式里出现 B 表之外的色值：${hex}`);
  }
  const rgbas = styles.match(/rgba?\([^)]*\)/g) || [];
  for (const rgba of rgbas) {
    assert.ok(allowed.has(rgba.replace(/\s+/g, '').toLowerCase()), `样式里出现 B 表之外的 rgba：${rgba}`);
  }
});

test('视觉硬规则 2：强调色只走 deepseek-450，不用 brand-primary 当前景色', () => {
  assert.ok(!styles.includes('--dsw-alias-brand-primary'), '暗色下 brand-primary 是前景白，不能当强调色');
  const accentUses = styles.match(/var\(--dsw-static-deepseek-450/g) || [];
  assert.ok(accentUses.length > 0, '强调色必须真的有地方在用');
});

test('零 emoji：图标全部内联 SVG', () => {
  const emoji = clientSource.match(/\p{Extended_Pictographic}/gu) || [];
  assert.deepEqual(emoji, [], `源码里出现 emoji：${emoji.join(' ')}`);
  assert.ok(clientSource.includes("h(\n      'svg'") || clientSource.includes("h('svg'"), '图标走 svg 元素');
  assert.ok(clientSource.includes("stroke: 'currentColor'"), '图标用 currentColor 描边');
});

test('技术契约：单文件无 import/export、通过 __ModuleLoader__ 注册、样式走 <style> 元素', () => {
  assert.ok(!/^\s*(import|export)\s/m.test(clientSource), '浏览器模块不能有 import/export 语句');
  assert.ok(clientSource.includes('window.__ModuleLoader__.load({ id: \'dsh-worldbook\', factory: worldbookFactory })'));
  assert.ok(clientSource.includes("h('style', { dangerouslySetInnerHTML: { __html: STYLES } })"), '样式要由组件渲染成 style 元素');
  // 样式对象不能散落：只允许浮层定位用的 left/top 坐标
  const inlineStyles = clientSource.match(/style:\s*\{[^}]*\}/g) || [];
  for (const decl of inlineStyles) {
    assert.match(decl, /^style:\s*\{\s*(left|top)\s*:/, `内联样式只允许浮层坐标，出现：${decl}`);
  }
});

test('技术契约：两处槽位注册不变（sidebar.panellist 图标 + main key）', () => {
  assert.deepEqual(plugin.inject, ['slots']);
  const registered = [];
  const ctx = {
    slots: {
      inject(name, factory) {
        const dispose = factory();
        registered.push({ injected: name, dispose });
        return () => {};
      },
      register(meta, component) {
        registered.push({ meta, component });
        return () => {};
      },
    },
  };
  plugin.apply(ctx);

  const main = registered.find((item) => item.meta && item.meta.name === 'main');
  assert.equal(main.meta.key, 'worldbook');
  assert.equal(typeof main.component, 'function');

  const sidebar = registered.find((item) => item.meta && item.meta.name === 'sidebar.panellist');
  assert.equal(sidebar.meta.id, 'worldbook');
  assert.equal(sidebar.meta.order, 15);
  assert.equal(sidebar.meta.label(), '世界书');
  assert.equal(registered.filter((item) => item.injected).length, 2, '两处都应经过 slots.inject');
});

test('技术契约：面板根节点撑满高度 + 容器查询降级（@container 而非 @media）', () => {
  const rootBlocks = cssBlocks(styles).filter((block) => block.selector === '.wb-root');
  assert.ok(rootBlocks.length >= 1);
  assert.match(rootBlocks[0].body, /height:\s*100%/);
  assert.match(rootBlocks[0].body, /min-height:\s*0/);
  assert.match(rootBlocks[0].body, /container:\s*wb\s*\/\s*inline-size/);
  assert.ok(styles.includes('@container wb (max-width: 759px)'), '窄态必须用容器查询');
  assert.ok(!styles.includes('@media (max-width'), '不允许用视口宽度做降级');
});
