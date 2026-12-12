/**
 * dsh-worldbook —— 客户端半边（浏览器面板）
 *
 * 数据流：面板 ⇄ 同源 `/api/worldbook/*` ⇄ 宿主半边的原子写文件。
 * 本文件不碰 `index.js`（宿主侧已完工）：Client 半改完只要**刷新页面**就生效，不用重启 DSH。
 *
 * 结构（三块，顺序固定）：
 *   一、纯逻辑层 —— 不依赖 React / DOM，只为「能单测」。测试直接读 `factory.__pure`。
 *   二、样式    —— 一个字符串常量，由组件渲染成 <style> 元素（卸载即移除，不污染全局）。
 *   三、客户端模块 —— React 组件 + 请求层 + 侧栏/主槽位注册。
 *
 * 视觉契约见 VISUAL.md：颜色只准取 B 表令牌（写法 var(令牌, 兜底值)），
 * 选中态只由「底色 + 3px 左条」表达，box-shadow 只出现在浮层（菜单/确认框）。
 */

// ══════════════════════════════════════════════════════════════════════
// 一、纯逻辑层
// ══════════════════════════════════════════════════════════════════════

const INJECT_TARGETS = ['system', 'user', 'assistant'];
const INJECT_POSITIONS = ['prepend', 'append', 'at_depth'];
const SECONDARY_MODES = ['NONE', 'AND_ANY', 'AND_ALL', 'NOT_ANY', 'NOT_ALL'];
const SECONDARY_MODE_LABELS = {
  NONE: '不使用',
  AND_ANY: '任一命中',
  AND_ALL: '全部命中',
  NOT_ANY: '全不命中',
  NOT_ALL: '非全部命中',
};
const POSITION_LABELS = { prepend: '开头', append: '结尾', at_depth: '按深度插入' };
const TARGET_LABELS = { system: 'system', user: 'user', assistant: 'assistant' };

/**
 * 时间线最多画到「倒数第 20 条」。再深也只是示意，画不下 20 格会被挤成一条线；
 * 真正的上限在宿主那边（数据本身不截断），这里只截显示值。
 */
const TIMELINE_MAX_DEPTH = 20;

const DIAGRAM_LABEL = {
  system: '系统提示词 · 每轮注入',
  user: '你的消息 · 会出现在对话记录里',
  timeline: '系统段模拟 · 非真实历史插入',
};

const DIAGRAM_HINT = {
  system: '条目块会作为系统提示词的一个段落，每轮随请求一起发送。',
  user: '条目块会并入你发出的用户消息，并随消息一起写入会话记录。',
  timeline: 'DSH 下以系统提示词段落模拟，不改变历史。',
};

const STALE_BINDING_HINT = '此绑定指向的预设已不存在，该条目/分组当前不会生效。';
const UNVERIFIED_BINDING_HINT = '宿主没有返回预设列表（服务可能未就绪），无法校验这个绑定；下拉已禁用。';

/** 关键词：中英文逗号、顿号、换行都算分隔；去空、去重、保留原顺序。 */
function splitKeywords(text) {
  const source = typeof text === 'string' ? text : '';
  const seen = new Set();
  const out = [];
  for (const piece of source.split(/[,，、\n]+/)) {
    const word = piece.trim();
    if (!word || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
  }
  return out;
}

/** 显示层统一用中文逗号：与 DESIGN §2 的「UI 层用『，』连接」一致。 */
function joinKeywords(list) {
  if (!Array.isArray(list)) return '';
  return list.filter((item) => typeof item === 'string' && item.trim()).join('，');
}

/**
 * 列表行的关键词摘要：最多 3 个，正则条目在摘要前加 `.*`（VISUAL §E：正则不换色）。
 * 常驻条目没有关键词时给「常驻激活」，否则给「无关键词」——空字符串会让行看起来坏了。
 */
function keywordSummary(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const keywords = Array.isArray(source.keywords)
    ? source.keywords.filter((item) => typeof item === 'string' && item.trim())
    : [];
  if (keywords.length === 0) return source.always_active === true ? '常驻激活' : '无关键词';
  const prefix = source.is_regex === true ? '.* ' : '';
  return prefix + keywords.slice(0, 3).join(' · ');
}

/**
 * token 估算：中日韩字符按 2/3 token、其余按 1/4 token。
 * 只是列表右侧那个 ≈ 数字，别拿它当预算——DESIGN §1 明确去掉了 token 预算。
 */
function estimateTokens(text) {
  const source = typeof text === 'string' ? text : '';
  if (!source) return 0;
  let cjk = 0;
  let rest = 0;
  const pattern = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  for (const char of source) {
    if (pattern.test(char)) cjk += 1;
    else rest += 1;
  }
  return Math.ceil((cjk * 2) / 3 + rest / 4);
}

function formatCount(value) {
  const numeric = Math.trunc(Number(value));
  if (!Number.isFinite(numeric)) return '0';
  return String(numeric).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function clampDepth(value) {
  const numeric = Math.trunc(Number(value));
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(TIMELINE_MAX_DEPTH, Math.max(0, numeric));
}

/**
 * 注入示意（DESIGN §6.4 / VISUAL §F 的纯函数版）。
 *
 * 只做「画哪种形态」的判定，不画东西：UI 与 /preview 用的是同一条规则，
 * 这样「示意说的」和「真的做的」不会分叉。
 */
function computeDiagram(entry, userInMessage = false) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const target = INJECT_TARGETS.includes(source.inject_target) ? source.inject_target : 'system';
  const position = INJECT_POSITIONS.includes(source.inject_position) ? source.inject_position : 'append';
  const isTimeline = target === 'assistant' || position === 'at_depth';
  // 「写进对话消息」没打开时，user 目标其实落在系统段：示意必须画系统段，
  // 否则用户会以为自己配的位置生效了，然后在对话里找不到任何东西。
  const hiddenUser = target === 'user' && !userInMessage;
  const kind = isTimeline ? 'timeline' : target === 'user' && userInMessage ? 'user' : 'system';
  const depth = clampDepth(source.insertion_depth);
  return {
    kind,
    target,
    position,
    depth,
    // assistant / at_depth 在 DSH 里没有合法落点，只能降级成系统段——必须让用户看见
    degraded: isTimeline,
    // user 目标会随消息落盘，必须提示「会出现在对话记录里」
    persisted: kind === 'user',
    // user 目标但被改到系统段：详情里要说明它不在对话里显示
    hiddenUser,
  };
}

/** 时间线下方那行说明。深度 0 等于「历史末尾」，别写成「倒数第 0 条」。 */
function timelineCaption(depth) {
  const value = clampDepth(depth);
  return value > 0 ? `在这里插入（倒数第 ${value} 条之前）` : '在这里插入（历史末尾）';
}

/**
 * 脏计数用的「内容指纹」。
 *
 * 刻意不比 id / created_at / updated_at：改一个字段就顺手刷 updated_at 是正常的，
 * 但那不代表有未保存内容；否则「N 处未保存」会永远消不掉。
 */
function entryFingerprint(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  return JSON.stringify([
    source.name == null ? '' : String(source.name),
    source.content == null ? '' : String(source.content),
    Array.isArray(source.keywords) ? source.keywords : [],
    source.is_regex === true,
    source.case_sensitive === true,
    source.whole_word === true,
    source.always_active === true,
    source.enabled !== false,
    Number(source.priority) || 0,
    Number(source.scan_depth) || 0,
    source.inject_target || 'system',
    source.inject_position || 'append',
    Number(source.insertion_depth) || 0,
    source.character_card_id == null ? '' : String(source.character_card_id),
    Array.isArray(source.secondary_keywords) ? source.secondary_keywords : [],
    source.secondary_match_mode || 'NONE',
  ]);
}

function groupFingerprint(group) {
  const source = group && typeof group === 'object' ? group : {};
  return JSON.stringify([
    source.name == null ? '' : String(source.name),
    Array.isArray(source.entry_ids) ? source.entry_ids : [],
    Array.isArray(source.character_card_ids) ? source.character_card_ids : [],
    source.enabled !== false,
  ]);
}

function settingsFingerprint(settings) {
  const source = settings && typeof settings === 'object' ? settings : {};
  return JSON.stringify([
    source.enabled !== false,
    source.presetId == null ? '' : String(source.presetId),
    Number(source.scanDepth) || 0,
  ]);
}

/**
 * 未保存处数：按「条目/分组/设置项」逐个体统计，不是按敲键盘次数。
 * 改了再改回去 = 0 处，这样数字跟「保存后会写什么」一致，不会虚高。
 */
function countDirty(current, saved) {
  const cur = current && typeof current === 'object' ? current : {};
  const base = saved && typeof saved === 'object' ? saved : {};
  let dirty = 0;

  const countList = (curList, baseList, fingerprint) => {
    const currentItems = Array.isArray(curList) ? curList : [];
    const baseItems = Array.isArray(baseList) ? baseList : [];
    const baseById = new Map();
    for (const item of baseItems) {
      if (item && typeof item.id === 'string') baseById.set(item.id, item);
    }
    const seen = new Set();
    for (const item of currentItems) {
      if (!item || typeof item.id !== 'string') continue;
      seen.add(item.id);
      const before = baseById.get(item.id);
      if (!before || fingerprint(item) !== fingerprint(before)) dirty += 1;
    }
    for (const item of baseItems) {
      if (item && typeof item.id === 'string' && !seen.has(item.id)) dirty += 1;
    }
  };

  countList(cur.entries, base.entries, entryFingerprint);
  countList(cur.groups, base.groups, groupFingerprint);

  const curSettings = cur.settings && typeof cur.settings === 'object' ? cur.settings : {};
  const baseSettings = base.settings && typeof base.settings === 'object' ? base.settings : {};
  for (const key of ['enabled', 'presetId', 'scanDepth']) {
    if ((curSettings[key] ?? null) !== (baseSettings[key] ?? null)) dirty += 1;
  }
  return dirty;
}

/**
 * 搜索：只搜 name + keywords + 绑定预设 id，**不搜 content**（DESIGN §6.2）。
 * 搜索正文会让人以为匹配规则也看正文，那是两回事。
 */
function searchEntries(entries, query) {
  const list = Array.isArray(entries) ? entries : [];
  const keyword = String(query == null ? '' : query).trim().toLowerCase();
  if (!keyword) return list;
  return list.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const haystack = [];
    if (typeof entry.name === 'string') haystack.push(entry.name);
    if (Array.isArray(entry.keywords)) {
      for (const word of entry.keywords) if (typeof word === 'string') haystack.push(word);
    }
    if (typeof entry.character_card_id === 'string') haystack.push(entry.character_card_id);
    return haystack.some((text) => text.toLowerCase().includes(keyword));
  });
}

/**
 * 分组视图：分组按文件顺序在前，**未分组固定最后一节**。
 * 同一个条目被多个组引用时只归第一个组（宿主那边禁用组是取并集，但列表里重复行更糟）。
 * 空组保留：否则新建完分组却看不到它，就没法给它改名字。
 */
function buildGroups(entries, groups) {
  const list = Array.isArray(entries) ? entries : [];
  const groupList = Array.isArray(groups) ? groups : [];
  const byId = new Map();
  for (const entry of list) if (entry && typeof entry.id === 'string') byId.set(entry.id, entry);
  const used = new Set();
  const sections = groupList.map((group) => {
    const ids = Array.isArray(group.entry_ids) ? group.entry_ids : [];
    const items = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry || used.has(id)) continue;
      used.add(id);
      items.push(entry);
    }
    return { group, entries: items };
  });
  const ungrouped = list.filter((entry) => entry && !used.has(entry.id));
  return { sections, ungrouped };
}

function groupOfEntry(entryId, groups) {
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group) continue;
    const ids = Array.isArray(group.entry_ids) ? group.entry_ids : [];
    if (ids.includes(entryId)) return group;
  }
  return null;
}

// ── 绑定预设（本次新增：真下拉 + 三态徽标）────────────────────────────
//
// 语义（宿主 index.js 的 matchesPresetBinding 同款，这里只做显示）：
//   1. 条目级 character_card_id 非空 → 只看它
//   2. 否则看所属组的 character_card_ids → 看在不在里面
//   3. 两级都空 → 全局
// 预设列表为空时（宿主服务没就绪）不判失效，标成 unverified：否则一屏都是假的「失效」。

function bindingIds(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item == null ? '' : item).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

function resolveBinding(value, presets) {
  const ids = bindingIds(value);
  if (ids.length === 0) return { state: 'none', ids: [], known: [], unknown: [], names: [] };
  const list = Array.isArray(presets) ? presets : [];
  const byId = new Map();
  for (const preset of list) {
    if (preset && typeof preset.id === 'string') byId.set(preset.id, preset);
  }
  const known = [];
  const unknown = [];
  for (const id of ids) {
    const preset = byId.get(id);
    if (preset) {
      const name = typeof preset.name === 'string' && preset.name.trim() ? preset.name.trim() : id;
      known.push({ id, name });
    } else {
      unknown.push(id);
    }
  }
  if (list.length === 0) {
    return { state: 'unverified', ids, known, unknown, names: ids };
  }
  if (known.length === 0) return { state: 'stale', ids, known, unknown, names: unknown };
  return { state: 'bound', ids, known, unknown, names: known.map((item) => item.name).concat(unknown) };
}

function effectiveEntryBinding(entry, group, presets) {
  const own = resolveBinding(entry ? entry.character_card_id : '', presets);
  if (own.state !== 'none') return { ...own, source: 'entry' };
  const fromGroup = resolveBinding(group ? group.character_card_ids : '', presets);
  if (fromGroup.state !== 'none') return { ...fromGroup, source: 'group' };
  return { ...own, source: 'none' };
}

function bindingLabel(binding) {
  const resolved = binding && typeof binding === 'object' ? binding : { state: 'none' };
  if (resolved.state === 'none') return '全局';
  if (resolved.state === 'stale') {
    return '失效：' + (resolved.unknown && resolved.unknown.length ? resolved.unknown.join('、') : '未知预设');
  }
  return (resolved.names || []).join('、') || '全局';
}

function bindingHint(binding) {
  const resolved = binding && typeof binding === 'object' ? binding : { state: 'none' };
  if (resolved.state === 'stale') return STALE_BINDING_HINT;
  if (resolved.state === 'unverified') return UNVERIFIED_BINDING_HINT;
  if (resolved.state === 'bound') {
    const names = (resolved.names || []).join('、');
    return `只在预设「${names}」的会话里生效；其它会话跳过。`;
  }
  return '全局：所有会话都参与匹配。';
}

// ── 数据归一化（宿主返回什么都不能让面板白屏）──────────────────────────

function fillEntry(raw, index) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const fallbackId = `wb_recovered_${index == null ? 0 : index}`;
  return {
    id: typeof source.id === 'string' && source.id ? source.id : fallbackId,
    name: source.name == null ? '' : String(source.name),
    content: source.content == null ? '' : String(source.content),
    keywords: Array.isArray(source.keywords) ? source.keywords.map((item) => String(item)).filter(Boolean) : [],
    is_regex: source.is_regex === true,
    case_sensitive: source.case_sensitive === true,
    whole_word: source.whole_word === true,
    always_active: source.always_active === true,
    enabled: source.enabled !== false,
    priority: Number.isFinite(Number(source.priority)) ? Number(source.priority) : 50,
    scan_depth: Math.max(0, Math.trunc(Number(source.scan_depth) || 0)),
    inject_target: INJECT_TARGETS.includes(source.inject_target) ? source.inject_target : 'system',
    inject_position: INJECT_POSITIONS.includes(source.inject_position) ? source.inject_position : 'append',
    insertion_depth: Math.max(0, Math.trunc(Number(source.insertion_depth) || 0)),
    character_card_id: typeof source.character_card_id === 'string' ? source.character_card_id.trim() : '',
    secondary_keywords: Array.isArray(source.secondary_keywords)
      ? source.secondary_keywords.map((item) => String(item)).filter(Boolean)
      : [],
    secondary_match_mode: SECONDARY_MODES.includes(source.secondary_match_mode)
      ? source.secondary_match_mode
      : 'NONE',
    created_at: typeof source.created_at === 'string' ? source.created_at : '',
    updated_at: typeof source.updated_at === 'string' ? source.updated_at : '',
  };
}

