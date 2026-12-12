/**
 * dsh-worldbook 匹配/排序/渲染单测。
 *
 * 跑法：node --test test/（或 node --test test/match.test.mjs）
 * 这里只 import index.js 的纯函数——不触发任何文件读写，也不需要 DSH 宿主。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScanText,
  channelOf,
  escapeAttribute,
  matchEntry,
  normalizeEntry,
  normalizeGroup,
  normalizeSettings,
  renderBlock,
  renderDegradedBlock,
  selectEntries,
} from '../index.js';

/** 造一条合法条目：所有字段先走归一化，测的才是「真实运行时的那份数据」。 */
function entry(overrides = {}) {
  return normalizeEntry({ name: '条目', content: '正文', ...overrides });
}

// ── 大小写 ──────────────────────────────────────────────────────────────

test('大小写：case_sensitive=false 时 HELLO 命中 hello', () => {
  const item = entry({ keywords: ['hello'] });
  assert.equal(matchEntry(item, 'say HELLO to the world'), true);
});

test('大小写：case_sensitive=true 时 HELLO 不命中 hello', () => {
  const item = entry({ keywords: ['hello'], case_sensitive: true });
  assert.equal(matchEntry(item, 'say HELLO to the world'), false);
  assert.equal(matchEntry(item, 'say hello there'), true);
});

// ── 正则 ────────────────────────────────────────────────────────────────

test('正则：非法模式 [ 不抛异常，按未命中处理', () => {
  const broken = entry({ keywords: ['['], is_regex: true });
  assert.doesNotThrow(() => matchEntry(broken, '随便什么文本'));
  assert.equal(matchEntry(broken, '随便什么文本'), false);
});

test('正则：非法词之后仍继续试下一个词', () => {
  const item = entry({ keywords: ['[', '^ab+c$'], is_regex: true });
  assert.equal(matchEntry(item, 'abbbc'), true);
});

test('正则：case_sensitive=false 时 gi，true 时 g', () => {
  assert.equal(matchEntry(entry({ keywords: ['^ab+$'], is_regex: true }), 'ABBBB'), true);
  assert.equal(matchEntry(entry({ keywords: ['^ab+$'], is_regex: true, case_sensitive: true }), 'ABBBB'), false);
});

// ── 整词 ────────────────────────────────────────────────────────────────

test('整词：cat 对 concatenate 不命中，对 a cat here 命中', () => {
  const item = entry({ keywords: ['cat'], whole_word: true });
  assert.equal(matchEntry(item, 'concatenate things'), false);
  assert.equal(matchEntry(item, 'a cat here'), true);
});

test('整词：中文词永远走子串（角色A 在 角色A的 里命中）', () => {
  const item = entry({ keywords: ['角色A'], whole_word: true });
  assert.equal(matchEntry(item, '角色A的'), true);
});

test('整词：不开启时 cat 仍可命中 concatenate（对照组）', () => {
  assert.equal(matchEntry(entry({ keywords: ['cat'] }), 'concatenate'), true);
});

// ── 中文否定窗口 ────────────────────────────────────────────────────────

test('否定窗口：不要提起角色A 不命中 角色A', () => {
  const item = entry({ keywords: ['角色A'] });
  assert.equal(matchEntry(item, '不要提起角色A'), false);
});

test('否定窗口：角色A很温柔 命中', () => {
  const item = entry({ keywords: ['角色A'] });
  assert.equal(matchEntry(item, '角色A很温柔'), true);
});

test('否定窗口：前一处被否定后仍能命中后一处', () => {
  const item = entry({ keywords: ['角色A'] });
  assert.equal(matchEntry(item, '不要提角色A，但角色A其实很温柔'), true);
});

test('否定窗口只管 CJK：英文否定词不参与', () => {
  const item = entry({ keywords: ['demo'] });
  assert.equal(matchEntry(item, "don't mention demo"), true);
});

// ── 次级关键词 ──────────────────────────────────────────────────────────

test('次级：AND_ALL 全中才命中', () => {
  const item = entry({ keywords: ['龙'], secondary_keywords: ['火', '冰'], secondary_match_mode: 'AND_ALL' });
  assert.equal(matchEntry(item, '龙 火 冰'), true);
  assert.equal(matchEntry(item, '龙 火'), false);
});