function fillGroup(raw, index) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    id: typeof source.id === 'string' && source.id ? source.id : `wg_recovered_${index == null ? 0 : index}`,
    name: source.name == null ? '' : String(source.name),
    entry_ids: Array.isArray(source.entry_ids) ? source.entry_ids.map((item) => String(item)).filter(Boolean) : [],
    character_card_ids: Array.isArray(source.character_card_ids)
      ? source.character_card_ids.map((item) => String(item).trim()).filter(Boolean)
      : [],
    enabled: source.enabled !== false,
    created_at: typeof source.created_at === 'string' ? source.created_at : '',
    updated_at: typeof source.updated_at === 'string' ? source.updated_at : '',
  };
}

function fillSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const rawDepth = source.scanDepth;
  const numeric = Number(rawDepth);
  const scanDepth =
    rawDepth === undefined || rawDepth === null || rawDepth === '' || !Number.isFinite(numeric)
      ? 12
      : Math.min(200, Math.max(0, Math.trunc(numeric)));
  return {
    enabled: source.enabled !== false,
    presetId: typeof source.presetId === 'string' ? source.presetId : '',
    scanDepth,
  };
}

function normalizeState(data) {
  const source = data && typeof data === 'object' ? data : {};
  return {
    entries: Array.isArray(source.entries) ? source.entries.map(fillEntry) : [],
    groups: Array.isArray(source.groups) ? source.groups.map(fillGroup) : [],
    settings: fillSettings(source.settings),
    dataDir: typeof source.dataDir === 'string' ? source.dataDir : '',
  };
}

function normalizePresets(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const list = Array.isArray(source.presets) ? source.presets : [];
  const seen = new Set();
  const out = [];
  for (const preset of list) {
    if (!preset || typeof preset !== 'object') continue;
    const id = typeof preset.id === 'string' ? preset.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof preset.name === 'string' && preset.name.trim() ? preset.name.trim() : id;
    out.push({ id, name, description: typeof preset.description === 'string' ? preset.description : '' });
  }
  return out;
}

/**
 * 宿主统一返回 { ok, data } / { ok:false, error }。
 * 这里把「不是 JSON」「没有 ok」「ok 但 data 缺失」都翻译成一句人话，
 * 面板只在拿到 ok:false 时把它显示出来，绝不静默。
 */
function readApiPayload(payload, status) {
  const statusText = Number.isFinite(Number(status)) ? `HTTP ${Number(status)}` : '无响应状态';
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: `${statusText}：返回内容不是 JSON（可能命中了别的路由）` };
  }
  if (payload.ok === true) return { ok: true, data: payload.data === undefined ? null : payload.data };
  const message =
    typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : '宿主返回失败但没有给出原因';
  return { ok: false, error: `${statusText}：${message}` };
}

/**
 * 即时落盘（条目/分组开关）的应答合并。
 *
 * 请求在飞的时候用户可能又改了别的字段：只把「发出去时是什么、现在还是什么」的条目换成
 * 服务端归一化后的版本，本地新改动和请求期间新增的条目原样保留——否则一次开关会把正在编辑的字吞掉。
 */
function mergeCanonical(current, sent, canonical, fingerprint) {
  const hash = typeof fingerprint === 'function' ? fingerprint : entryFingerprint;
  const sentById = new Map();
  for (const item of Array.isArray(sent) ? sent : []) {
    if (item && typeof item.id === 'string') sentById.set(item.id, item);
  }
  const canonicalById = new Map();
  for (const item of Array.isArray(canonical) ? canonical : []) {
    if (item && typeof item.id === 'string') canonicalById.set(item.id, item);
  }
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(current) ? current : []) {
    if (!item || typeof item.id !== 'string') continue;
    seen.add(item.id);
    const outbound = sentById.get(item.id);
    const server = canonicalById.get(item.id);
    if (!outbound || !server) {
      out.push(item);
      continue;
    }
    out.push(hash(item) === hash(outbound) ? server : item);
  }
  for (const item of Array.isArray(canonical) ? canonical : []) {
    if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
    out.push(item);
  }
  return out;
}

/**
 * 字段变更的唯一入口。assistant 目标必须落成 at_depth：
 * 宿主 normalizeEntry 里也是这么强制的，UI 只是提前把话说明白，不让用户选一个不存在的组合。
 */
function patchEntryField(entry, field, value) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const next = { ...source, [field]: value };
  if (field === 'inject_target' && value === 'assistant') next.inject_position = 'at_depth';
  return next;
}

const PURE = Object.freeze({
  INJECT_TARGETS,
  INJECT_POSITIONS,
  SECONDARY_MODES,
  SECONDARY_MODE_LABELS,
  POSITION_LABELS,
  TARGET_LABELS,
  TIMELINE_MAX_DEPTH,
  DIAGRAM_LABEL,
  DIAGRAM_HINT,
  STALE_BINDING_HINT,
  UNVERIFIED_BINDING_HINT,
  splitKeywords,
  joinKeywords,
  keywordSummary,
  estimateTokens,
  formatCount,
  clampDepth,
  computeDiagram,
  timelineCaption,
  entryFingerprint,
  groupFingerprint,
  settingsFingerprint,
  countDirty,
  searchEntries,
  buildGroups,
  groupOfEntry,
  fillEntry,
  fillGroup,
  fillSettings,
  normalizeState,
  normalizePresets,
  readApiPayload,
  bindingIds,
  resolveBinding,
  effectiveEntryBinding,
  bindingLabel,
  bindingHint,
  mergeCanonical,
  patchEntryField,
});

// ══════════════════════════════════════════════════════════════════════
// 二、样式
// ══════════════════════════════════════════════════════════════════════
//
// 全部颜色取 VISUAL.md §B 的令牌，写成 var(令牌, 兜底值)：宿主不注入也不会崩。
// 类名统一 `wb-` 前缀；窄态用容器查询（@container）而不是 @media——面板在侧栏里宽度由容器决定，
// 跟视口没关系。

const STYLES = `

/* ── 骨架 ───────────────────────────────────────────────────────────── */
.wb-root, .wb-root * { box-sizing: border-box; }
.wb-root {
  container: wb / inline-size;
  position: relative;
  display: flex;
  flex-direction: column;
  /* 主槽位若是 flex 容器，flex 生效；否则靠 height:100% 撑满，两条路都留着 */
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  min-width: 0;
  padding: 16px;
  gap: 12px;
  overflow: hidden;
  background: var(--dsw-alias-bg-base, #151517);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font-family: var(--dsw-font-family-text, system-ui, -apple-system, "Segoe UI", sans-serif);
  font-size: 13px;
  line-height: 20px;
}
.wb-root :focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, #8e97f8);
  outline-offset: 2px;
}
.wb-spacer { flex: 1 1 auto; }
.wb-icon { display: block; flex: none; }

/* ── 头部 ───────────────────────────────────────────────────────────── */
.wb-head { flex: none; display: flex; align-items: center; gap: 8px; min-height: 44px; min-width: 0; }
.wb-title {
  margin: 0;
  font-size: 17px;
  line-height: 24px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #e8e9ec);
  white-space: nowrap;
}
.wb-count {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  white-space: nowrap;
}
.wb-dirty {
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-state-warn-primary, #e3b341);
  white-space: nowrap;
}
.wb-notice-row { flex: 0 1 auto; display: flex; min-width: 0; max-width: 42ch; overflow: hidden; }
.wb-notice {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 0 2px;
  font-size: 12px;
  line-height: 16px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.wb-notice--error { color: var(--dsw-alias-state-error-primary, #f0616d); }
.wb-notice--ok { color: var(--dsw-alias-label-secondary, #a6aab3); }
.wb-notice-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* 总开关关闭时的提示条：用语义警告色，不占强调色名额 */
.wb-banner {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e3b341) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e3b341) 12%, transparent);
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font-size: 12px;
  line-height: 16px;
  min-width: 0;
}
.wb-banner .wb-icon { color: var(--dsw-alias-state-warn-primary, #e3b341); }
.wb-banner-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ── 按钮 ───────────────────────────────────────────────────────────── */
.wb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.10));
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  cursor: pointer;
  white-space: nowrap;
  transition: background .12s, color .12s, border-color .12s;
}
.wb-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.05));
  color: var(--dsw-alias-label-primary, #e8e9ec);
}
.wb-btn:disabled { opacity: .45; cursor: default; }
.wb-btn--primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, #4176e6);
  color: var(--dsw-alias-label-on-color, #ffffff);
}
.wb-btn--primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-fill, #4176e6);
  filter: brightness(1.08);
  color: var(--dsw-alias-label-on-color, #ffffff);
}
.wb-btn--ghost, .wb-btn--icon { border-color: transparent; }
.wb-btn--icon { width: 32px; padding: 0; }
.wb-btn--sm { height: 26px; padding: 0 8px; font-size: 12px; line-height: 16px; border-radius: 6px; gap: 4px; }
.wb-btn--sm.wb-btn--icon { width: 26px; padding: 0; }
.wb-btn--danger {
  color: var(--dsw-alias-state-error-primary, #f0616d);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f0616d) 45%, transparent);
}
.wb-btn--danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f0616d) 12%, transparent);
  color: var(--dsw-alias-state-error-primary, #f0616d);
}
.wb-back { display: none; }

/* ── 工具栏 ─────────────────────────────────────────────────────────── */
.wb-toolbar { flex: none; display: flex; align-items: center; gap: 8px; min-width: 0; }
/* 搜索框不铺满整条工具栏：1750px 宽下铺满会把「新建条目」推到天边，看起来像两件不相干的东西 */
.wb-search { position: relative; display: flex; align-items: center; flex: 0 1 420px; min-width: 200px; }
.wb-search .wb-icon {
  position: absolute;
  left: 9px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  pointer-events: none;
}
.wb-search input {
  width: 100%;
  height: 32px;
  padding: 0 30px 0 30px;
  border: 1px solid var(--dsw-alias-border-l3, #646a7a);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, #232324);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font: inherit;
  font-size: 13px;
}
.wb-search input::placeholder { color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-search input:focus-visible { outline-offset: -2px; }
.wb-search-clear {
  position: absolute;
  right: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888d97);
  cursor: pointer;
}
.wb-search-clear:hover { color: var(--dsw-alias-label-primary, #e8e9ec); }

/* ── 双栏 ───────────────────────────────────────────────────────────── */
.wb-body { display: flex; flex: 1 1 auto; min-height: 0; min-width: 0; gap: 16px; }
.wb-listpane {
  flex: 0 0 280px;
  width: 280px;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-layer-1, #1b1c1f);
  border: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  border-radius: 10px;
  overflow: hidden;
}
.wb-listhead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  min-width: 0;
}
.wb-listhead-label {
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  letter-spacing: .04em;
  color: var(--dsw-alias-label-tertiary, #888d97);
  white-space: nowrap;
}
.wb-listbody {
  flex: 1 1 auto;
  min-height: 0;
  padding: 6px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.wb-group { display: flex; flex-direction: column; gap: 2px; padding-bottom: 4px; }
.wb-grouphead {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 3px;
  height: 28px;
  padding: 0 2px;
  background: var(--dsw-alias-bg-layer-1, #1b1c1f);
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  min-width: 0;
}
.wb-gtoggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888d97);
  cursor: pointer;
  flex: none;
}
.wb-gtoggle:hover { color: var(--dsw-alias-label-primary, #e8e9ec); }
.wb-gtoggle .wb-icon { transition: transform .12s; }
.wb-gtoggle[aria-expanded='false'] .wb-icon { transform: rotate(-90deg); }
.wb-gname {
  flex: 1 1 auto;
  min-width: 0;
  height: 20px;
  padding: 0 2px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font: inherit;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  letter-spacing: .04em;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-gname:hover { color: var(--dsw-alias-label-primary, #e8e9ec); }
.wb-gname--static, .wb-gname--static:hover { color: var(--dsw-alias-label-tertiary, #888d97); cursor: default; }
.wb-gcount {
  flex: none;
  padding: 0 2px;
  font-family: var(--dsw-font-family-code, ui-monospace, Consolas);
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  font-variant-numeric: tabular-nums;
}
/* 组头一级动作簇（加条目 / 重命名 / 更多）：
   28px 的组头塞不下 32px 的常规图标按钮，所以单开一档 20×20 紧凑按钮，
   间距用 2px 细调（VISUAL §D 的「细调用 2」），颜色三级 → hover 一级。 */
.wb-gacts { display: flex; align-items: center; gap: 2px; flex: none; }
.wb-gact {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888d97);
  cursor: pointer;
  flex: none;
  transition: color .12s;
}
.wb-gact:hover { color: var(--dsw-alias-label-primary, #e8e9ec); }
.wb-gact:focus-visible { outline-offset: 0; }

/* ── 列表行（骨架照 VISUAL §E，内部双行照 DESIGN §6.1「40px 双行」）──── */
.wb-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 40px;
  padding: 0 12px 0 8px;
  border-radius: 8px;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font: inherit;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: background .12s, color .12s;
}
.wb-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.05)); }
.wb-row[aria-selected='true'] {
  background: var(--dsw-alias-interactive-bg-active, rgba(255,255,255,.08));
  color: var(--dsw-alias-label-primary, #e8e9ec);
}
.wb-row[aria-selected='true']::before {
  content: '';
  position: absolute;
  left: 0;
  top: 4px;
  bottom: 4px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--dsw-static-deepseek-450, #5686fe);
}
.wb-row:focus-visible { outline-offset: -2px; }
/* 绑定失效：整行降到 60%，行尾再加一个小警告图标；禁用行（40%）优先 */
.wb-row[data-binding='stale'] { opacity: .6; }
.wb-row[data-disabled='true'] { opacity: .4; }
.wb-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary, #46c46a);
}
.wb-row[data-always='true'] .wb-dot { background: var(--dsw-static-deepseek-450, #5686fe); }
.wb-rowtext { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.wb-rowname {
  font-size: 14px;
  line-height: 18px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-rowname.is-empty { font-weight: 400; color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-row[aria-selected='true'] .wb-rowname.is-empty { color: var(--dsw-alias-label-secondary, #a6aab3); }
.wb-rowmeta {
  font-size: 12px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 三级文字不允许进选中行（VISUAL §C），选中时整体升到二级 */
.wb-row[aria-selected='true'] .wb-rowmeta { color: var(--dsw-alias-label-secondary, #a6aab3); }
.wb-tokens {
  flex: none;
  font-family: var(--dsw-font-family-code, ui-monospace, Consolas);
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  font-variant-numeric: tabular-nums;
}
.wb-rowwarn { flex: none; display: inline-flex; color: var(--dsw-alias-state-warn-primary, #e3b341); }

/* ── 绑定徽标（三态）────────────────────────────────────────────────── */
.wb-bind {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  height: 20px;
  padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  overflow: hidden;
  white-space: nowrap;
}
/* 绑定中：强调底 + 强调边（VISUAL §F 的条目块同款），不额外引入色相 */
.wb-bind[data-state='bound'] {
  border-color: var(--dsw-static-deepseek-450, #5686fe);
  background: rgba(86,134,254,.18);
  background: color-mix(in srgb, var(--dsw-static-deepseek-450, #5686fe) 18%, transparent);
  color: var(--dsw-alias-label-primary, #e8e9ec);
}
.wb-bind[data-state='stale'] {
  border-color: var(--dsw-alias-state-warn-primary, #e3b341);
  color: var(--dsw-alias-state-warn-primary, #e3b341);
}
.wb-bind[data-state='unverified'] { border-style: dashed; color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-bind-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-bind--compact { max-width: 64px; flex: none; }

/* ── 详情 ───────────────────────────────────────────────────────────── */
.wb-detailpane {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  border-radius: 10px;
  background: var(--dsw-alias-bg-base, #151517);
  overflow: hidden;
}
.wb-detailhead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  min-width: 0;
}
.wb-detailtitle {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #e8e9ec);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-detailbody {
  flex: 1 1 auto;
  min-height: 0;
  padding: 0 16px 40px;
  overflow-y: auto;
  scrollbar-width: thin;
}
/* 详情区在 1400px 宽下会把输入框拉成一整行，长行难读、眼睛回扫成本高。
   限制阅读宽度后右边留白，是设置页的常规做法。 */
.wb-detailbody > * { max-width: 780px; }
.wb-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
}
.wb-section:last-child { border-bottom: 0; }
.wb-section-title {
  margin: 0;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  letter-spacing: .04em;
  color: var(--dsw-alias-label-tertiary, #888d97);
}
.wb-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.wb-field-label { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary, #a6aab3); }
.wb-field-hint { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-field-hint--warn { color: var(--dsw-alias-state-warn-primary, #e3b341); }
.wb-input {
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l3, #646a7a);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, #232324);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font: inherit;
  font-size: 14px;
}
.wb-input::placeholder { color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-input:focus-visible { outline-offset: -1px; }
.wb-input--num { max-width: 120px; font-family: var(--dsw-font-family-code, ui-monospace, Consolas); font-size: 13px; }
.wb-select {
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l3, #646a7a);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, #232324);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font: inherit;
  font-size: 13px;
  min-width: 0;
}
.wb-select:disabled { opacity: .55; cursor: default; }
.wb-textarea {
  width: 100%;
  min-height: 220px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l3, #646a7a);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, #232324);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font-family: var(--dsw-font-family-text, system-ui, -apple-system, "Segoe UI", sans-serif);
  font-size: 13px;
  line-height: 20px;
  resize: vertical;
}
.wb-textarea::placeholder { color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-textarea:focus-visible { outline-offset: -1px; }
.wb-grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px 24px; }
.wb-toggle-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 2px 24px; }
.wb-toggle { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 32px; }
.wb-toggle-label { font-size: 14px; line-height: 20px; color: var(--dsw-alias-label-primary, #e8e9ec); }

/* ── 开关（on 态用强调底，不做实心大色块：强填充同屏 ≤3 处）──────────── */
.wb-switch { position: relative; display: inline-flex; flex: none; width: 36px; height: 20px; }
.wb-switch input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
  z-index: 1;
}
.wb-switch input:disabled { cursor: default; }
.wb-switch-track {
  position: absolute;
  inset: 0;
  border: 1px solid var(--dsw-alias-border-l3, #646a7a);
  border-radius: 999px;
  background: transparent;
  transition: background .12s, border-color .12s;
}
.wb-switch-knob {
  position: absolute;
  top: 50%;
  left: 3px;
  width: 12px;
  height: 12px;
  margin-top: -6px;
  border-radius: 999px;
  background: var(--dsw-alias-label-tertiary, #888d97);
  transition: left .12s, background .12s;
}
.wb-switch input:checked + .wb-switch-track {
  background: rgba(86,134,254,.18);
  background: color-mix(in srgb, var(--dsw-static-deepseek-450, #5686fe) 22%, transparent);
  border-color: var(--dsw-static-deepseek-450, #5686fe);
}
.wb-switch input:checked + .wb-switch-track .wb-switch-knob {
  left: 19px;
  background: var(--dsw-static-deepseek-450, #5686fe);
}
.wb-switch input:focus-visible + .wb-switch-track { outline-offset: 2px; }
.wb-switch.is-disabled { opacity: .45; }

/* ── 分段控件 ───────────────────────────────────────────────────────── */
.wb-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l3, #646a7a);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, #232324);
  max-width: 100%;
  flex-wrap: wrap;
  /* 父级是 column flex，默认 align-items:stretch 会把控件拉成整行宽。
     分段控件应当贴着内容宽度，否则三个选项摊在 900px 上像三块互不相干的按钮。 */
  align-self: flex-start;
}
.wb-seg.is-disabled { opacity: .45; }
.wb-seg-item {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.wb-seg-item input { position: absolute; width: 1px; height: 1px; opacity: 0; margin: 0; }
.wb-seg-item[data-on='true'] {
  background: rgba(86,134,254,.18);
  background: color-mix(in srgb, var(--dsw-static-deepseek-450, #5686fe) 18%, transparent);
  color: var(--dsw-alias-label-primary, #e8e9ec);
}
.wb-seg-item > span { display: inline-flex; align-items: center; height: 100%; border-radius: 4px; padding: 0 2px; }
.wb-seg-item:focus-within > span { outline: 2px solid var(--dsw-focus-ring-color, #8e97f8); outline-offset: 2px; }
.wb-seg.is-disabled .wb-seg-item { cursor: default; }

/* ── 注入示意 ───────────────────────────────────────────────────────── */
.wb-disc {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  font: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  cursor: pointer;
}
.wb-disc:hover { color: var(--dsw-alias-label-primary, #e8e9ec); }
.wb-disc .wb-icon { transition: transform .12s; }
.wb-disc[aria-expanded='false'] .wb-icon { transform: rotate(-90deg); }
.wb-disc-meta {
  font-size: 11px;
  line-height: 14px;
  font-weight: 400;
  letter-spacing: .04em;
  color: var(--dsw-alias-label-tertiary, #888d97);
}
.wb-diagram {
  display: flex;
  flex-direction: column;
  gap: 6px;
  height: 132px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, #1b1c1f);
}
.wb-diagram-label {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  line-height: 14px;
  font-weight: 500;
  letter-spacing: .04em;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wb-frame {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.10));
  border-radius: 6px;
  overflow: hidden;
}
.wb-block {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  padding: 2px 8px;
  border: 1px solid var(--dsw-static-deepseek-450, #5686fe);
  border-radius: 4px;
  background: rgba(86,134,254,.18);
  background: color-mix(in srgb, var(--dsw-static-deepseek-450, #5686fe) 18%, transparent);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font-size: 11px;
  line-height: 14px;
  overflow: hidden;
}
.wb-block-bar {
  flex: none;
  width: 56px;
  height: 6px;
  border-radius: 2px;
  background: var(--dsw-static-deepseek-450, #5686fe);
  opacity: .55;
}
.wb-block-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-frame-rest {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  place-items: center;
  padding: 2px 6px;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(255,255,255,.10));
  border-radius: 4px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  font-size: 11px;
  line-height: 14px;
  text-align: center;
}
.wb-timeline {
  flex: 1 1 auto;
  min-height: 20px;
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  overflow: hidden;
}
.wb-tl-cell {
  flex: 1 1 0;
  min-width: 0;
  height: 12px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  border-radius: 3px;
  background: var(--dsw-alias-bg-layer-2, #232324);
}
.wb-tl-mark {
  flex: none;
  align-self: stretch;
  width: 3px;
  margin: 2px 1px;
  border-radius: 2px;
  background: var(--dsw-static-deepseek-450, #5686fe);
}
.wb-tl-caption {
  flex: none;
  padding: 0 6px;
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-warn {
  flex: none;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 6px;
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-state-warn-primary, #e3b341);
  overflow: hidden;
}
.wb-warn span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ── 空态 / 错误态 / 加载态 ─────────────────────────────────────────── */
.wb-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 100%;
  min-height: 160px;
  padding: 24px 16px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary, #888d97);
  font-size: 13px;
  line-height: 20px;
}
.wb-empty .wb-icon { color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-empty-title { font-size: 14px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary, #a6aab3); }
.wb-empty-text { max-width: 32ch; overflow-wrap: anywhere; }
.wb-errorbox {
  margin: auto;
  width: min(520px, 100%);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.10));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, #1b1c1f);
}
.wb-error-title { display: flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-state-error-primary, #f0616d); }
.wb-error-text {
  margin: 0;
  font-family: var(--dsw-font-family-code, ui-monospace, Consolas);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #a6aab3);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.wb-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.wb-loading { display: grid; place-items: center; height: 100%; color: var(--dsw-alias-label-tertiary, #888d97); font-size: 13px; }

/* ── 浮层：菜单 / 对话框（唯一允许 box-shadow 的地方）────────────────── */
.wb-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  padding: 16px;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay, #2c2c2e) 78%, transparent);
}
.wb-dialog {
  width: min(440px, 100%);
  max-height: calc(100% - 32px);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.10));
  border-radius: 12px;
  background: var(--dsw-alias-bg-overlay, #2c2c2e);
  color: var(--dsw-alias-label-primary, #e8e9ec);
  box-shadow: 0 12px 32px rgba(0,0,0,.4);
  overflow: auto;
}
.wb-dialog-title { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; }
.wb-dialog-text { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary, #a6aab3); white-space: pre-wrap; overflow-wrap: anywhere; }
.wb-dialog-scroll { flex: 1 1 auto; min-height: 0; max-height: 40vh; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
.wb-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
/* 二选一按钮：整行宽、左对齐、可换行。删除分组那种「选一种做法」的弹窗里，
   两个动作是并列选项而不是右下角的确认/取消，所以不挤进 actions 行。 */
.wb-choice {
  width: 100%;
  height: auto;
  min-height: 36px;
  padding: 6px 12px;
  justify-content: flex-start;
  text-align: left;
  white-space: normal;
  line-height: 20px;
}
.wb-mono {
  font-family: var(--dsw-font-family-code, ui-monospace, Consolas);
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  overflow-wrap: anywhere;
}
.wb-menu {
  position: absolute;
  z-index: 30;
  min-width: 172px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.10));
  border-radius: 12px;
  background: var(--dsw-alias-bg-overlay, #2c2c2e);
  box-shadow: 0 8px 24px rgba(0,0,0,.4);
}
.wb-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}
.wb-menu-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.05)); }
.wb-menu-item:disabled { opacity: .4; cursor: default; }
.wb-menu-item--danger { color: var(--dsw-alias-state-error-primary, #f0616d); }
.wb-menu-item .wb-icon { color: var(--dsw-alias-label-tertiary, #888d97); }
.wb-menu-item--danger .wb-icon { color: var(--dsw-alias-state-error-primary, #f0616d); }
.wb-menu-sep { height: 1px; margin: 4px 6px; background: var(--dsw-alias-border-l1, rgba(255,255,255,.06)); }
.wb-menu-item-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* 侧栏图标（渲染在 .wb-root 之外，样式本身仍是全局的）*/
.wb-sidebar-icon { display: block; }
.wb-sidebar-icon[data-active='false'] { opacity: .78; }

/* 预设多选（分组绑定）*/
.wb-check-list { display: flex; flex-direction: column; gap: 2px; }
.wb-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 2px 6px;
  border-radius: 6px;
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font-size: 13px;
  line-height: 18px;
  cursor: pointer;
}
.wb-check-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.05)); }
.wb-check-row input { width: 14px; height: 14px; margin: 0; accent-color: var(--dsw-static-deepseek-450, #5686fe); }
.wb-check-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-check-desc { min-width: 0; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary, #888d97); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 分组加条目选择器（.wb-picker-*）：行内是「勾选框 → 名称 → 关键词 → 归属」，
   和列表行同一种阅读顺序，用户不用在两套排版之间切换眼睛。 */
.wb-picker-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 320px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.wb-picker-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 2px 6px;
  border-radius: 6px;
  color: var(--dsw-alias-label-primary, #e8e9ec);
  font-size: 13px;
  line-height: 18px;
  cursor: pointer;
}
.wb-picker-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.05)); }
.wb-picker-row input { width: 14px; height: 14px; margin: 0; accent-color: var(--dsw-static-deepseek-450, #5686fe); }
/* 已在本组：勾选框固定勾选且禁用。
   刻意不整行降透明——这行不是「不可用」，而是「已经在了」，
   降到 40% 会让「已在本组」这句话掉到 4.7:1 对比度红线以下（VISUAL §C）。 */
.wb-picker-row[data-member='true'] { cursor: default; }
.wb-picker-row[data-member='true']:hover { background: transparent; }
.wb-picker-row[data-member='true'] .wb-picker-where { color: var(--dsw-alias-label-secondary, #a6aab3); }
.wb-picker-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.wb-picker-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-picker-kw {
  font-size: 11px;
  line-height: 15px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wb-picker-where {
  flex: none;
  max-width: 42%;
  font-size: 11px;
  line-height: 15px;
  color: var(--dsw-alias-label-tertiary, #888d97);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 窄态：容器宽 <760px 时列表与详情二选一 ─────────────────────────── */
@container wb (max-width: 759px) {
  .wb-root { padding: 12px; gap: 8px; }
  .wb-head { min-height: 40px; }
  .wb-title { font-size: 17px; }
  .wb-body { flex-direction: column; gap: 12px; }
  .wb-listpane { flex: 1 1 auto; width: 100%; }
  .wb-detailpane { flex: 1 1 auto; }
  .wb-root[data-view='list'] .wb-detailpane { display: none; }
  .wb-root[data-view='detail'] .wb-listpane { display: none; }
  .wb-back { display: inline-flex; }
  .wb-toolbar { flex-wrap: wrap; }
  .wb-detailbody { padding-bottom: 24px; }
}

@media (prefers-reduced-motion: reduce) {
  .wb-root *, .wb-root *::before { transition: none; }
}
`;

// ══════════════════════════════════════════════════════════════════════
// 三、图标：全部内联 SVG（16px / stroke:currentColor / 1.6 / 圆头圆角）
// ══════════════════════════════════════════════════════════════════════