test('次级：NOT_ANY 任何次级命中即否决', () => {
  const item = entry({ keywords: ['龙'], secondary_keywords: ['火'], secondary_match_mode: 'NOT_ANY' });
  assert.equal(matchEntry(item, '龙 水'), true);
  assert.equal(matchEntry(item, '龙 火'), false);
});

test('次级：AND_ANY / NOT_ALL / NONE 各一例', () => {
  const any = entry({ keywords: ['龙'], secondary_keywords: ['火', '冰'], secondary_match_mode: 'AND_ANY' });
  assert.equal(matchEntry(any, '龙 火'), true);
  assert.equal(matchEntry(any, '龙 水'), false);

  const notAll = entry({ keywords: ['龙'], secondary_keywords: ['火', '冰'], secondary_match_mode: 'NOT_ALL' });
  assert.equal(matchEntry(notAll, '龙 火'), true);
  assert.equal(matchEntry(notAll, '龙 火 冰'), false);

  const none = entry({ keywords: ['龙'], secondary_keywords: ['火'], secondary_match_mode: 'NONE' });
  assert.equal(matchEntry(none, '龙 水'), true);
});

test('次级：主词没命中就不看次级', () => {
  const item = entry({ keywords: ['龙'], secondary_keywords: ['火'], secondary_match_mode: 'NOT_ANY' });
  assert.equal(matchEntry(item, '只有火'), false);
});

test('次级：模式非法回落 NONE', () => {
  const item = entry({ keywords: ['龙'], secondary_keywords: ['火'], secondary_match_mode: '乱写' });
  assert.equal(item.secondary_match_mode, 'NONE');
  assert.equal(matchEntry(item, '龙 水'), true);
});

// ── 扫描深度 ────────────────────────────────────────────────────────────

test('扫描深度：0 只扫当前输入', () => {
  assert.equal(buildScanText(['alpha', 'beta', 'gamma'], 0), 'gamma');
});

test('扫描深度：N 取最近 N 条并保持旧到新', () => {
  assert.equal(buildScanText(['alpha', 'beta', 'gamma'], 2), 'beta\ngamma');
  assert.equal(buildScanText(['alpha', 'beta', 'gamma'], 9), 'alpha\nbeta\ngamma');
});

test('扫描深度：空输入不产生扫描文本', () => {
  assert.equal(buildScanText([], 5), '');
});

test('扫描深度：entries 的 scan_depth=0 不吃全局设置，只看当前输入', () => {
  const shallow = entry({ keywords: ['alpha'], scan_depth: 0 });
  const deep = entry({ keywords: ['alpha'], scan_depth: 3 });
  const options = { channel: 'system:append', userTexts: ['alpha', 'beta', 'gamma'] };
  assert.deepEqual(selectEntries([shallow], options), []);
  assert.equal(selectEntries([deep], options).length, 1);
});

// ── 选择与排序 ──────────────────────────────────────────────────────────

test('排序：priority 50/80/30 → 80 在前', () => {
  const entries = [
    entry({ id: 'p50', always_active: true, priority: 50 }),
    entry({ id: 'p80', always_active: true, priority: 80 }),
    entry({ id: 'p30', always_active: true, priority: 30 }),
  ];
  const picked = selectEntries(entries, { channel: 'system:append' });
  assert.deepEqual(picked.map((item) => item.id), ['p80', 'p50', 'p30']);
});

test('排序：同 priority 保持文件顺序', () => {
  const entries = [
    entry({ id: 'first', always_active: true, priority: 80 }),
    entry({ id: 'second', always_active: true, priority: 80 }),
    entry({ id: 'third', always_active: true, priority: 80 }),
  ];
  const picked = selectEntries(entries, { channel: 'system:append' });
  assert.deepEqual(picked.map((item) => item.id), ['first', 'second', 'third']);
});

test('排序：priority 0 视为 50，不排到最末', () => {
  const entries = [
    entry({ id: 'zero', always_active: true, priority: 0 }),
    entry({ id: 'fifty', always_active: true, priority: 50 }),
    entry({ id: 'ten', always_active: true, priority: 10 }),
  ];
  const picked = selectEntries(entries, { channel: 'system:append' });
  // zero 与 fifty 同档（各按 50），文件顺序在前
  assert.deepEqual(picked.map((item) => item.id), ['zero', 'fifty', 'ten']);
});