const ICON_PATHS = {
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14', 'M20.5 20.5 16 16'],
  plus: ['M12 5v14', 'M5 12h14'],
  // 铅笔：斜放的笔身 + 靠近笔尾的一道箍。折线画法（不走圆弧）是为了和 plus / trash 的
  // 直线语汇一致，且 13px 下不会糊成一团。
  pencil: ['M5.4 18.6L10.1 16.6L18.7 7.9L16.1 5.3L7.4 14z', 'M17.1 9.5L14.5 6.9'],
  save: ['M5 4h10.5L19 7.5V20H5z', 'M8 4v5h7V4', 'M8 20v-6h8v6'],
  chevronDown: ['M6 9l6 6 6-6'],
  back: ['M15 6l-6 6 6 6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  more: [[5, 12, 1.15], [12, 12, 1.15], [19, 12, 1.15]],
  trash: ['M4 7h16', 'M9.5 7V4.5h5V7', 'M6.5 7l1 13h9l1-13'],
  warn: ['M12 4.5 21 20H3z', 'M12 10v4.5', [12, 17.4, 1]],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18', 'M12 11v5', [12, 8, 1]],
  folder: ['M3.5 6.5h6l1.8 1.8H20.5v11H3.5z'],
  sliders: ['M4 8h9', 'M17 8h3', 'M4 16h4', 'M12 16h8', 'M15 5.5v5', 'M9 13.5v5'],
  upload: ['M12 15V4', 'M8 8l4-4 4 4', 'M4 19h16'],
  download: ['M12 4v11', 'M8 11l4 4 4-4', 'M4 19h16'],
  refresh: ['M20 12a8 8 0 1 1-2.6-5.9', 'M20.5 4v5h-5'],
  file: ['M6 3h7l4.5 4.5V21H6z', 'M13 3v5h4.5'],
  link: ['M10 14a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 1 0-5.7-5.7L11.4 7', 'M14 10a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 1 0 5.7 5.7L12.6 17'],
};

// ══════════════════════════════════════════════════════════════════════
// 四、客户端模块
// ══════════════════════════════════════════════════════════════════════

function worldbookFactory(require) {
  const React = require('react');
  const { useCallback, useEffect, useMemo, useRef, useState } = React;
  const h = React.createElement;

  const API_BASE = '/api/worldbook';

  // ── 请求层 ───────────────────────────────────────────────────────────
  //
  // 只做三件事：拼 JSON、把 fetch 异常/非 JSON 翻译成人话、把 HTTP 状态交给 readApiPayload。
  // 不抛异常（调用方永远拿到 {ok,error}），省得每个 .then 里再包一层 try。
  async function request(path, options) {
    const init = { headers: { 'content-type': 'application/json' }, ...options };
    if (init.body != null && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
    let response;
    try {
      response = await fetch(API_BASE + path, init);
    } catch (error) {
      return { ok: false, error: `连接宿主失败：${error && error.message ? error.message : String(error)}` };
    }
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    const result = readApiPayload(payload, response.status);
    if (!result.ok && response.status === 404) {
      result.error += `（接口 ${API_BASE}${path} 不存在：宿主侧插件没加载，或版本不匹配）`;
    }
    return result;
  }

  function nowIso() {
    try {
      return new Date().toISOString();
    } catch {
      return '';
    }
  }

  function makeId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // ── 基础组件 ─────────────────────────────────────────────────────────

  function Icon({ name, size = 16 }) {
    const spec = ICON_PATHS[name] || [];
    const children = spec.map((item, index) => {
      if (typeof item === 'string') return h('path', { key: index, d: item });
      return h('circle', { key: index, cx: item[0], cy: item[1], r: item[2], fill: 'currentColor', stroke: 'none' });
    });
    return h(
      'svg',
      {
        className: 'wb-icon',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      children,
    );
  }

  /** 原生 checkbox 打底：键盘、屏幕阅读器、checked 语义全是白送的，只是视觉换成轨道。 */
  function Switch({ checked, onChange, label, disabled }) {
    return h(
      'span',
      { className: 'wb-switch' + (disabled ? ' is-disabled' : '') },
      h('input', {
        type: 'checkbox',
        role: 'switch',
        checked: checked === true,
        disabled: disabled === true,
        'aria-label': label,
        onChange: (event) => onChange(event.target.checked),
      }),
      h('span', { className: 'wb-switch-track', 'aria-hidden': 'true' }, h('span', { className: 'wb-switch-knob' })),
    );
  }

  /** 分段控件：用原生 radio，方向键切换、Tab 单点停靠都是浏览器给的。 */
  function Segmented({ name, value, options, onChange, disabled, label }) {
    return h(
      'div',
      {
        className: 'wb-seg' + (disabled ? ' is-disabled' : ''),
        role: 'radiogroup',
        'aria-label': label,
        'aria-disabled': disabled === true ? 'true' : undefined,
      },
      options.map((option) =>
        h(
          'label',
          { key: option.value, className: 'wb-seg-item', 'data-on': option.value === value ? 'true' : 'false' },
          h('input', {
            type: 'radio',
            name,
            value: option.value,
            checked: option.value === value,
            disabled: disabled === true,
            onChange: () => onChange(option.value),
          }),
          h('span', null, option.label),
        ),
      ),
    );
  }

  function Field({ label, hint, tone, children }) {
    return h(
      'div',
      { className: 'wb-field' },
      label ? h('span', { className: 'wb-field-label' }, label) : null,
      children,
      hint ? h('span', { className: 'wb-field-hint' + (tone === 'warn' ? ' wb-field-hint--warn' : '') }, hint) : null,
    );
  }

  function Section({ title, children }) {
    return h('section', { className: 'wb-section' }, h('h3', { className: 'wb-section-title' }, title), children);
  }

  function EmptyState({ icon, title, text, action }) {
    return h(
      'div',
      { className: 'wb-empty' },
      icon ? h(Icon, { name: icon, size: 20 }) : null,
      title ? h('div', { className: 'wb-empty-title' }, title) : null,
      text ? h('div', { className: 'wb-empty-text' }, text) : null,
      action || null,
    );
  }

  function Notice({ notice }) {
    if (!notice) return null;
    return h(
      'div',
      { className: 'wb-notice-row' },
      h(
        'div',
        {
          className: 'wb-notice wb-notice--' + (notice.tone === 'error' ? 'error' : 'ok'),
          role: notice.tone === 'error' ? 'alert' : 'status',
          title: notice.text,
        },
        notice.tone === 'error' ? h(Icon, { name: 'warn', size: 14 }) : null,
        h('span', { className: 'wb-notice-text' }, notice.text),
      ),
    );
  }

  /**
   * 关键词输入。
   *
   * 显示用本地文本（原始输入），数组只在解析时更新：如果显示值直接 = 数组 join('，')，
   * 用户刚敲下去的逗号会被立刻吞掉（这个坑在别的插件里踩过）。回车/失焦时才整理成规范串。
   */
  function KeywordField({ list, onChange, placeholder, hint, label }) {
    const [text, setText] = useState(() => joinKeywords(list));
    const committed = useRef(joinKeywords(list));

    useEffect(() => {
      const next = joinKeywords(list);
      if (next !== committed.current) {
        committed.current = next;
        setText(next);
      }
    }, [list]);

    const commit = (raw) => {
      const parsed = splitKeywords(raw);
      committed.current = joinKeywords(parsed);
      setText(raw);
      onChange(parsed);
    };
    const normalize = () => setText(joinKeywords(splitKeywords(text)));

    return h(
      'div',
      { className: 'wb-field' },
      h('input', {
        className: 'wb-input',
        value: text,
        placeholder,
        'aria-label': label,
        onChange: (event) => commit(event.target.value),
        onBlur: normalize,
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            normalize();
          }
        },
      }),
      h(
        'span',
        { className: 'wb-field-hint' },
        hint ? `${hint} · ` : '',
        `已识别 ${Array.isArray(list) ? list.length : 0} 个词`,
      ),
    );
  }

  /** 绑定徽标：三态（全局 / 绑定中 / 失效），工具提示给原因。 */
  function BindingBadge({ binding, compact, onClick }) {
    const state = binding && binding.state ? binding.state : 'none';
    const label = bindingLabel(binding);
    const hint = bindingHint(binding);
    const title = state === 'none' ? hint : `${label} · ${hint}`;
    if (onClick) {
      return h(
        'button',
        {
          type: 'button',
          className: 'wb-bind' + (compact ? ' wb-bind--compact' : ''),
          'data-state': state,
          title,
          onClick,
        },
        h(Icon, { name: state === 'stale' ? 'warn' : 'link', size: 12 }),
        h('span', { className: 'wb-bind-label' }, label),
      );
    }
    return h(
      'span',
      { className: 'wb-bind' + (compact ? ' wb-bind--compact' : ''), 'data-state': state, title },
      state === 'stale' ? h(Icon, { name: 'warn', size: 12 }) : null,
      h('span', { className: 'wb-bind-label' }, label),
    );
  }

  // ── 列表 ─────────────────────────────────────────────────────────────

  function EntryRow({ entry, selected, binding, onSelect }) {
    const disabled = entry.enabled === false;
    const stale = binding && binding.state === 'stale';
    const name = entry.name.trim();
    return h(
      'button',
      {
        type: 'button',
        className: 'wb-row',
        'aria-selected': selected ? 'true' : 'false',
        'data-disabled': disabled ? 'true' : 'false',
        'data-always': entry.always_active === true ? 'true' : 'false',
        'data-binding': binding ? binding.state : 'none',
        title: stale ? `绑定失效 · ${bindingLabel(binding)}（${STALE_BINDING_HINT}）` : name || '未命名条目',
        onClick: onSelect,
      },
      h('span', { className: 'wb-dot', 'aria-hidden': 'true' }),
      h(
        'span',
        { className: 'wb-rowtext' },
        h('span', { className: 'wb-rowname' + (name ? '' : ' is-empty') }, name || '未命名条目'),
        h('span', { className: 'wb-rowmeta' }, keywordSummary(entry)),
      ),
      h('span', { className: 'wb-tokens' }, '≈' + formatCount(estimateTokens(entry.content))),
      stale ? h('span', { className: 'wb-rowwarn', 'aria-hidden': 'true' }, h(Icon, { name: 'warn', size: 14 })) : null,
    );
  }

  /**
   * 分组头。
   *
   * 交互语言：组级动作必须是组头上一级可见的入口，且不依赖「当前选中哪条」——
   * 所以「加条目」和「重命名」直接从 ⋯ 菜单提到外面成了 ＋ 和 ✎，
   * ⋯ 里只留低频项（绑定预设 / 删除）。
   * 组名本身是「展开/收起」的大目标（照世界书Plus 的组头），重命名不占这个名字按钮。
   * 顺序照设计稿：chevron · 名称 · 计数 · 绑定徽标 · ＋ · ✎ · ⋯ · 开关。
   */
  function GroupHeader({ group, count, binding, open, onToggleOpen, onToggleEnabled, onMenu, onRename, onAddEntries, onBinding }) {
    const name = group.name || '未命名分组';
    return h(
      'div',
      { className: 'wb-grouphead' },
      h(
        'button',
        {
          type: 'button',
          className: 'wb-gtoggle',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': open ? '收起分组' : '展开分组',
          onClick: onToggleOpen,
        },
        h(Icon, { name: 'chevronDown', size: 14 }),
      ),
      // 组名点击 = 展开/收起（照世界书Plus：组头是展开的大目标），
      // 重命名只走右侧 ✎ —— 点名字弹改名弹窗是最反直觉的一种。
      h(
        'button',
        {
          type: 'button',
          className: 'wb-gname',
          onClick: onToggleOpen,
          'aria-expanded': open ? 'true' : 'false',
          title: open ? '收起分组' : '展开分组',
        },
        name,
      ),
      h('span', { className: 'wb-gcount' }, String(count)),
      h(BindingBadge, { binding, compact: true, onClick: onBinding }),
      h(
        'span',
        { className: 'wb-gacts' },
        h(
          'button',
          {
            type: 'button',
            className: 'wb-gact',
            'aria-label': '向分组添加条目',
            title: `向分组添加条目 · ${name}`,
            onClick: onAddEntries,
          },
          h(Icon, { name: 'plus', size: 14 }),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'wb-gact',
            'aria-label': '重命名分组',
            title: `重命名分组 · ${name}`,
            onClick: onRename,
          },
          h(Icon, { name: 'pencil', size: 14 }),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'wb-gact',
            'aria-label': '分组操作',
            title: '更多分组操作',
            onClick: onMenu,
          },
          h(Icon, { name: 'more', size: 14 }),
        ),
      ),
      h(Switch, {
        checked: group.enabled !== false,
        label: `启用分组「${name}」`,
        onChange: onToggleEnabled,
      }),
    );
  }

  function ListPane({
    query,
    sections,
    flat,
    ungrouped,
    presets,
    groups,
    selectedId,
    openGroups,
    onSelect,
    onNewEntry,
    onNewGroup,
    onClearQuery,
    onToggleGroup,
    onToggleGroupEnabled,
    onGroupMenu,
    onRenameGroup,
    onAddEntries,
    onGroupBinding,
  }) {
    const groupByEntryId = useMemo(() => {
      const map = new Map();
      for (const group of groups) {
        for (const id of group.entry_ids) if (!map.has(id)) map.set(id, group);
      }
      return map;
    }, [groups]);

    const renderRow = (entry) => {
      const binding = effectiveEntryBinding(entry, groupByEntryId.get(entry.id) || null, presets);
      return h(EntryRow, {
        key: entry.id,
        entry,
        selected: entry.id === selectedId,
        binding,
        onSelect: () => onSelect(entry.id),
      });
    };

    // 注意：flat 恒为数组，不能用 `flat ? …` 判断（空数组是 truthy，会把 total 算成 0 → 明明有条目却显示空态）
    const total = query
      ? flat.length
      : (sections || []).reduce((sum, section) => sum + section.entries.length, 0) + (ungrouped || []).length;

    let body = null;
    if (query) {
      body = flat.length === 0
        ? h(EmptyState, {
            icon: 'search',
            title: '没有匹配的条目',
            text: `没有名称、关键词或绑定预设包含「${query}」的条目。`,
            action: h('button', { type: 'button', className: 'wb-btn wb-btn--sm', onClick: onClearQuery }, '清除搜索'),
          })
        : flat.map(renderRow);
    } else if (total === 0 && (sections || []).length === 0) {
      // 注意别用 `total === 0` 单判：新建的空分组没有条目，total 也是 0，
      // 那样分组会被空态吃掉，用户建完分组却什么都看不到。
      body = h(EmptyState, {
        icon: 'file',
        title: '还没有条目',
        text: '新建第一条：常驻条目每轮都会注入，关键词条目只在命中时注入。',
        action: h('button', { type: 'button', className: 'wb-btn wb-btn--sm', onClick: onNewEntry }, '新建条目'),
      });
    } else {
      const nodes = [];
      for (const section of sections) {
        const binding = resolveBinding(section.group.character_card_ids, presets);
        const open = openGroups[section.group.id] !== false;
        nodes.push(
          h(
            'div',
            { className: 'wb-group', key: section.group.id },
            h(GroupHeader, {
              group: section.group,
              count: section.entries.length,
              binding,
              open,
              onToggleOpen: () => onToggleGroup(section.group.id),
              onToggleEnabled: (next) => onToggleGroupEnabled(section.group.id, next),
              onMenu: (event) => onGroupMenu(section.group.id, event),
              onRename: () => onRenameGroup(section.group.id),
              // 纯逻辑测试会直接调 ListPane 且不传 onAddEntries，所以这里不能裸调
              onAddEntries: () => {
                if (typeof onAddEntries === 'function') onAddEntries(section.group.id);
              },
              onBinding: () => onGroupBinding(section.group.id),
            }),
            open ? section.entries.map(renderRow) : null,
          ),
        );
      }
      // 没有分组时直接平铺；有分组时才需要「未分组」这个兜底节（空的时候不画，避免噪音）
      if (ungrouped.length > 0 && sections.length === 0) {
        nodes.push(...ungrouped.map(renderRow));
      } else if (ungrouped.length > 0) {
        nodes.push(
          h(
            'div',
            { className: 'wb-group', key: '__ungrouped' },
            h(
              'div',
              { className: 'wb-grouphead' },
              h('span', { className: 'wb-gtoggle', 'aria-hidden': 'true' }),
              h('span', { className: 'wb-gname wb-gname--static' }, '未分组'),
              h('span', { className: 'wb-gcount' }, String(ungrouped.length)),
              h('span', { className: 'wb-spacer' }),
              h(BindingBadge, { binding: { state: 'none', names: [] }, compact: true }),
            ),
            ungrouped.map(renderRow),
          ),
        );
      }
      body = nodes;
    }

    return h(
      'div',
      { className: 'wb-listpane' },
      h(
        'div',
        { className: 'wb-listhead' },
        h('span', { className: 'wb-listhead-label' }, query ? '搜索结果' : '条目'),
        h('span', { className: 'wb-count' }, String(query ? flat.length : total)),
        h('span', { className: 'wb-spacer' }),
        h(
          'button',
          { type: 'button', className: 'wb-btn wb-btn--sm wb-btn--ghost', onClick: onNewGroup, title: '新建分组' },
          h(Icon, { name: 'folder', size: 14 }),
          '分组',
        ),
      ),
      h('div', { className: 'wb-listbody', 'aria-label': '世界书条目' }, body),
    );
  }

  // ── 注入示意 ─────────────────────────────────────────────────────────

function Diagram({ entry, userInMessage = false }) {
  const diagram = computeDiagram(entry, userInMessage);
    const name = entry.name.trim() || '未命名条目';
    const entryBlock = h(
      'div',
      { className: 'wb-block' },
      h('span', { className: 'wb-block-bar', 'aria-hidden': 'true' }),
      h('span', { className: 'wb-block-name' }, `本条目：${name}`),
    );
    const restText = diagram.kind === 'user' ? '（你的消息其余内容）' : '（系统提示词其余内容）';
    let body = null;
    if (diagram.kind === 'timeline') {
      const cells = 5;
      const insertAt = Math.max(0, Math.min(cells, cells - diagram.depth));
      const marks = [];
      for (let index = 0; index <= cells; index += 1) {
        if (index === insertAt) marks.push(h('span', { key: 'mark', className: 'wb-tl-mark', 'aria-hidden': 'true' }));
        if (index < cells) marks.push(h('span', { key: 'cell' + index, className: 'wb-tl-cell', 'aria-hidden': 'true' }));
      }
      body = h('div', { className: 'wb-timeline' }, marks);
    } else {
      const frameChildren =
        diagram.kind === 'system' || diagram.kind === 'user'
          ? diagram.position === 'prepend'
            ? [entryBlock, h('div', { key: 'rest', className: 'wb-frame-rest' }, restText)]
            : [h('div', { key: 'rest', className: 'wb-frame-rest' }, restText), entryBlock]
          : [entryBlock];
      body = h('div', { className: 'wb-frame' }, frameChildren);
    }
    return h(
      'div',
      { className: 'wb-diagram' },
      h(
        'div',
        { className: 'wb-diagram-label' },
        h(Icon, { name: diagram.degraded ? 'warn' : 'info', size: 12 }),
        DIAGRAM_LABEL[diagram.kind],
      ),
      body,
      diagram.kind === 'timeline' ? h('div', { className: 'wb-tl-caption' }, timelineCaption(diagram.depth)) : null,
      diagram.kind === 'timeline'
        ? h(
            'div',
            { className: 'wb-warn' },
            h(Icon, { name: 'warn', size: 12 }),
            h('span', null, 'DSH 下以系统提示词段落模拟，不改变历史'),
          )
        : diagram.kind === 'user'
          ? h(
              'div',
              { className: 'wb-warn' },
              h(Icon, { name: 'info', size: 12 }),
              h('span', null, '内容会出现在对话记录里'),
            )
          : diagram.hiddenUser
            ? h(
                'div',
                { className: 'wb-warn' },
                h(Icon, { name: 'info', size: 12 }),
                h('span', null, '按当前设置写入系统提示词，不会出现在对话记录里'),
              )
            : h('div', { className: 'wb-tl-caption' }, DIAGRAM_HINT.system),
    );
  }

function PreviewSection({ entry, userInMessage = false }) {
  const [expanded, setExpanded] = useState(false);
  const diagram = computeDiagram(entry, userInMessage);
    return h(
      Section,
      { title: '预览' },
      h(
        'button',
        {
          type: 'button',
          className: 'wb-disc',
          'aria-expanded': expanded ? 'true' : 'false',
          onClick: () => setExpanded((prev) => !prev),
        },
        h(Icon, { name: 'chevronDown', size: 16 }),
        '注入示意',
        h('span', { className: 'wb-disc-meta' }, DIAGRAM_LABEL[diagram.kind]),
      ),
    expanded ? h(Diagram, { entry, userInMessage }) : null,
    );
  }

  // ── 详情 ─────────────────────────────────────────────────────────────

  function PresetSelect({ value, presets, onChange, emptyHint }) {
    const known = presets.some((preset) => preset.id === value);
    const stale = value !== '' && !known && presets.length > 0;
    const stored = value !== '' && !known;
    const label = '绑定预设';
    const options = h(
      'select',
      {
        className: 'wb-select',
        'aria-label': label,
        value,
        disabled: presets.length === 0,
        onChange: (event) => onChange(event.target.value),
      },
      h('option', { value: '' }, '全局（不绑定）'),
      presets.map((preset) =>
        h('option', { key: preset.id, value: preset.id, title: preset.description || preset.id }, preset.name),
      ),
      // 存了值但列表里没有它：选项里必须还留着，否则 select 会显示成空白
      stored ? h('option', { value }, stale ? `失效：${value}` : `已存绑定：${value}`) : null,
    );
    return h(
      'div',
      { className: 'wb-field' },
      options,
      presets.length === 0
        ? h('span', { className: 'wb-field-hint wb-field-hint--warn' }, emptyHint)
        : stale
          ? h('span', { className: 'wb-field-hint wb-field-hint--warn' }, STALE_BINDING_HINT)
          : h('span', { className: 'wb-field-hint' }, '留空＝全局；选了预设则只在那个 Agent 预设的会话里生效。'),
    );
  }