test('过滤：enabled=false 跳过，常驻与命中分桶后统一排序', () => {
  const entries = [
    entry({ id: 'const20', always_active: true, priority: 20 }),
    entry({ id: 'off', enabled: false, always_active: true, priority: 999 }),
    entry({ id: 'hit90', keywords: ['角色A'], priority: 90 }),
    entry({ id: 'miss', keywords: ['不存在'], priority: 999 }),
  ];
  const picked = selectEntries(entries, { channel: 'system:append', userTexts: ['角色A很温柔'] });
  assert.deepEqual(picked.map((item) => item.id), ['hit90', 'const20']);
});

test('过滤：禁用组整组跳过', () => {
  const entries = [entry({ id: 'a', always_active: true }), entry({ id: 'b', always_active: true })];
  const groups = [normalizeGroup({ id: 'wg_disable', entry_ids: ['a'], enabled: false })];
  const picked = selectEntries(entries, { channel: 'system:append', groups });
  assert.deepEqual(picked.map((item) => item.id), ['b']);
});

test('过滤：条目绑定别的预设时跳过，空绑定保持全局', () => {
  const entries = [
    entry({ id: 'bound', always_active: true, character_card_id: 'tavern' }),
    entry({ id: 'global', always_active: true }),
  ];
  assert.deepEqual(
    selectEntries(entries, { channel: 'system:append', sessionPresetId: 'coder' }).map((item) => item.id),
    ['global'],
  );
  assert.deepEqual(
    selectEntries(entries, { channel: 'system:append', sessionPresetId: 'tavern' }).map((item) => item.id),
    ['bound', 'global'],
  );
});

test('过滤：组级预设绑定生效', () => {
  const entries = [entry({ id: 'in-group', always_active: true })];
  const groups = [normalizeGroup({ id: 'wg_bind', entry_ids: ['in-group'], character_card_ids: ['tavern'] })];
  assert.deepEqual(selectEntries(entries, { channel: 'system:append', groups, sessionPresetId: 'coder' }), []);
  assert.equal(
    selectEntries(entries, { channel: 'system:append', groups, sessionPresetId: 'tavern' }).length,
    1,
  );
});

test('过滤：全局 presetId 不符时整个插件静默', () => {
  const entries = [entry({ id: 'x', always_active: true })];
  assert.deepEqual(
    selectEntries(entries, { channel: 'system:append', pluginPresetId: 'tavern', sessionPresetId: 'coder' }),
    [],
  );
});

test('选择：无条数上限——命中多少就出多少', () => {
  const entries = Array.from({ length: 80 }, (_unused, index) =>
    entry({ id: `n${index}`, always_active: true, priority: index }));
  assert.equal(selectEntries(entries, { channel: 'system:append' }).length, 80);
});

// ── 通道判定 ────────────────────────────────────────────────────────────

test('通道：system/user 按位置分，assistant 与 at_depth 一律降级', () => {
  assert.equal(channelOf(entry({ inject_target: 'system', inject_position: 'prepend' })), 'system:prepend');
  assert.equal(channelOf(entry({ inject_target: 'system', inject_position: 'append' })), 'system:append');
  assert.equal(channelOf(entry({ inject_target: 'user', inject_position: 'prepend' })), 'user:prepend');
  assert.equal(channelOf(entry({ inject_target: 'user', inject_position: 'append' })), 'user:append');
  assert.equal(channelOf(entry({ inject_target: 'assistant', inject_position: 'prepend' })), 'degraded');
  assert.equal(channelOf(entry({ inject_target: 'system', inject_position: 'at_depth' })), 'degraded');
});

test('通道：assistant 强制 at_depth', () => {
  assert.equal(entry({ inject_target: 'assistant', inject_position: 'append' }).inject_position, 'at_depth');
});

// ── 渲染 ────────────────────────────────────────────────────────────────

test('渲染：name 里的 " 与 < 被转义', () => {
  const block = renderBlock([entry({ name: 'a"b<c&d', content: '正文' })]);
  assert.equal(block, '<worldbook>\n<entry name="a&quot;b&lt;c&amp;d">\n正文\n</entry>\n</worldbook>');
});