function EntryDetail({
  entry,
  group,
  groups = [],
  presets,
  presetsEmptyHint,
  userInMessage = false,
  onPatch,
  onToggleEnabled,
  onMoveGroup,
  onDelete,
  onBack,
}) {
    const patch = (field, value) => {
      const next = patchEntryField(entry, field, value);
      const out = { [field]: next[field] };
      if (next.inject_position !== entry.inject_position) out.inject_position = next.inject_position;
      onPatch(out);
    };
    const ownBinding = resolveBinding(entry.character_card_id, presets);
    const groupBinding = resolveBinding(group ? group.character_card_ids : [], presets);
    const isAssistant = entry.inject_target === 'assistant';
    const showDepth = entry.inject_position === 'at_depth';

    return h(
      'div',
      { className: 'wb-detailpane' },
      h(
        'div',
        { className: 'wb-detailhead' },
        h(
          'button',
          {
            type: 'button',
            className: 'wb-btn wb-btn--icon wb-btn--ghost wb-back',
            'aria-label': '返回列表',
            onClick: onBack,
          },
          h(Icon, { name: 'back' }),
        ),
        h('span', { className: 'wb-detailtitle' }, entry.name.trim() || '未命名条目'),
        h(Switch, { checked: entry.enabled !== false, label: '启用条目', onChange: onToggleEnabled }),
        h(
          'button',
          {
            type: 'button',
            className: 'wb-btn wb-btn--icon wb-btn--ghost',
            'aria-label': '删除条目',
            title: '删除条目',
            onClick: onDelete,
          },
          h(Icon, { name: 'trash' }),
        ),
      ),
      h(
        'div',
        { className: 'wb-detailbody' },

        h(
          Section,
          { title: '基础信息' },
          h(
            Field,
            { label: '条目名称' },
            h('input', {
              className: 'wb-input',
              value: entry.name,
              'aria-label': '条目名称',
              placeholder: '例如：王国的编年史',
              onChange: (event) => onPatch({ name: event.target.value }),
            }),
            entry.name.trim() ? null : h('span', { className: 'wb-field-hint wb-field-hint--warn' }, '名称为空：注入块的 name 会是空字符串，建议填上。'),
          ),
          h(
            Field,
            { label: '关键词（逗号分隔）' },
            h(KeywordField, {
              list: entry.keywords,
              label: '关键词',
              // 带「例：」前缀，否则这串人名会被误认成已有内容（已发生）
              placeholder: '例：王城，雾海，灯塔',
              hint: '逗号、顿号或换行分隔；回车成词',
              onChange: (list) => onPatch({ keywords: list }),
            }),
          ),
          h(
            Field,
            {
              label: '绑定预设',
              hint: ownBinding.state !== 'none'
                ? '条目级绑定优先于分组绑定。'
                : groupBinding.state !== 'none'
                  ? `条目未绑定，继承分组绑定：${bindingLabel(groupBinding)}（${group ? group.name || '未命名分组' : ''}）。`
                  : undefined,
            },
            h(PresetSelect, {
              value: entry.character_card_id,
              presets,
              emptyHint: presetsEmptyHint,
              onChange: (value) => onPatch({ character_card_id: value }),
            }),
            h(BindingBadge, { binding: ownBinding.state === 'none' ? groupBinding : ownBinding }),
          ),
          // 归属是「结构」不是草稿：换组立刻写盘（只 PUT 分组，条目草稿不受影响），
          // 这样详情页也有了组级动作的入口，不必绕回列表点组菜单。
          h(
            Field,
            {
              label: '所属分组',
              hint: '切换后立即写入磁盘；只写分组，不影响条目里未保存的改动。一条只属于一个分组。',
            },
            h(
              'select',
              {
                className: 'wb-select',
                'aria-label': '所属分组',
                value: group ? group.id : '',
                onChange: (event) => {
                  if (typeof onMoveGroup === 'function') onMoveGroup(event.target.value || null);
                },
              },
              h('option', { value: '' }, '未分组'),
              (Array.isArray(groups) ? groups : []).map((item) =>
                h('option', { key: item.id, value: item.id }, item.name || '未命名分组'),
              ),
            ),
          ),
          h(
            Field,
            { label: '注入内容' },
            h('textarea', {
              className: 'wb-textarea',
              value: entry.content,
              'aria-label': '注入内容',
              placeholder: '会被原样放进 <entry> 标签里的正文。',
              onChange: (event) => onPatch({ content: event.target.value }),
            }),
          ),
        ),

        h(
          Section,
          { title: '匹配与启用' },
          h(
            'div',
            { className: 'wb-toggle-grid' },
            h('div', { className: 'wb-toggle' }, h('span', { className: 'wb-toggle-label' }, '启用'), h(Switch, { checked: entry.enabled !== false, label: '启用', onChange: onToggleEnabled })),
            h('div', { className: 'wb-toggle' }, h('span', { className: 'wb-toggle-label' }, '常驻激活'), h(Switch, { checked: entry.always_active === true, label: '常驻激活', onChange: (next) => onPatch({ always_active: next }) })),
            h('div', { className: 'wb-toggle' }, h('span', { className: 'wb-toggle-label' }, '正则表达式'), h(Switch, { checked: entry.is_regex === true, label: '正则表达式', onChange: (next) => onPatch({ is_regex: next }) })),
            h('div', { className: 'wb-toggle' }, h('span', { className: 'wb-toggle-label' }, '大小写敏感'), h(Switch, { checked: entry.case_sensitive === true, label: '大小写敏感', onChange: (next) => onPatch({ case_sensitive: next }) })),
            h('div', { className: 'wb-toggle' }, h('span', { className: 'wb-toggle-label' }, '整词匹配'), h(Switch, { checked: entry.whole_word === true, label: '整词匹配', onChange: (next) => onPatch({ whole_word: next }) })),
          ),
          h(
            'span',
            { className: 'wb-field-hint' },
            '常驻激活不看关键词；整词匹配只对纯拉丁/数字且非正则的关键词生效。',
          ),
        ),

        h(
          Section,
          { title: '次级关键词' },
          h(
            Field,
            { label: '次级关键词（逗号分隔）' },
            h(KeywordField, {
              list: entry.secondary_keywords,
              label: '次级关键词',
              placeholder: '留空＝不启用次级判定',
              hint: '主关键词命中后再判；永远按子串匹配，不解析正则',
              onChange: (list) => onPatch({ secondary_keywords: list }),
            }),
          ),
          h(
            Field,
            { label: '判定模式' },
            h(
              'select',
              {
                className: 'wb-select',
                'aria-label': '次级关键词判定模式',
                value: entry.secondary_match_mode,
                onChange: (event) => onPatch({ secondary_match_mode: event.target.value }),
              },
              SECONDARY_MODES.map((mode) =>
                h('option', { key: mode, value: mode }, `${SECONDARY_MODE_LABELS[mode]}（${mode}）`),
              ),
            ),
            h('span', { className: 'wb-field-hint' }, '为空或非法模式时宿主按 NONE 处理。'),
          ),
        ),

        h(
          Section,
          { title: '注入策略' },
          h(
            'div',
            { className: 'wb-grid2' },
            h(
              Field,
              { label: '优先级', hint: '大者先注入；0 视为 50' },
              h('input', {
                className: 'wb-input wb-input--num',
                type: 'number',
                'aria-label': '优先级',
                value: entry.priority,
                onChange: (event) => onPatch({ priority: Number(event.target.value) || 0 }),
              }),
            ),
            h(
              Field,
          {
            label: '扫描深度',
            // 2026-12-12 已修：装配期从磁盘会话日志兜底读历史，N 条窗口真实生效
            hint: '0 = 只看当前输入；大于 0 时额外回看最近 N 条用户消息（装配期从磁盘会话日志兜底读取）',
          },
              h('input', {
                className: 'wb-input wb-input--num',
                type: 'number',
                min: 0,
                'aria-label': '扫描深度',
                value: entry.scan_depth,
                onChange: (event) => onPatch({ scan_depth: Math.max(0, Number(event.target.value) || 0) }),
              }),
            ),
          ),
          h(
            Field,
            { label: '注入目标' },
            h(Segmented, {
              name: 'wb-target',
              value: entry.inject_target,
              label: '注入目标',
              options: INJECT_TARGETS.map((target) => ({ value: target, label: TARGET_LABELS[target] })),
              onChange: (value) => patch('inject_target', value),
            }),
            h(
              'span',
              { className: 'wb-field-hint' },
              userInMessage
                ? 'system 进系统提示词；user 并入你的消息（对话记录里可见）；assistant 只能降级成系统段。'
                : 'system 进系统提示词；user 默认也写进系统段，不在对话记录里显示；assistant 只能降级成系统段。',
            ),
          ),
          h(
            Field,
            { label: '注入位置' },
            h(Segmented, {
              name: 'wb-position',
              value: entry.inject_position,
              label: '注入位置',
              disabled: isAssistant,
              options: INJECT_POSITIONS.map((position) => ({ value: position, label: POSITION_LABELS[position] })),
              onChange: (value) => onPatch({ inject_position: value }),
            }),
            isAssistant
              ? h('span', { className: 'wb-field-hint wb-field-hint--warn' }, 'assistant 目标下位置固定为「按深度插入」，DSH 里没有别的落点。')
              : h('span', { className: 'wb-field-hint' }, '「按深度插入」在 DSH 下降级为系统段，不改变历史。'),
          ),
          showDepth
            ? h(
                Field,
                { label: '插入深度', hint: '倒数第 N 条之前；0＝历史末尾（显示上限 20）' },
                h('input', {
                  className: 'wb-input wb-input--num',
                  type: 'number',
                  min: 0,
                  'aria-label': '插入深度',
                  value: entry.insertion_depth,
                  onChange: (event) => onPatch({ insertion_depth: Math.max(0, Number(event.target.value) || 0) }),
                }),
              )
            : null,
        ),

    h(PreviewSection, { entry, userInMessage }),
      ),
    );
  }

  // ── 对话框 ───────────────────────────────────────────────────────────

  function DialogShell({ title, children, actions, onCancel }) {
    return h(
      'div',
      {
        className: 'wb-overlay',
        onPointerDown: (event) => {
          if (event.target === event.currentTarget) onCancel();
        },
      },
      h(
        'div',
        { className: 'wb-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', { className: 'wb-dialog-title' }, title),
        children,
        h('div', { className: 'wb-dialog-actions' }, actions),
      ),
    );
  }

  function PromptDialog({ title, label, value, placeholder, confirmLabel, onSubmit, onCancel }) {
    const [text, setText] = useState(value || '');
    const inputRef = useRef(null);
    useEffect(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      }
    }, []);
    return h(
      'form',
      {
        className: 'wb-overlay',
        onSubmit: (event) => {
          event.preventDefault();
          onSubmit(text);
        },
        onPointerDown: (event) => {
          if (event.target === event.currentTarget) onCancel();
        },
      },
      h(
        'div',
        { className: 'wb-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', { className: 'wb-dialog-title' }, title),
        h(
          Field,
          { label },
          h('input', {
            ref: inputRef,
            className: 'wb-input',
            value: text,
            placeholder,
            onChange: (event) => setText(event.target.value),
          }),
        ),
        h(
          'div',
          { className: 'wb-dialog-actions' },
          h('button', { type: 'button', className: 'wb-btn', onClick: onCancel }, '取消'),
          h('button', { type: 'submit', className: 'wb-btn wb-btn--primary' }, confirmLabel || '确定'),
        ),
      ),
    );
  }

  function ConfirmDialog({ title, message, confirmLabel, danger, onConfirm, onCancel }) {
    const confirmRef = useRef(null);
    useEffect(() => {
      if (confirmRef.current) confirmRef.current.focus();
    }, []);
    return h(
      DialogShell,
      {
        title,
        onCancel,
        actions: [
          h('button', { key: 'cancel', type: 'button', className: 'wb-btn', onClick: onCancel }, '取消'),
          h(
            'button',
            {
              key: 'ok',
              ref: confirmRef,
              type: 'button',
              className: 'wb-btn ' + (danger ? 'wb-btn--danger' : 'wb-btn--primary'),
              onClick: onConfirm,
            },
            confirmLabel || '确定',
          ),
        ],
      },
      h('p', { className: 'wb-dialog-text' }, message),
    );
  }

  function WarningsDialog({ title, warnings, onCancel }) {
    return h(
      DialogShell,
      {
        title,
        onCancel,
        actions: [h('button', { key: 'ok', type: 'button', className: 'wb-btn wb-btn--primary', onClick: onCancel }, '知道了')],
      },
      h(
        'div',
        { className: 'wb-dialog-scroll' },
        warnings.length === 0
          ? h('p', { className: 'wb-dialog-text' }, '没有警告。')
          : warnings.map((text, index) => h('p', { key: index, className: 'wb-dialog-text' }, `· ${text}`)),
      ),
    );
  }

  function SettingsDialog({ settings, presets, dataDir, presetsEmptyHint, onPatch, onClose }) {
    const closeRef = useRef(null);
    useEffect(() => {
      if (closeRef.current) closeRef.current.focus();
    }, []);
    return h(
      DialogShell,
      {
        title: '全局设置',
        onCancel: onClose,
        actions: [h('button', { key: 'ok', ref: closeRef, type: 'button', className: 'wb-btn wb-btn--primary', onClick: onClose }, '完成')],
      },
      h(
        'div',
        { className: 'wb-toggle' },
        h('span', { className: 'wb-toggle-label' }, '世界书总开关'),
        h(Switch, { checked: settings.enabled !== false, label: '世界书总开关', onChange: (next) => onPatch({ enabled: next }) }),
      ),
      h(
        Field,
        { label: '只在某个预设生效（全局）', hint: '留空＝全部会话；这里限定的预设与条目级绑定是两回事。' },
        h(PresetSelect, {
          value: settings.presetId,
          presets,
          emptyHint: presetsEmptyHint,
          onChange: (value) => onPatch({ presetId: value }),
        }),
      ),
      h(
        Field,
        {
          label: '默认扫描深度',
          hint: '只作为新建条目的默认值。条目级「扫描深度」从磁盘会话日志兜底生效，0 = 只看当前输入。',
        },
        h('input', {
          className: 'wb-input wb-input--num',
          type: 'number',
          min: 0,
          'aria-label': '默认扫描深度',
          value: settings.scanDepth,
          onChange: (event) => onPatch({ scanDepth: Math.max(0, Number(event.target.value) || 0) }),
        }),
      ),
      h(
        'div',
        { className: 'wb-toggle' },
        h('span', { className: 'wb-toggle-label' }, '把「用户消息」目标写进对话消息'),
        h(Switch, {
          checked: settings.userInjectionInMessage === true,
          label: '把用户消息目标写进对话消息',
          onChange: (next) => onPatch({ userInjectionInMessage: next }),
        }),
      ),
      h(
        'p',
        { className: 'wb-hint' },
        '默认关闭：user 目标的条目会写进系统提示词，模型照样看得到，但不会出现在你的对话气泡里。打开后内容会并进你那条消息——位置更贴近，代价是对话记录里看得见。',
      ),
      h(
        'div',
        { className: 'wb-toggle' },
        h('span', { className: 'wb-toggle-label' }, '也注入子代理会话'),
        h(Switch, {
          checked: settings.injectIntoSubagents === true,
          label: '也注入子代理会话',
          onChange: (next) => onPatch({ injectIntoSubagents: next }),
        }),
      ),
      h(
        'p',
        { className: 'wb-hint' },
        '默认关闭：子代理是去干活的，塞进整本角色设定既费 token 又干扰判断。注意子代理沿用主会话的 Agent 预设，光靠「绑定预设」挡不住它们。',
      ),
      h('span', { className: 'wb-mono' }, dataDir ? `数据目录：${dataDir}` : '数据目录：宿主未返回'),
      h('span', { className: 'wb-field-hint' }, '设置改动也计入「未保存」，点面板右上角保存后写入。'),
    );
  }

  function GroupBindingDialog({ group, presets, presetsEmptyHint, onApply, onCancel }) {
    const [picked, setPicked] = useState(() => new Set(group.character_card_ids));
    const toggle = (id) => {
      setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };
    return h(
      DialogShell,
      {
        title: `分组绑定 · ${group.name || '未命名分组'}`,
        onCancel,
        actions: [
          h('button', { key: 'cancel', type: 'button', className: 'wb-btn', onClick: onCancel }, '取消'),
          group.character_card_ids.length > 0
            ? h(
                'button',
                {
                  key: 'clear',
                  type: 'button',
                  className: 'wb-btn wb-btn--ghost',
                  onClick: () => setPicked(new Set()),
                },
                '清空绑定',
              )
            : null,
          h('button', { key: 'ok', type: 'button', className: 'wb-btn wb-btn--primary', onClick: () => onApply(Array.from(picked)) }, '确定'),
        ],
      },
      h(
        'p',
        { className: 'wb-dialog-text' },
        '选中任意预设＝本组只在这些预设的会话里生效；一个都不选＝全局。组内条目自己另绑了预设的，以条目为准。',
      ),
      presets.length === 0
        ? h('p', { className: 'wb-dialog-text' }, presetsEmptyHint)
        : h(
            'div',
            { className: 'wb-dialog-scroll' },
            h(
              'div',
              { className: 'wb-check-list' },
              presets.map((preset) =>
                h(
                  'label',
                  { key: preset.id, className: 'wb-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: picked.has(preset.id),
                    onChange: () => toggle(preset.id),
                  }),
                  h('span', { className: 'wb-check-name' }, preset.name || preset.id),
                  preset.description ? h('span', { className: 'wb-check-desc' }, preset.description) : null,
                ),
              ),
            ),
          ),
      group.character_card_ids.length > 0
        ? h('span', { className: 'wb-mono' }, `已存绑定：${group.character_card_ids.join('、')}`)
        : null,
    );
  }

  /**
   * 分组加条目。
   *
   * 这个弹窗是「组级动作不依赖当前选中项」的落点：它不读 selectedId，
   * 只认自己这一屏的勾选，所以从哪个组打开、当前选着哪条，都不影响结果。
   *
   * 已在本组的条目固定勾选且禁用：它们没法被「加入」，但必须画出来，
   * 否则用户会以为清单漏了条目，反复搜索。
   * 因此「加入 N 条」里的 N 只算本次新勾选的条数——否则一个什么都不改的提交
   * 也会显示成「加入 2 条」，点下去却什么都没发生。
   */
  function GroupAddEntriesDialog({ group, entries, groups, onApply, onCancel }) {
    const [query, setQuery] = useState('');
    // 只装「本次新勾选」的 id：已在本组的条目走 owner 判定，不进这个集合
    const [picked, setPicked] = useState(() => new Set());
    const searchRef = useRef(null);
    // 打开就能直接打字筛：组里条目一多，先点一下输入框才筛是纯浪费
    useEffect(() => {
      if (searchRef.current) searchRef.current.focus();
    }, []);

    const name = group.name || '未命名分组';
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    // 排序：未分组（最可能是要加的那条）→ 已在本组（现状参照）→ 已在其他组（隐含一次移动）。
    // 条目一多（真实数据 373 条散在 40 组里），三种状态混着排会让人翻很久才找到目标。
    // 同桶内保持原始顺序：Array.prototype.sort 是稳定排序。
    const rows = (Array.isArray(entries) ? entries : [])
      .filter((entry) => {
        if (!entry) return false;
        if (tokens.length === 0) return true;
        const keywords = Array.isArray(entry.keywords) ? entry.keywords.join(' ') : '';
        const haystack = `${entry.name || ''} ${keywords}`.toLowerCase();
        return tokens.every((token) => haystack.includes(token));
      })
      .map((entry) => {
        // 归属判定复用 groupOfEntry：和 buildGroups 的「先到先得」取舍同源，
        // 不会出现「清单说在 A 组、列表把它画在 B 组」。
        const owner = groupOfEntry(entry.id, groups);
        const member = owner != null && owner.id === group.id;
        return { entry, owner, member, bucket: owner == null ? 0 : member ? 1 : 2 };
      })
      .sort((left, right) => left.bucket - right.bucket);

    const toggle = (id) => {
      setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    let list = null;
    if (rows.length === 0) {
      list = h(
        'p',
        { className: 'wb-dialog-text' },
        tokens.length > 0 ? `没有名称或关键词包含「${query.trim()}」的条目。` : '还没有任何条目。',
      );
    } else {
      list = h(
        'div',
        { className: 'wb-picker-list' },
        rows.map(({ entry, owner, member }) => {
          const label = entry.name.trim() || '未命名条目';
          return h(
            'label',
            { key: entry.id, className: 'wb-picker-row', 'data-member': member ? 'true' : 'false' },
            h('input', {
              type: 'checkbox',
              'aria-label': label,
              checked: member || picked.has(entry.id),
              disabled: member,
              onChange: () => toggle(entry.id),
            }),
            h(
              'span',
              { className: 'wb-picker-text' },
              h('span', { className: 'wb-picker-name' }, label),
              h('span', { className: 'wb-picker-kw' }, keywordSummary(entry)),
            ),
            h(
              'span',
              { className: 'wb-picker-where' },
              member ? '已在本组' : owner ? `已在「${owner.name || '未命名分组'}」` : '未分组',
            ),
          );
        }),
      );
    }

    return h(
      DialogShell,
      {
        title: `添加条目到「${name}」`,
        onCancel,
        actions: [
          h('button', { key: 'cancel', type: 'button', className: 'wb-btn', onClick: onCancel }, '取消'),
          h(
            'button',
            {
              key: 'ok',
              type: 'button',
              className: 'wb-btn wb-btn--primary',
              disabled: picked.size === 0,
              onClick: () => onApply(Array.from(picked)),
            },
            `加入 ${picked.size} 条`,
          ),
        ],
      },
      h('input', {
        ref: searchRef,
        className: 'wb-input',
        value: query,
        placeholder: '按名称 / 关键词筛选',
        'aria-label': '筛选条目',
        onChange: (event) => setQuery(event.target.value),
      }),
      list,
      h(
        'p',
        { className: 'wb-dialog-text' },
        '勾选后立即写入磁盘；已在别的组的条目会被移到本组（一条只属于一个分组）。',
      ),
    );
  }

  /**
   * 删除分组：二选一（措辞对齐世界书Plus 的 groupDeleteOnlyGroup / groupDeleteWithEntries）。
   *
   * 默认那项「只删组」不动条目内容——删组是结构操作，不该顺手带走正文；
   * 「连条目一起删」不可撤销，所以在同一个弹窗里必须再点一次「确认删除」才算数，
   * 不指望用户记住自己刚才点的是哪个按钮。
   */
  function GroupDeleteDialog({ group, count, onDeleteOnly, onDeleteWithEntries, onCancel }) {
    const [step, setStep] = useState('choose');
    const name = group.name || '未命名分组';

    if (step === 'confirm') {
      return h(
        DialogShell,
        {
          title: '确认删除分组及条目',
          onCancel,
          actions: [
            h('button', { key: 'cancel', type: 'button', className: 'wb-btn', onClick: onCancel }, '取消'),
            h(
              'button',
              { key: 'ok', type: 'button', className: 'wb-btn wb-btn--danger', onClick: onDeleteWithEntries },
              '确认删除',
            ),
          ],
        },
        h(
          'p',
          { className: 'wb-dialog-text' },
          `「${name}」和组内 ${count} 条条目会一起从磁盘上删除，立即写入、不可撤销。`,
        ),
        h('p', { className: 'wb-dialog-text' }, '只想保留条目的话，取消后改选「仅删除分组（条目归为未分组）」。'),
      );
    }

    return h(
      DialogShell,
      {
        title: '删除分组',
        onCancel,
        actions: [h('button', { key: 'cancel', type: 'button', className: 'wb-btn', onClick: onCancel }, '取消')],
      },
      h(
        'p',
        { className: 'wb-dialog-text' },
        count > 0 ? `分组「${name}」里有 ${count} 条条目。选一种做法：` : `分组「${name}」里没有条目。选一种做法：`,
      ),
      h(
        'button',
        { type: 'button', className: 'wb-btn wb-choice', onClick: onDeleteOnly },
        '仅删除分组（条目归为未分组）',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'wb-btn wb-btn--danger wb-choice',
          // 空组时这一项和「只删组」做的事完全一样，留着只会让人以为会删掉什么
          disabled: count === 0,
          title: count === 0 ? '组内没有条目' : '不可撤销，需要再确认一次',
          onClick: () => setStep('confirm'),
        },
        '删除分组及所有条目',
      ),
    );
  }

  // ── 主面板 ───────────────────────────────────────────────────────────

  function WorldbookPanel() {
    const [phase, setPhase] = useState('loading'); // loading | ready | error
    const [error, setError] = useState('');
    const [state, setState] = useState(null);
    const [saved, setSaved] = useState(null);
    const [presets, setPresets] = useState([]);
    const [presetsError, setPresetsError] = useState('');
    const [selectedId, setSelectedId] = useState('');
    const [query, setQuery] = useState('');
    const [view, setView] = useState('list');
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState(null);
    const [openGroups, setOpenGroups] = useState({});
    const [menu, setMenu] = useState(null);
    const [dialog, setDialog] = useState(null);

    const rootRef = useRef(null);
    const menuRef = useRef(null);
    const fileRef = useRef(null);
    const savingRef = useRef(false);

    const dirty = state && saved ? countDirty(state, saved) : 0;
    const presetsEmptyHint = presetsError
      ? `预设列表加载失败：${presetsError}。下拉已禁用；点右上角菜单「重新加载」重试。`
      : '宿主没有返回预设列表（Agent 预设服务可能未就绪），下拉已禁用；点右上角菜单「重新加载」再试。';

    // 载入：state 与 presets 分开请求 —— presets 挂了不该把面板打成错误态
    const loadState = useCallback(async () => {
      const result = await request('/state');
      if (!result.ok) throw new Error(result.error);
      const next = normalizeState(result.data);
      setState(next);
      setSaved(next);
      setSelectedId((prev) => (next.entries.some((entry) => entry.id === prev) ? prev : next.entries[0] ? next.entries[0].id : ''));
      setPhase('ready');
      return next;
    }, []);

    const loadPresets = useCallback(async () => {
      const result = await request('/presets');
      if (!result.ok) {
        setPresets([]);
        setPresetsError(result.error);
        return;
      }
      setPresets(normalizePresets(result.data));
      setPresetsError('');
    }, []);

    const reload = useCallback(async () => {
      setPhase('loading');
      setError('');
      try {
        await Promise.all([loadState(), loadPresets()]);
      } catch (loadError) {
        setError(loadError && loadError.message ? loadError.message : String(loadError));
        setPhase('error');
      }
    }, [loadState, loadPresets]);

    useEffect(() => {
      void reload();
    }, [reload]);

    // 提示自动消失；错误留久一点
    useEffect(() => {
      if (!notice) return undefined;
      const timer = window.setTimeout(() => setNotice(null), notice.tone === 'error' ? 8000 : 3200);
      return () => window.clearTimeout(timer);
    }, [notice]);

    // 点击空白/按 Esc 关掉菜单（浮层自己处理 Esc）
    useEffect(() => {
      if (!menu) return undefined;
      const onPointerDown = (event) => {
        if (menuRef.current && menuRef.current.contains(event.target)) return;
        setMenu(null);
      };
      window.addEventListener('pointerdown', onPointerDown, true);
      return () => window.removeEventListener('pointerdown', onPointerDown, true);
    }, [menu]);

    // 菜单坐标：相对面板根节点算，absolute 定位不受列表滚动容器裁剪
    const openMenuAt = (event, payload) => {
      const root = rootRef.current;
      if (!root) return;
      const trigger = event && event.currentTarget ? event.currentTarget.getBoundingClientRect() : null;
      const rootRect = root.getBoundingClientRect();
      const width = 176;
      const x = trigger ? Math.max(8, Math.min(trigger.right - rootRect.left - width, rootRect.width - width - 8)) : 8;
      const y = trigger ? Math.max(8, Math.min(trigger.bottom - rootRect.top + 4, rootRect.height - 220)) : 8;
      setMenu({ ...payload, x, y });
    };

    // 保存：三个资源各走各的 PUT，失败的逐条说明（绝不静默）
    const save = useCallback(async () => {
      if (!state || !saved || savingRef.current) return;
      savingRef.current = true;
      setBusy(true);
      setNotice(null);
      // 发出去的是「按下保存那一刻的快照」。应答回来时只把「这期间没被再改过」的部分
      // 换成服务器归一化后的版本，否则保存请求在飞的时候敲的字会被应答覆盖掉
      // （即时落盘那条路径踩的是同一个坑，所以两边都用 mergeCanonical）。
      const sentEntries = state.entries;
      const sentGroups = state.groups;
      const sentSettings = state.settings;
      try {
        const [entriesResult, groupsResult, settingsResult] = await Promise.all([
          request('/entries', { method: 'PUT', body: { entries: sentEntries } }),
          request('/groups', { method: 'PUT', body: { groups: sentGroups } }),
          request('/settings', { method: 'PUT', body: sentSettings }),
        ]);
        const failures = [];

        if (entriesResult.ok) {
          const canonical = Array.isArray(entriesResult.data && entriesResult.data.entries)
            ? entriesResult.data.entries.map(fillEntry)
            : sentEntries;
          setState((prev) =>
            prev
              ? { ...prev, entries: mergeCanonical(prev.entries, sentEntries, canonical, entryFingerprint) }
              : prev,
          );
          setSaved((prev) => (prev ? { ...prev, entries: canonical } : prev));
        } else {
          failures.push(`条目：${entriesResult.error}`);
        }

        if (groupsResult.ok) {
          const canonical = Array.isArray(groupsResult.data && groupsResult.data.groups)
            ? groupsResult.data.groups.map(fillGroup)
            : sentGroups;
          setState((prev) =>
            prev ? { ...prev, groups: mergeCanonical(prev.groups, sentGroups, canonical, groupFingerprint) } : prev,
          );
          setSaved((prev) => (prev ? { ...prev, groups: canonical } : prev));
        } else {
          failures.push(`分组：${groupsResult.error}`);
        }

        if (settingsResult.ok) {
          // 应答里没带 settings（哪怕 ok:true）就保留本地值，别用默认值把用户设置抹掉
          const payload = settingsResult.data && settingsResult.data.settings;
          const canonical = payload && typeof payload === 'object' ? fillSettings(payload) : sentSettings;
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  settings:
                    settingsFingerprint(prev.settings) === settingsFingerprint(sentSettings)
                      ? canonical
                      : prev.settings,
                }
              : prev,
          );
          setSaved((prev) => (prev ? { ...prev, settings: canonical } : prev));
        } else {
          failures.push(`设置：${settingsResult.error}`);
        }

        if (failures.length) {
          setNotice({ tone: 'error', text: '保存失败 —— ' + failures.join('；') });
          // 提示条会省略号截断，失败原因必须完整看得见，所以同时弹一个清单
          setDialog({ kind: 'warnings', title: '保存失败，原因如下', warnings: failures });
        } else {
          setNotice({ tone: 'ok', text: '已保存，下一轮生效' });
        }
      } finally {
        savingRef.current = false;
        setBusy(false);
      }
    }, [state, saved]);

    // Ctrl/Cmd+S：任何焦点位置都能保存
    useEffect(() => {
      const onKeyDown = (event) => {
        const key = String(event.key || '').toLowerCase();
        if ((event.ctrlKey || event.metaKey) && key === 's') {
          event.preventDefault();
          void save();
        } else if (event.key === 'Escape') {
          setMenu(null);
          setDialog(null);
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [save]);

    // 以下都是普通状态变更（累计脏计数，等显式保存）
    const patchData = (patch) => setState((prev) => (prev ? { ...prev, ...patch } : prev));

    const patchEntry = (id, patch) => {
      setState((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.map((entry) =>
                entry.id === id ? { ...entry, ...patch, updated_at: nowIso() } : entry,
              ),
            }
          : prev,
      );
    };

    const patchGroup = (id, patch) => {
      setState((prev) =>
        prev
          ? {
              ...prev,
              groups: prev.groups.map((group) =>
                group.id === id ? { ...group, ...patch, updated_at: nowIso() } : group,
              ),
            }
          : prev,
      );
    };

    /**
     * 开关例外：条目的 enabled 与分组的 enabled 即时落盘。
     * 接口只有全量 PUT，所以「不必全量」指的是只 PUT 那一个资源（条目或分组），不动 settings。
     *
     * 已知副作用：PUT 的数组里会带上同集合其它未保存的编辑，它们会一并写盘 ——
     * 这是接口粒度决定的。宁可把它们写下去（随后脏计数归零、界面不撒谎），
     * 也不要为了让开关「只写一个字段」而把别人刚改的内容在盘上回退。
     */
    const persistEntries = async (entries, sent, label = '启用开关') => {
      const result = await request('/entries', { method: 'PUT', body: { entries } });
      if (!result.ok) {
        setNotice({ tone: 'error', text: `${label}写入失败：${result.error}` });
        return false;
      }
      const canonical = Array.isArray(result.data && result.data.entries)
        ? result.data.entries.map(fillEntry)
        : entries;
      setState((prev) =>
        prev ? { ...prev, entries: mergeCanonical(prev.entries, sent, canonical, entryFingerprint) } : prev,
      );
      setSaved((prev) => (prev ? { ...prev, entries: canonical } : prev));
      return true;
    };

    const persistGroups = async (groups, sent, label = '分组开关') => {
      const result = await request('/groups', { method: 'PUT', body: { groups } });
      if (!result.ok) {
        setNotice({ tone: 'error', text: `${label}写入失败：${result.error}` });
        return false;
      }
      const canonical = Array.isArray(result.data && result.data.groups)
        ? result.data.groups.map(fillGroup)
        : groups;
      setState((prev) =>
        prev ? { ...prev, groups: mergeCanonical(prev.groups, groups, canonical, groupFingerprint) } : prev,
      );
      setSaved((prev) => (prev ? { ...prev, groups: canonical } : prev));
      return true;
    };

    const toggleEntryEnabled = async (entry, next) => {
      const entries = state.entries.map((item) =>
        item.id === entry.id ? { ...item, enabled: next, updated_at: nowIso() } : item,
      );
      patchEntry(entry.id, { enabled: next });
      await persistEntries(entries, entries);
    };

    const toggleGroupEnabled = async (groupId, next) => {
      const groups = state.groups.map((group) =>
        group.id === groupId ? { ...group, enabled: next, updated_at: nowIso() } : group,
      );
      patchGroup(groupId, { enabled: next });
      await persistGroups(groups, groups);
    };

    const addEntry = () => {
      const entry = fillEntry({ id: makeId('wb'), name: '', inject_target: 'system', inject_position: 'append' }, 0);
      setState((prev) => (prev ? { ...prev, entries: [...prev.entries, entry] } : prev));
      setSelectedId(entry.id);
      setView('detail');
    };

    const removeEntry = (id) => {
      setDialog({
        kind: 'confirm',
        title: '删除条目',
        // 说清楚两件事：删除是立即写盘的；若还有别的未保存改动，会被一起写下去。
        message:
          '删除会立即写入磁盘，不可撤销；该条目也会从所有分组里移除。' +
          (dirty > 0 ? `注意：当前还有 ${dirty} 处未保存的改动，它们会被一并保存。` : ''),
        confirmLabel: '删除',
        danger: true,
        onConfirm: () => {
          const nextEntries = state.entries.filter((entry) => entry.id !== id);
          const nextGroups = state.groups.map((group) => ({
            ...group,
            entry_ids: group.entry_ids.filter((entryId) => entryId !== id),
            updated_at: nowIso(),
          }));
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  entries: nextEntries,
                  groups: nextGroups,
                }
              : prev,
          );
          setSelectedId((prev) => (prev === id ? '' : prev));
          setView('list');
          setDialog(null);
          // 删除是一次「完成态」，直接落盘：否则刷新后条目会复活，而它在界面上早就不见了
          void (async () => {
            const okEntries = await persistEntries(nextEntries, nextEntries, '删除条目');
            const okGroups = okEntries ? await persistGroups(nextGroups, nextGroups, '删除条目') : false;
            if (okEntries && okGroups) setNotice({ tone: 'ok', text: '条目已删除并落盘' });
          })();
        },
      });
    };

    /**
     * 归属变更（加条目 / 改所属分组）的唯一落点。
     *
     * 与 buildGroups 的 used 取舍保持一致：一条只属一组，所以先把它从所有组摘掉，
     * 有目标组再挂到目标组末尾。已经在目标组里的 id 不重排（避免每次提交都把顺序打乱）。
     */
    const placeEntries = (ids, groupId) => {
      const wanted = Array.from(new Set((Array.isArray(ids) ? ids : []).filter(Boolean)));
      if (!state) return [];
      if (wanted.length === 0) return state.groups;
      if (!groupId) {
        // 没有目标组＝移出分组：只从所有组里摘掉
        return state.groups.map((group) => {
          const kept = group.entry_ids.filter((id) => !wanted.includes(id));
          return kept.length === group.entry_ids.length
            ? group
            : { ...group, entry_ids: kept, updated_at: nowIso() };
        });
      }
      const set = new Set(wanted);
      return state.groups.map((group) => {
        const kept = group.entry_ids.filter((id) => !set.has(id));
        if (group.id !== groupId) {
          return kept.length === group.entry_ids.length
            ? group
            : { ...group, entry_ids: kept, updated_at: nowIso() };
        }
        const already = new Set(group.entry_ids);
        const added = wanted.filter((id) => !already.has(id));
        if (added.length === 0 && kept.length === group.entry_ids.length) return group;
        return { ...group, entry_ids: [...kept, ...added], updated_at: nowIso() };
      });
    };

    /** 归属是结构而不是草稿：和新建/重命名分组一样即时落盘，成功后给一句确认。 */
    const commitGroups = (nextGroups, label, noticeText) => {
      setState((prev) => (prev ? { ...prev, groups: nextGroups } : prev));
      void (async () => {
        const ok = await persistGroups(nextGroups, nextGroups, label);
        if (ok) setNotice({ tone: 'ok', text: noticeText });
      })();
    };

    const addEntriesToGroup = (groupId, ids) => {
      const group = state ? state.groups.find((item) => item.id === groupId) : null;
      if (!group) return;
      const wanted = Array.from(new Set((Array.isArray(ids) ? ids : []).filter(Boolean)));
      if (wanted.length === 0) {
        setDialog(null);
        return;
      }
      const nextGroups = placeEntries(wanted, groupId);
      setDialog(null);
      commitGroups(nextGroups, '添加条目到分组', `已向「${group.name || '未命名分组'}」加入 ${wanted.length} 条`);
    };

    const moveEntryToGroup = (entryId, groupId) => {
      const group = groupId && state ? state.groups.find((item) => item.id === groupId) : null;
      if (groupId && !group) return;
      const nextGroups = placeEntries([entryId], groupId);
      commitGroups(nextGroups, '移动条目到分组', group ? `已移到「${group.name || '未命名分组'}」` : '已移出分组');
    };

    const createGroup = () => {
      setDialog({
        kind: 'prompt',
        title: '新建分组',
        label: '分组名称',
        value: '',
        placeholder: '例如：世界观',
        confirmLabel: '创建',
        onSubmit: (text) => {
          const name = String(text || '').trim();
          if (!name) return;
          const group = fillGroup({ id: makeId('wg'), name, entry_ids: [] }, 0);
          const nextGroups = [...state.groups, group];
          setState((prev) => (prev ? { ...prev, groups: nextGroups } : prev));
          setOpenGroups((prev) => ({ ...prev, [group.id]: true }));
          setDialog(null);
          // 分组是结构而不是草稿：立即落盘，否则刷新后分组消失、里面的归属还在，很难解释
          void (async () => {
            const ok = await persistGroups(nextGroups, nextGroups, '新建分组');
            if (ok) setNotice({ tone: 'ok', text: `分组「${name}」已创建` });
          })();
        },
      });
    };

    const renameGroup = (groupId) => {
      const group = state.groups.find((item) => item.id === groupId);
      if (!group) return;
      setMenu(null);
      setDialog({
        kind: 'prompt',
        title: '重命名分组',
        label: '分组名称',
        value: group.name,
        placeholder: '分组名称',
        confirmLabel: '保存',
        onSubmit: (text) => {
          const name = String(text || '').trim();
          setDialog(null);
          if (!name) return;
          const nextGroups = state.groups.map((item) =>
            item.id === groupId ? { ...item, name, updated_at: nowIso() } : item,
          );
          setState((prev) => (prev ? { ...prev, groups: nextGroups } : prev));
          void persistGroups(nextGroups, nextGroups, '重命名分组');
        },
      });
    };

    const removeGroup = (groupId) => {
      const group = state.groups.find((item) => item.id === groupId);
      if (!group) return;
      setMenu(null);
      setDialog({ kind: 'groupDelete', groupId });
    };

    /**
     * 真正删除分组。withEntries=false 只删组（组内条目回「未分组」）；true 连条目一起删。
     *
     * 两步各写各的资源，而且是「先条目、后分组」：条目那一步失败就直接退回原状（组也放回去），
     * 不留半个删除；分组那一步失败时条目其实已经落盘，就把组退回本地状态，让界面和磁盘一致。
     * 这是本仓库一贯的口径——宁可多写一次，也不要出现「界面删了、磁盘还在」。
     */
    const deleteGroup = (groupId, withEntries) => {
      const group = state ? state.groups.find((item) => item.id === groupId) : null;
      if (!group) return;
      setDialog(null);
      const name = group.name || '未命名分组';
      // entry_ids 里可能留着已删条目的 id（历史数据），只认当前真实存在的条目
      const removed = new Set(group.entry_ids.filter((id) => state.entries.some((entry) => entry.id === id)));
      const removedEntries = state.entries.filter((entry) => removed.has(entry.id));
      const nextEntries = state.entries.filter((entry) => !removed.has(entry.id));
      const baseGroups = state.groups.filter((item) => item.id !== groupId);
      const nextGroups = withEntries
        ? baseGroups.map((item) => {
            const kept = item.entry_ids.filter((id) => !removed.has(id));
            return kept.length === item.entry_ids.length
              ? item
              : { ...item, entry_ids: kept, updated_at: nowIso() };
          })
        : baseGroups;

      setState((prev) =>
        prev ? { ...prev, entries: withEntries ? nextEntries : prev.entries, groups: nextGroups } : prev,
      );
      if (removed.has(selectedId)) {
        setSelectedId('');
        setView('list');
      }

      void (async () => {
        if (withEntries && removedEntries.length > 0) {
          const okEntries = await persistEntries(nextEntries, nextEntries, '删除分组（连带条目）');
          if (!okEntries) {
            // 条目没落盘：组和条目都放回去，别留下「组没了、条目还在盘上」的错位。
            // 条目用「补回缺席的那几条」而不是整份替换 —— 请求在飞的时候用户敲的字不能被一起抹掉。
            setState((prev) => {
              if (!prev) return prev;
              const present = new Set(prev.entries.map((entry) => entry.id));
              const restored = removedEntries.filter((entry) => !present.has(entry.id));
              return { ...prev, entries: [...prev.entries, ...restored], groups: state.groups };
            });
            return;
          }
        }
        const okGroups = await persistGroups(nextGroups, nextGroups, '删除分组');
        if (!okGroups) {
          setState((prev) => (prev ? { ...prev, groups: state.groups } : prev));
          return;
        }
        // 空组就别硬说「条目回到未分组」了——组里本来什么都没有
        setNotice({
          tone: 'ok',
          text:
            removedEntries.length === 0
              ? `分组「${name}」已删除`
              : withEntries
                ? `分组「${name}」和组内 ${removedEntries.length} 条条目已删除`
                : `分组「${name}」已删除，组内条目回到「未分组」`,
        });
      })();
    };

    const startImport = () => {
      setMenu(null);
      if (fileRef.current) {
        fileRef.current.value = '';
        fileRef.current.click();
      }
    };

    const onFilePicked = async (event) => {
      const file = event.target.files && event.target.files[0];
      if (!file) return;
      let text = '';
      try {
        text = await file.text();
      } catch (readError) {
        setNotice({ tone: 'error', text: `读取文件失败：${readError && readError.message ? readError.message : readError}` });
        return;
      }
      const result = await request('/import', { method: 'POST', body: { content: text } });
      if (!result.ok) {
        setNotice({ tone: 'error', text: `导入失败：${result.error}` });
        return;
      }
      const data = result.data && typeof result.data === 'object' ? result.data : {};
      const warnings = Array.isArray(data.warnings) ? data.warnings : [];
      let reloaded = true;
      try {
        await loadState();
      } catch (loadError) {
        reloaded = false;
        setNotice({ tone: 'error', text: `导入已写入，但重新加载失败：${loadError && loadError.message ? loadError.message : loadError}` });
      }
      // 导入在宿主侧已经落盘了，这里不能再提示「请保存」——那会让人以为不保存就丢了
      if (reloaded) setNotice({ tone: 'ok', text: `已导入 ${Number(data.importedCount) || 0} 条（已落盘）` });
      if (warnings.length > 0) {
        setDialog({ kind: 'warnings', title: '导入完成，有警告', warnings });
      }
    };

    const startExport = () => {
      setMenu(null);
      try {
        const anchor = document.createElement('a');
        anchor.href = `${API_BASE}/export`;
        anchor.rel = 'noopener';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } catch (exportError) {
        setNotice({ tone: 'error', text: `导出失败：${exportError && exportError.message ? exportError.message : exportError}` });
      }
    };

    const selectEntry = (id) => {
      setSelectedId(id);
      setView('detail');
    };

    // ── 渲染 ───────────────────────────────────────────────────────────

    const selected = state ? state.entries.find((entry) => entry.id === selectedId) || null : null;
    const filtered = state ? (query ? searchEntries(state.entries, query) : []) : [];
    const grouped = useMemo(() => (state ? buildGroups(state.entries, state.groups) : { sections: [], ungrouped: [] }), [state]);
    const selectedGroup = state && selected ? groupOfEntry(selected.id, state.groups) : null;

    const menuItems = (() => {
      if (!menu) return [];
      if (menu.kind === 'header') {
        return [
          { label: '导入 JSON…', icon: 'download', onSelect: startImport },
          { label: '导出 JSON', icon: 'upload', onSelect: startExport },
          { label: '全局设置', icon: 'sliders', onSelect: () => { setMenu(null); setDialog({ kind: 'settings' }); } },
          { separator: true },
          { label: '重新加载', icon: 'refresh', onSelect: () => { setMenu(null); void reload(); } },
        ];
      }
      const group = state ? state.groups.find((item) => item.id === menu.groupId) : null;
      if (!group) return [];
      // ⋯ 只留低频项：「加条目」和「重命名」已经提到组头上了，
      // 那两个依赖「当前选中哪条」的旧项一并删掉——正是它们让交互变得隐式。
      return [
        { label: '重命名分组', icon: 'pencil', onSelect: () => renameGroup(group.id) },
        { label: '绑定预设…', icon: 'link', onSelect: () => { setMenu(null); setDialog({ kind: 'binding', groupId: group.id }); } },
        { separator: true },
        { label: '删除分组', icon: 'trash', danger: true, onSelect: () => removeGroup(group.id) },
      ];
    })();

    let dialogNode = null;
    if (dialog && state) {
      // onCancel 统一在这里兜底：调用方只关心「确认后做什么」，取消永远是关掉
      const cancel = () => setDialog(null);
      if (dialog.kind === 'confirm') dialogNode = h(ConfirmDialog, { ...dialog, onCancel: cancel });
      else if (dialog.kind === 'prompt') dialogNode = h(PromptDialog, { ...dialog, onCancel: cancel });
      else if (dialog.kind === 'warnings') dialogNode = h(WarningsDialog, { ...dialog, onCancel: cancel });
      else if (dialog.kind === 'settings') {
        dialogNode = h(SettingsDialog, {
          settings: state.settings,
          presets,
          dataDir: state.dataDir,
          presetsEmptyHint,
          onPatch: (patch) => patchData({ settings: { ...state.settings, ...patch } }),
          onClose: () => setDialog(null),
        });
      } else if (dialog.kind === 'binding') {
        const group = state.groups.find((item) => item.id === dialog.groupId);
        dialogNode = group
          ? h(GroupBindingDialog, {
              group,
              presets,
              presetsEmptyHint,
              onApply: (ids) => {
                patchGroup(group.id, { character_card_ids: ids });
                setDialog(null);
              },
              onCancel: () => setDialog(null),
            })
          : null;
      } else if (dialog.kind === 'groupDelete') {
        const group = state.groups.find((item) => item.id === dialog.groupId);
        dialogNode = group
          ? h(GroupDeleteDialog, {
              group,
              // 只数真实存在的条目（entry_ids 里可能留着已删条目的 id）
              count: state.entries.filter((entry) => group.entry_ids.includes(entry.id)).length,
              onDeleteOnly: () => deleteGroup(group.id, false),
              onDeleteWithEntries: () => deleteGroup(group.id, true),
              onCancel: () => setDialog(null),
            })
          : null;
      } else if (dialog.kind === 'addEntries') {
        const group = state.groups.find((item) => item.id === dialog.groupId);
        dialogNode = group
          ? h(GroupAddEntriesDialog, {
              group,
              entries: state.entries,
              groups: state.groups,
              onApply: (ids) => addEntriesToGroup(group.id, ids),
              onCancel: () => setDialog(null),
            })
          : null;
      }
    }

    const head = h(
      'header',
      { className: 'wb-head' },
      h('h1', { className: 'wb-title' }, '世界书'),
      state ? h('span', { className: 'wb-count' }, `${state.entries.length} 条`) : null,
      dirty > 0 ? h('span', { className: 'wb-dirty' }, `${dirty} 处未保存`) : null,
      h('span', { className: 'wb-spacer' }),
      h(Notice, { notice }),
      // 菜单里的「全局设置 / 导出」依赖已加载的数据，loading / error 阶段先不给入口（错误态有自己的重试）
      state
        ? h(
            'button',
            {
              type: 'button',
              className: 'wb-btn wb-btn--icon wb-btn--ghost',
              'aria-label': '更多操作',
              title: '导入 / 导出 / 全局设置 / 重新加载',
              onClick: (event) => openMenuAt(event, { kind: 'header' }),
            },
            h(Icon, { name: 'more' }),
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          className: 'wb-btn wb-btn--primary',
          title: '保存（Ctrl/Cmd+S）',
          disabled: busy || dirty === 0,
          onClick: () => void save(),
        },
        h(Icon, { name: 'save' }),
        busy ? '保存中…' : '保存',
      ),
    );

    const toolbar = h(
      'div',
      { className: 'wb-toolbar' },
      h(
        'div',
        { className: 'wb-search' },
        h(Icon, { name: 'search', size: 14 }),
        h('input', {
          value: query,
          placeholder: '搜索名称 / 关键词 / 绑定预设',
          'aria-label': '搜索条目',
          onChange: (event) => setQuery(event.target.value),
        }),
        query
          ? h(
              'button',
              { type: 'button', className: 'wb-search-clear', 'aria-label': '清除搜索', onClick: () => setQuery('') },
            h(Icon, { name: 'close', size: 14 }),
          )
        : null,
      ),
      h('div', { className: 'wb-spacer' }),
      h(
        'button',
        { type: 'button', className: 'wb-btn', onClick: addEntry },
        h(Icon, { name: 'plus' }),
        '新建条目',
      ),
    );

    if (phase === 'error') {
      return h(
        'div',
        { className: 'wb-root', ref: rootRef, 'data-view': view, role: 'region', 'aria-label': '世界书' },
        h('style', { dangerouslySetInnerHTML: { __html: STYLES } }),
        head,
        h(
          'div',
          { className: 'wb-errorbox' },
          h('div', { className: 'wb-error-title' }, h(Icon, { name: 'warn' }), '世界书数据加载失败'),
          h('p', { className: 'wb-error-text' }, error || '未知错误'),
          h(
            'div',
            { className: 'wb-actions' },
            h('button', { type: 'button', className: 'wb-btn wb-btn--primary', onClick: () => void reload() }, h(Icon, { name: 'refresh' }), '重试'),
          ),
          h(
            'span',
            { className: 'wb-field-hint' },
            `接口：GET ${API_BASE}/state。404 通常意味着宿主侧插件没加载；数据文件损坏请直接看 state 返回的错误。`,
          ),
        ),
      );
    }

    if (phase === 'loading' || !state) {
      return h(
        'div',
        { className: 'wb-root', ref: rootRef, 'data-view': view, role: 'region', 'aria-label': '世界书' },
        h('style', { dangerouslySetInnerHTML: { __html: STYLES } }),
        head,
        h('div', { className: 'wb-loading' }, '加载中…'),
      );
    }

    return h(
      'div',
      { className: 'wb-root', ref: rootRef, 'data-view': view, role: 'region', 'aria-label': '世界书' },
      h('style', { dangerouslySetInnerHTML: { __html: STYLES } }),
      head,
      state.settings.enabled === false
        ? h(
            'div',
            { className: 'wb-banner' },
            h(Icon, { name: 'warn', size: 14 }),
            h('span', { className: 'wb-banner-text' }, '世界书总开关是关闭的：当前不会注入任何条目。'),
            h(
              'button',
              {
                type: 'button',
                className: 'wb-btn wb-btn--sm',
                onClick: () => patchData({ settings: { ...state.settings, enabled: true } }),
              },
              '打开总开关',
            ),
          )
        : null,
      toolbar,
      h('input', {
        ref: fileRef,
        type: 'file',
        accept: '.json,application/json',
        hidden: true,
        onChange: (event) => void onFilePicked(event),
      }),
      h(
        'div',
        { className: 'wb-body' },
        h(ListPane, {
          query: query.trim(),
          sections: grouped.sections,
          flat: filtered,
          ungrouped: grouped.ungrouped,
          presets,
          groups: state.groups,
          selectedId,
          openGroups,
          onSelect: selectEntry,
          onNewEntry: addEntry,
          onNewGroup: createGroup,
          onClearQuery: () => setQuery(''),
          onToggleGroup: (id) => setOpenGroups((prev) => ({ ...prev, [id]: prev[id] === false })),
          onToggleGroupEnabled: (id, next) => void toggleGroupEnabled(id, next),
          onGroupMenu: (id, event) => openMenuAt(event, { kind: 'group', groupId: id }),
          onRenameGroup: renameGroup,
          onAddEntries: (id) => setDialog({ kind: 'addEntries', groupId: id }),
          onGroupBinding: (id) => setDialog({ kind: 'binding', groupId: id }),
        }),
        selected
          ? h(EntryDetail, {
              key: selected.id,
              entry: selected,
              group: selectedGroup,
              groups: state.groups,
              presets,
              presetsEmptyHint,
              userInMessage: state.settings.userInjectionInMessage === true,
              onPatch: (patch) => patchEntry(selected.id, patch),
              onToggleEnabled: (next) => void toggleEntryEnabled(selected, next),
              onMoveGroup: (groupId) => moveEntryToGroup(selected.id, groupId),
              onDelete: () => removeEntry(selected.id),
              onBack: () => setView('list'),
            })
          : h(
              'div',
              { className: 'wb-detailpane' },
              h(
                'div',
                { className: 'wb-detailbody' },
                h(EmptyState, {
                  icon: 'book',
                  title: '没有选中的条目',
                  text: '从左侧列表选一条，或者新建一条。',
                  action: h('button', { type: 'button', className: 'wb-btn wb-btn--sm', onClick: addEntry }, '新建条目'),
                }),
              ),
            ),
      ),
      menu
        ? h(
            'div',
            { className: 'wb-menu', ref: menuRef, style: { left: menu.x, top: menu.y }, role: 'menu' },
            menuItems.map((item, index) =>
              item.separator
                ? h('div', { key: 'sep' + index, className: 'wb-menu-sep' })
                : h(
                    'button',
                    {
                      key: item.label,
                      type: 'button',
                      role: 'menuitem',
                      className: 'wb-menu-item' + (item.danger ? ' wb-menu-item--danger' : ''),
                      disabled: item.disabled === true,
                      onClick: item.onSelect,
                    },
                    h(Icon, { name: item.icon, size: 14 }),
                    h('span', { className: 'wb-menu-item-label' }, item.label),
                  ),
            ),
          )
        : null,
      dialogNode,
    );
  }

  // ── 侧栏图标 ─────────────────────────────────────────────────────────

  function WorldbookIcon({ size = 18, active }) {
    return h(
      'svg',
      {
        className: 'wb-sidebar-icon',
        'data-active': active ? 'true' : 'false',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2 }),
      h('path', { d: 'M8.5 4.5v15' }),
      h('path', { d: 'M12 9.5h5M12 13h5M12 16.5h3' }),
    );
  }

  // 测试钩子：没有浏览器时，test/client-logic.test.mjs 用一个极简渲染器直接调用这些组件，
  // 把「组件树能不能画出来」也纳入自测。只挂在 factory 函数对象上，DSH 只读 inject / apply。
  worldbookFactory.__components = {
    WorldbookPanel,
    EntryDetail,
    ListPane,
    Diagram,
    EntryRow,
    GroupHeader,
    PresetSelect,
    ConfirmDialog,
    PromptDialog,
    WarningsDialog,
    SettingsDialog,
    GroupBindingDialog,
    GroupAddEntriesDialog,
    GroupDeleteDialog,
  };

  return {
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'worldbook' }, WorldbookPanel));
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: 'worldbook', order: 15, label: () => '世界书' },
          WorldbookIcon,
        ),
      );
    },
  };
}

// 测试专用出口：test/client-logic.test.mjs 拿到这个 factory 后读 __pure / __styles / __components。
// 运行时不参与（DSH 只读 inject / apply），所以挂在函数对象上而不是返回值里，避免污染插件契约。
worldbookFactory.__pure = PURE;
worldbookFactory.__styles = STYLES;

window.__ModuleLoader__.load({ id: 'dsh-worldbook', factory: worldbookFactory });