test('渲染：空结果返回空串（不产生块）', () => {
  assert.equal(renderBlock([]), '');
  assert.equal(renderBlock(null), '');
  assert.equal(renderDegradedBlock([]), '');
});

test('渲染：无缩进、条目间无空行、按传入顺序', () => {
  const block = renderBlock([
    entry({ name: '一', content: 'A' }),
    entry({ name: '二', content: 'B' }),
  ]);
  assert.equal(
    block,
    '<worldbook>\n<entry name="一">\nA\n</entry>\n<entry name="二">\nB\n</entry>\n</worldbook>',
  );
});

test('渲染：降级块带 target="assistant" 与原 depth', () => {
  const block = renderDegradedBlock([
    entry({ name: '降级', content: '正文', inject_target: 'assistant', insertion_depth: 4 }),
  ]);
  assert.ok(block.includes('<entry name="降级" target="assistant" depth="4">'), block);
});

test('转义：& 只转一次（先 & 后引号）', () => {
  assert.equal(escapeAttribute('&quot;'), '&amp;quot;');
});

// ── 数据模型 ────────────────────────────────────────────────────────────

test('设置：丢弃 maxEntries / tokenBudget，只保留已知字段', () => {
  const settings = normalizeSettings({
    enabled: false,
    presetId: '  tavern  ',
    scanDepth: 5,
    userInjectionInMessage: true,
    injectIntoSubagents: true,
    maxEntries: 32,
    tokenBudget: 6000,
  });
  assert.deepEqual(settings, {
    enabled: false,
    presetId: 'tavern',
    scanDepth: 5,
    userInjectionInMessage: true,
    injectIntoSubagents: true,
  });
});

test('设置：缺省值与非法值', () => {
  const defaults = {
    enabled: true,
    presetId: '',
    scanDepth: 12,
    userInjectionInMessage: false,
    injectIntoSubagents: false,
  };
  assert.deepEqual(normalizeSettings({}), defaults);
  assert.deepEqual(normalizeSettings({ scanDepth: 'abc' }), defaults);
  assert.equal(normalizeSettings({ scanDepth: -3 }).scanDepth, 0);
  // 只有显式 true 才打开：字符串 'true' 之类的宽松输入不算
  assert.equal(normalizeSettings({ userInjectionInMessage: 'true' }).userInjectionInMessage, false);
  assert.equal(normalizeSettings({ injectIntoSubagents: 'true' }).injectIntoSubagents, false);
});

test('条目：默认值严格照 DESIGN §2', () => {
  const item = normalizeEntry({ name: 'x' });
  assert.equal(item.content, '');
  assert.deepEqual(item.keywords, []);
  assert.equal(item.is_regex, false);
  assert.equal(item.case_sensitive, false);
  assert.equal(item.whole_word, false);
  assert.equal(item.always_active, false);
  assert.equal(item.enabled, true);
  assert.equal(item.priority, 50);
  assert.equal(item.scan_depth, 0);
  assert.equal(item.inject_target, 'system');
  assert.equal(item.inject_position, 'append');
  assert.equal(item.insertion_depth, 0);
  assert.equal(item.character_card_id, '');
  assert.deepEqual(item.secondary_keywords, []);
  assert.equal(item.secondary_match_mode, 'NONE');
  assert.match(item.id, /^wb_/);
});

test('条目：关键词字符串按逗号拆，非法枚举回落默认', () => {
  const item = normalizeEntry({
    keywords: '一，二, 三',
    inject_target: '乱写',
    inject_position: '乱写',
    secondary_match_mode: 'and_all',
  });
  assert.deepEqual(item.keywords, ['一', '二', '三']);
  assert.equal(item.inject_target, 'system');
  assert.equal(item.inject_position, 'append');
  assert.equal(item.secondary_match_mode, 'AND_ALL');
});

test('分组：entry_ids 去重、默认启用', () => {
  const group = normalizeGroup({ name: '组', entry_ids: ['a', 'a', 'b', ''] });
  assert.deepEqual(group.entry_ids, ['a', 'b']);
  assert.equal(group.enabled, true);
  assert.match(group.id, /^wg_/);
});
