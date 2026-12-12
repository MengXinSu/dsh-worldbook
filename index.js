/**
 * dsh-worldbook —— Host 半。
 *
 * 目标：在 DSH 的三个注入面上完整复刻「世界书Plus」的语义（DESIGN.md v2）。
 *
 * 为什么是三个注入面而不是一个：
 *   · system 目标 → `systemPrompt.section`，天然是「系统提示词」的顶部/尾部；
 *   · assistant 与 at_depth → 只能降级成系统段（`PreStepDecision` 只收 UserMessage[]，
 *     伪造 assistant 轮次会让「请求 ≠ 会话日志」）；
 *   · user 目标 → 必须走 `agent/pre-step`，因为 DSH 里「本轮用户消息」在装配阶段还没落盘，
 *     只有 pre-step 的返回值才是真正要进入本轮的那批消息。
 *
 * 数据在 DSH_HOME/worldbook 下（不在 profile 里）：插件目录只是个 Junction，
 * 数据跟着 home 走才能在重装插件时活下来。三个数据文件都是原子写。
 *
 * 只有 node:fs / node:path / node:zlib 三个依赖：Host 半跑在宿主进程里，任何第三方包
 * 都会变成加载时序和解析失败的来源。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 硬依赖声明。
 *
 * 用 `ctx.get('systemPrompt')` 在 apply 里取服务会撞上启动时序：服务还没就绪时拿到
 * undefined，于是路由/段注册被静默跳过，表现就是「装了但什么都不工作」。写进 inject
 * 之后 Cordis 保证 apply 执行时两者都在。
 */
export const inject = ['systemPrompt', 'webServer'];

// ── 常量 ────────────────────────────────────────────────────────────────

const API_PREFIX = '/api/worldbook';

/**
 * 三个系统段的取位（DESIGN §5.4）。
 * 10 尽量靠前；100 与 tavern:core 同档，因为它承载的是「本该出现在对话里的条目」的降级块；
 * 10250 = 官方最后一档（`DEPLOYMENT_PERSONA_SUFFIX` = 10200）之后、其它 10300 段之前。
 * 曾取 10500 让世界书当最后一块，但那样会把用户档案（记忆插件注入的段）挤到前面——「用户资料压轴」优先，
 * 于是让位：世界书紧跟人设后缀，用户档案收尾。
 */
const SECTION_PREPEND = { name: 'worldbook:system:prepend', order: 10 };
const SECTION_SIMULATED = { name: 'worldbook:simulated', order: 100 };
const SECTION_APPEND = { name: 'worldbook:system:append', order: 10250 };

/** 中文否定词（与上游 main.js 一字不差，23 个）。 */
const CHINESE_NEGATION_WORDS = [
  '不要', '不必', '不用', '无需', '无须', '不需', '不能', '不可', '不许',
  '暂不', '先不', '别再', '别', '勿', '莫', '禁止', '避免', '取消', '停止',
  '不是', '并非', '非', '不',
];
/** 否定窗口：否定词在命中处前 3 个字以内收尾，这次命中作废。 */
const CHINESE_NEGATION_WINDOW = 3;
/** 最长的否定词长度，用来把扫描区往前多留一点，免得跨出窗口边界的多字否定词被截断。 */
const MAX_NEGATION_LENGTH = Math.max(...CHINESE_NEGATION_WORDS.map((word) => word.length));

const SECONDARY_MATCH_MODES = ['NONE', 'AND_ANY', 'AND_ALL', 'NOT_ANY', 'NOT_ALL'];

/** 注入通道：分桶的最小单位，也是「条目最终落在哪」的唯一判定。 */
const CHANNEL_SYSTEM_PREPEND = 'system:prepend';
const CHANNEL_SYSTEM_APPEND = 'system:append';
const CHANNEL_USER_PREPEND = 'user:prepend';
const CHANNEL_USER_APPEND = 'user:append';
const CHANNEL_DEGRADED = 'degraded';

const DEFAULT_SETTINGS = {
  enabled: true,
  presetId: '',
  scanDepth: 12,
  // 默认关闭：user 目标并进用户消息会让 `<worldbook>` 块出现在对话气泡里。
  // 打开后才真正「贴近用户消息」，但要接受它在对话记录里可见。
  userInjectionInMessage: false,
  // 默认关闭：子代理是为了干活，塞进一整本角色设定既费 token 又干扰判断。
  // 而且子代理沿用主会话的 agentPreset，光靠「绑定预设」挡不住。
  injectIntoSubagents: false,
};

/**
 * 这些 source.kind 的消息不是「用户亲自打的字」：运行期上下文、时间上下文、
 * 技能目录都会被 DSH 投影成 role=user 的消息。往里塞世界书会把块贴到错误的位置。
 */
const FOREIGN_USER_SOURCE_KINDS = new Set([
  'system-prompt', 'runtime-context', 'time-context', 'skill-catalog', 'model', 'tool',
]);

/** 导入体积上限：世界书是纯文本，8MB 已经远超任何真实条目集。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * 「本轮输入」缓存的存活时间。
 *
 * 为什么需要缓存：`systemPrompt.section` 的装配发生在「本轮用户消息落盘」之前，
 * 所以装配期 `session.deriveMessages()` 里通常还没有用户刚打的这句话；而 DESIGN §3
 * 要求扫描文本必须包含当前输入。
 *
 * 关键时序（实测，非猜测）：`agent-loop/src/agent.ts` 的 preStep 里，
 *   290 行 inbox.claim()  → 296 行 systemPrompt.assemble()  → 298 行 agent/pre-step 派发
 * 也就是说**系统提示在 pre-step 之前就算好了**。只在 pre-step 里缓存会晚一步，
 * 表现为「关键词条目永远晚一轮」。所以在 `agent/inbox/claimed`（claim 时同步派发）
 * 与 `agent/pre-step` 两处各记一次，前者保证同轮命中，后者覆盖多步回合。
 *
 * 只是同轮内的一致性补偿：过期或丢失最坏退化成「关键词晚一轮命中」，
 * 不会错注入，所以不需要定时器，惰性清理即可。
 */
const CURRENT_INPUT_TTL_MS = 120000;
const CURRENT_INPUT_MAX_SESSIONS = 200;
const currentInputBySession = new Map();

/**
 * 自维护的会话历史环形缓冲。
 *
 * 为什么必须自己做：装配期拿到的 session 里**看不到历史**——实测 `deriveMessages()` 返回 []，
 * `ownEvents()` 只有 7 条当前生命周期事件（subagent/descriptor、turn/start、inbox/spliced…），
 * `snapshotEvents()` 也补不出 user/message。也就是「按 depth 扫历史」在装配期没有可信来源。
 *
 * 唯一可靠的时间点是 `agent/inbox/claimed`：消息进回合时我们就拿到了正文。于是把它记进
 * 每会话一个有界数组，扫描时用这份缓冲。代价是重启后缓冲清空，前几轮会退化成「只扫当前输入」，
 * 之后自然累积——不会错注入，只会少注入。
 */
const SESSION_HISTORY_MAX_TEXTS = 60;
const SESSION_HISTORY_TTL_MS = 6 * 60 * 60 * 1000;
const sessionHistory = new Map();

function pushSessionHistory(key, text, now) {
  if (typeof key !== 'string' || !key || !text) return;
  let entry = sessionHistory.get(key);
  if (!entry) {
    entry = { texts: [], at: now };
    sessionHistory.set(key, entry);
  }
  // 连续重复的同一句话只记一次（重试、重放都会重复 claim）
  if (entry.texts[entry.texts.length - 1] !== text) entry.texts.push(text);
  while (entry.texts.length > SESSION_HISTORY_MAX_TEXTS) entry.texts.shift();
  entry.at = now;
  if (sessionHistory.size > CURRENT_INPUT_MAX_SESSIONS) {
    for (const [id, value] of sessionHistory) {
      if (now - value.at > SESSION_HISTORY_TTL_MS) sessionHistory.delete(id);
    }
  }
}

function historyOf(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return [];
  const entry = sessionHistory.get(sessionId);
  if (!entry) return [];
  if (Date.now() - entry.at > SESSION_HISTORY_TTL_MS) {
    sessionHistory.delete(sessionId);
    return [];
  }
  return entry.texts;
}

/**
 * 记一条本轮输入。同一个 turn 内累加（一个回合可能 claim 多条），换了 turn 就重来。
 * `key` 用 SessionId：Agent.id 与 Session.id 是同一个值（Agent 接口就是 readonly id: SessionId）。
 */
function rememberClaimedInput(key, message, turn) {
  if (typeof key !== 'string' || !key) return;
  const text = messageText(message);
  if (!text) return;
  const now = Date.now();
  pushSessionHistory(key, text, now);
  const cached = currentInputBySession.get(key);
  if (cached && cached.turn === turn) {
    cached.texts.push(text);
    cached.at = now;
    return;
  }
  sweepCurrentInput(now);
  currentInputBySession.set(key, { texts: [text], at: now, turn });
}

/** 惰性清理：只在写入时扫一遍，不挂定时器。 */
function sweepCurrentInput(now) {
  if (currentInputBySession.size < CURRENT_INPUT_MAX_SESSIONS) return;
  for (const [key, value] of currentInputBySession) {
    if (now - value.at > CURRENT_INPUT_TTL_MS) currentInputBySession.delete(key);
  }
  // 还是满就丢最老的一条：丢一条只影响「同一轮更准」，不会错注入
  if (currentInputBySession.size >= CURRENT_INPUT_MAX_SESSIONS) {
    const oldest = currentInputBySession.keys().next().value;
    if (oldest !== undefined) currentInputBySession.delete(oldest);
  }
}

// ── 路径 ────────────────────────────────────────────────────────────────

function dshHome() {
  return process.env.DSH_HOME || path.join(process.env.USERPROFILE || '.', '.dsh');
}
function dataDir() {
  return path.join(dshHome(), 'worldbook');
}
function entriesFile() {
  return path.join(dataDir(), 'entries.json');
}
function groupsFile() {
  return path.join(dataDir(), 'groups.json');
}
function settingsFile() {
  return path.join(dataDir(), 'settings.json');
}
function statusFile() {
  return path.join(dataDir(), '_status.json');
}

// ── 基础工具 ────────────────────────────────────────────────────────────

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function hasOwn(source, key) {
  return Object.prototype.hasOwnProperty.call(source, key);
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
/** 上游 normalizeNumber：能转成有限数就用，否则回退。 */
function normalizeNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}
function normalizeKeywordList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}
/** 与上游一致的 id 形态：wb_<base36 时间戳>_<6 位随机>。 */
function generateId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
function isoNow() {
  return new Date().toISOString();
}
function clampInt(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/**
 * 属性值转义（DESIGN §5.1）。
 * 上游不转义，条目名里带一个引号就能把 `<worldbook>` 结构撕开；这是我们明确要修的缺陷。
 * `&` 必须第一个换，否则 `&quot;` 会被二次转义。
 */
export function escapeAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

/** 取消息里的文本块；图片/tool 块不参与匹配（工具输出不该触发世界书）。 */
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// ── 匹配（纯函数，可单测）──────────────────────────────────────────────

export function hasCjk(value) {
  return /[\u4E00-\u9FFF\u3400-\u4DBF]/.test(String(value ?? ''));
}

/**
 * 命中处之前是否被否定（DESIGN §3 的中文否定窗口）。
 *
 * 判定口径：否定词只要在命中处前 3 个字以内**收尾**，这次命中就作废。
 * 这与上游「否定词整词落进前 3 个字窗口」只差一个边界，但那个边界正好是
 * 「不要提起角色A」这种最常见的句式 —— 按上游口径 `不要` 的末尾在第 4 个字上，
 * 窗口截不到它，`角色A` 就会被误判为命中。宁可多否一点，也不要该否的没否。
 */
function isNegatedBefore(haystack, index, caseSensitive) {
  const windowStart = index - CHINESE_NEGATION_WINDOW;
  const scanStart = Math.max(0, windowStart - (MAX_NEGATION_LENGTH - 1));
  const region = haystack.slice(scanStart, index);
  for (const word of CHINESE_NEGATION_WORDS) {
    const target = caseSensitive ? word : word.toLowerCase();
    let from = 0;
    for (;;) {
      const at = region.indexOf(target, from);
      if (at < 0) break;
      if (scanStart + at + target.length > windowStart) return true;
      from = at + 1;
    }
  }
  return false;
}

/**
 * 中文关键词匹配：子串查找 + 否定窗口。
 *
 * 为什么不用 includes：整句 `不要提起角色A` 里 `角色A` 是命中子串，但语义是否定。
 * 上游用「命中处前 3 个字里有没有否定词」来否决这一处，然后继续找下一处，
 * 这样 `不要提角色A，但角色A很温柔` 仍然能命中后半句。
 */
function chineseKeywordMatches(keyword, text, caseSensitive) {
  const haystack = caseSensitive ? text : String(text).toLowerCase();
  const needle = caseSensitive ? keyword : String(keyword).toLowerCase();
  if (!needle) return false;
  let fromIndex = 0;
  while (fromIndex <= haystack.length) {
    const index = haystack.indexOf(needle, fromIndex);
    if (index < 0) return false;
    if (!isNegatedBefore(haystack, index, caseSensitive)) return true;
    // 从这次命中的下一个字符继续，避免同一处反复命中
    fromIndex = index + Math.max(needle.length, 1);
  }
  return false;
}

/** 单个关键词是否命中。非法正则在里面被吞掉，绝不外抛。 */
export function keywordMatches(keyword, text, options = {}) {
  const { isRegex = false, caseSensitive = false, wholeWord = false } = options;
  const source = String(text ?? '');
  const needle = String(keyword ?? '');
  if (!needle) return false;
  if (isRegex) {
    try {
      // 每个词新建一个 RegExp：带 g 的正则是有状态的，复用会漏掉后续命中
      return new RegExp(needle, caseSensitive ? 'g' : 'gi').test(source);
    } catch {
      // 写坏的正则不该炸掉整轮提示词装配，按未命中处理，继续试下一个词
      return false;
    }
  }
  if (hasCjk(needle)) {
    // 含 CJK 的词永远走子串：`\b` 对中文没有词边界语义
    return chineseKeywordMatches(needle, source, caseSensitive);
  }
  if (wholeWord) {
    try {
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, caseSensitive ? 'g' : 'gi').test(source);
    } catch {
      return false;
    }
  }
  return caseSensitive ? source.includes(needle) : source.toLowerCase().includes(needle.toLowerCase());
}

/**
 * 一条条目是否命中扫描文本（主关键词 OR + 次级关键词布尔判定）。
 *
 * 次级关键词永不按正则解析（DESIGN §3）：它继承主词的 case_sensitive / whole_word，
 * 因为「一条条目两套大小写规则」只会让人猜不到为什么没命中。
 * always_active 的条目根本不进这里——它不参与扫描。
 */
export function matchEntry(entry, scanText) {
  const keywords = Array.isArray(entry?.keywords) ? entry.keywords : [];
  if (keywords.length === 0) return false;
  const options = {
    isRegex: entry.is_regex === true,
    caseSensitive: entry.case_sensitive === true,
    wholeWord: entry.whole_word === true,
  };
  const primaryHit = keywords.some((keyword) => keywordMatches(keyword, scanText, options));
  if (!primaryHit) return false;

  const mode = SECONDARY_MATCH_MODES.includes(entry.secondary_match_mode)
    ? entry.secondary_match_mode
    : 'NONE';
  const secondary = normalizeKeywordList(entry.secondary_keywords);
  // 模式非 NONE 但没有次级词 → 当作没有次级条件（上游同语义）
  if (mode === 'NONE' || secondary.length === 0) return true;

  const secondaryOptions = { ...options, isRegex: false };
  const hits = secondary.map((keyword) => keywordMatches(keyword, scanText, secondaryOptions));
  const anyHit = hits.some(Boolean);
  const allHit = hits.every(Boolean);
  switch (mode) {
    case 'AND_ANY': return anyHit;
    case 'AND_ALL': return allHit;
    case 'NOT_ANY': return !anyHit;
    case 'NOT_ALL': return !allHit;
    default: return true;
  }
}

/**
 * 拼扫描文本（DESIGN §3）。
 *
 * `scanDepth = 0` 表示「只扫当前输入」，而当前输入永远是最新那条 USER 消息，
 * 所以深度 0 等价于窗口 1 —— 注意这里**不是**拿 settings.scanDepth 兜底：
 * DESIGN 明确 0 = 只扫当前输入，全局值只作为新建条目的默认值存在于数据模型里。
 */
export function buildScanText(userTexts, scanDepth) {
  const texts = Array.isArray(userTexts) ? userTexts.filter((text) => typeof text === 'string' && text.length > 0) : [];
  if (texts.length === 0) return '';
  const depth = Number(scanDepth);
  const window = Number.isFinite(depth) && depth > 0 ? Math.floor(depth) : 1;
  return texts.slice(-window).join('\n');
}

/**
 * 条目落到哪个通道（DESIGN §5.2 映射表的唯一实现）。
 *
 * at_depth 与 assistant 一律进降级段：DSH 里没有「插到历史倒数第 N 条」的合法入口，
 * 硬造只能重写整份请求，代价是请求与会话日志分叉、前缀缓存全断。
 */
export function channelOf(entry, userInMessage = true) {
  if (entry?.inject_target === 'assistant' || entry?.inject_position === 'at_depth') return CHANNEL_DEGRADED;
  const position = entry?.inject_position === 'prepend' ? 'prepend' : 'append';
  if (entry?.inject_target !== 'user') return `system:${position}`;
  // 默认把 user 目标也落到系统段：并进用户消息会让这坨文本出现在对话记录的气泡里，
  // 用户第一反应是「这什么鬼、能隐藏吗」。模型看到的内容一样，位置差别远小于可见性代价。
  return userInMessage ? `user:${position}` : `system:${position}`;
}

/** 优先级取值：0 视为 50，与上游 `(right.priority || 50)` 的排序语义一致。 */
export function effectivePriority(entry) {
  const numeric = Number(entry?.priority);
  if (!Number.isFinite(numeric) || numeric === 0) return 50;
  return numeric;
}

/** 组 → 条目反查的两张表：被禁用组的条目、被组绑定的预设。 */
function groupIndex(groups) {
  const disabledEntryIds = new Set();
  const cardIdsByEntry = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!isRecord(group)) continue;
    const entryIds = Array.isArray(group.entry_ids) ? group.entry_ids : [];
    if (group.enabled === false) {
      for (const entryId of entryIds) disabledEntryIds.add(String(entryId));
    }
    const cardIds = Array.isArray(group.character_card_ids)
      ? group.character_card_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    if (cardIds.length === 0) continue;
    for (const entryId of entryIds) {
      const key = String(entryId);
      const existing = cardIdsByEntry.get(key);
      if (existing) for (const id of cardIds) existing.add(id);
      else cardIdsByEntry.set(key, new Set(cardIds));
    }
  }
  return { disabledEntryIds, cardIdsByEntry };
}

/**
 * 预设绑定（DESIGN §4.1 的第三条过滤）。
 * 条目级绑定优先；没有条目级绑定时看组级绑定；两级都没有才是全局条目。
 */
function matchesPresetBinding(entry, presetId, cardIdsByEntry) {
  const target = typeof entry.character_card_id === 'string' ? entry.character_card_id.trim() : '';
  if (target) return Boolean(presetId) && presetId === target;
  const groupCardIds = cardIdsByEntry.get(entry.id);
  if (groupCardIds && groupCardIds.size > 0) return Boolean(presetId) && groupCardIds.has(presetId);
  return true;
}

/**
 * 选择与排序（DESIGN §4）。
 *
 * 过滤 → 分桶（常驻/命中）→ priority 降序 + 文件顺序稳定。**没有条数上限、没有 token
 * 预算**：上游没有这两个概念，命中就该整条注入，砍条目只会让人怀疑「为什么它没触发」。
 *
 * 返回已排序的条目数组；调用方按通道渲染。
 */
export function selectEntries(entries, options = {}) {
  const {
    groups = [],
    userTexts = [],
    channel,
    sessionPresetId = '',
    pluginPresetId = '',
    userInMessage = true,
  } = options;

  // 全局预设闸：设了「只在预设 X」时，其它会话里整个插件不工作
  if (pluginPresetId && pluginPresetId !== sessionPresetId) return [];

  const { disabledEntryIds, cardIdsByEntry } = groupIndex(groups);
  const picked = [];

  (Array.isArray(entries) ? entries : []).forEach((entry, index) => {
    if (!isRecord(entry)) return;
    if (entry.enabled === false) return;
    if (disabledEntryIds.has(entry.id)) return;
    if (!matchesPresetBinding(entry, sessionPresetId, cardIdsByEntry)) return;
    if (channel && channelOf(entry, userInMessage) !== channel) return;

    if (!entry.always_active) {
      // 空扫描文本不参与匹配：`.*` 这类正则会匹配空串，必须显式挡掉
      const scanText = buildScanText(userTexts, entry.scan_depth);
      if (!scanText) return;
      if (!matchEntry(entry, scanText)) return;
    }
    picked.push({ entry, index });
  });

  picked.sort((left, right) => {
    const delta = effectivePriority(right.entry) - effectivePriority(left.entry);
    // 同优先级保持文件顺序：显式比较下标，不依赖引擎的稳定排序实现
    return delta !== 0 ? delta : left.index - right.index;
  });
  return picked.map((item) => item.entry);
}

// ── 渲染（DESIGN §5.1）────────────────────────────────────────────────

function renderEntryBlock(entries, attributesOf) {
  const list = (Array.isArray(entries) ? entries : []).filter(isRecord);
  if (list.length === 0) return '';
  const lines = ['<worldbook>'];
  for (const entry of list) {
    lines.push(`<entry name="${escapeAttribute(entry.name)}"${attributesOf(entry)}>`);
    lines.push(String(entry.content ?? ''));
    lines.push('</entry>');
  }
  lines.push('</worldbook>');
  return lines.join('\n');
}

/** 常规块：无缩进、条目间无空行、空结果不产生块。 */
export function renderBlock(entries) {
  return renderEntryBlock(entries, () => '');
}

/**
 * 降级块：assistant / at_depth 条目在这里被表明身份。
 *
 * `target="assistant"` 是给模型的提示「这段本该是一次助手发言的距离上」，
 * `depth` 保留用户设置的原值 —— 我们做不到真的插到倒数第 N 条，但没必要把意图也一起丢掉。
 */
export function renderDegradedBlock(entries) {
  return renderEntryBlock(
    entries,
    // 标签要如实反映条目自己的目标：assistant 才是真 assistant，
    // system/user 只是「位置被降级」，不该被扣上 assistant 的帽子。
    (entry) =>
      ` target="${escapeAttribute(entry.inject_target ?? 'system')}" depth="${normalizeNumber(entry.insertion_depth, 0)}"`,
  );
}

/**
 * 注入示意（DESIGN §6.4 的纯函数版）。
 * 只做布局决策，不画东西：UI 和 /preview 都靠它保证「示意说的和真做的是一回事」。
 */
export function resolveInjectionDiagram(entry, userInMessage = true) {
  const channel = channelOf(entry, userInMessage);
  const depth = Math.max(0, normalizeNumber(entry.insertion_depth, 0));
  if (channel === CHANNEL_DEGRADED) {
    return { kind: 'degraded', position: 'system-section', depth, degraded: true };
  }
  if (channel === CHANNEL_USER_PREPEND || channel === CHANNEL_USER_APPEND) {
    // 用户目标的块会随消息一起落盘，所以必须明确告诉用户「它会出现在对话记录里」
    return {
      kind: 'user',
      position: channel === CHANNEL_USER_PREPEND ? 'prepend' : 'append',
      depth: 0,
      degraded: false,
      persisted: true,
    };
  }
  // user 目标但在「写进对话消息」关闭时，实际落点是系统段：示意必须如实说系统段，
  // 否则用户会以为自己配的位置生效了。
  const hiddenUser = entry?.inject_target === 'user';
  return {
    kind: 'system',
    position: channel === CHANNEL_SYSTEM_PREPEND ? 'prepend' : 'append',
    depth: 0,
    degraded: false,
    ...(hiddenUser ? { userTargetHidden: true } : {}),
  };
}

// ── 数据模型归一化（DESIGN §2）────────────────────────────────────────

/**
 * Entry 归一化。
 *
 * 这里只认 §2 里的字段名：别名（keys / constant / text …）是导入器的事，
 * 混进运行时模型会让「保存后字段消失」这种问题变得无法解释。
 */
export function normalizeEntry(input) {
  const source = isRecord(input) ? input : {};
  const target = source.inject_target === 'user' || source.inject_target === 'assistant'
    ? source.inject_target
    : 'system';
  // assistant 强制 at_depth：否则「注入到助手侧」这条策略在 DSH 里没有落点
  const position = target === 'assistant'
    ? 'at_depth'
    : source.inject_position === 'prepend' || source.inject_position === 'at_depth'
      ? source.inject_position
      : 'append';
  const createdAt = typeof source.created_at === 'string' && source.created_at ? source.created_at : isoNow();
  const updatedAt = typeof source.updated_at === 'string' && source.updated_at ? source.updated_at : createdAt;
  const mode = typeof source.secondary_match_mode === 'string'
    ? source.secondary_match_mode.trim().toUpperCase()
    : '';
  return {
    id: typeof source.id === 'string' && source.id ? source.id : generateId('wb'),
    name: source.name == null ? '' : String(source.name),
    content: source.content == null ? '' : String(source.content),
    keywords: normalizeKeywordList(source.keywords),
    is_regex: source.is_regex === true,
    case_sensitive: source.case_sensitive === true,
    whole_word: source.whole_word === true,
    always_active: source.always_active === true,
    enabled: source.enabled !== false,
    priority: normalizeNumber(source.priority, 50),
    scan_depth: Math.max(0, Math.trunc(normalizeNumber(source.scan_depth, 0))),
    inject_target: target,
    inject_position: position,
    insertion_depth: Math.max(0, Math.trunc(normalizeNumber(source.insertion_depth, 0))),
    character_card_id: typeof source.character_card_id === 'string' ? source.character_card_id.trim() : '',
    secondary_keywords: normalizeKeywordList(source.secondary_keywords),
    secondary_match_mode: SECONDARY_MATCH_MODES.includes(mode) ? mode : 'NONE',
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

export function normalizeGroup(input) {
  const source = isRecord(input) ? input : {};
  const createdAt = typeof source.created_at === 'string' && source.created_at ? source.created_at : isoNow();
  const entryIds = Array.isArray(source.entry_ids)
    ? [...new Set(source.entry_ids.map((id) => String(id ?? '')).filter(Boolean))]
    : [];
  return {
    id: typeof source.id === 'string' && source.id ? source.id : generateId('wg'),
    name: source.name == null ? '' : String(source.name),
    entry_ids: entryIds,
    character_card_ids: Array.isArray(source.character_card_ids)
      ? [...new Set(source.character_card_ids.map((id) => String(id ?? '').trim()).filter(Boolean))]
      : [],
    enabled: source.enabled !== false,
    created_at: createdAt,
    updated_at: typeof source.updated_at === 'string' && source.updated_at ? source.updated_at : createdAt,
  };
}

/**
 * Settings 归一化。
 *
 * 只吐三个字段：旧版文件里的 maxEntries / tokenBudget 到这里就被丢掉，
 * 不报错、也不回写 —— 语义上它们已经不存在了（DESIGN §2）。
 */
export function normalizeSettings(input) {
  const source = isRecord(input) ? input : {};
  return {
    enabled: source.enabled !== false,
    presetId: typeof source.presetId === 'string' ? source.presetId.trim() : '',
    scanDepth: clampInt(source.scanDepth, 0, 200, DEFAULT_SETTINGS.scanDepth),
    userInjectionInMessage: source.userInjectionInMessage === true,
    injectIntoSubagents: source.injectIntoSubagents === true,
  };
}

// ── 存储：原子写 + 读时归一化 ─────────────────────────────────────────

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // 文件不存在 / 半截 JSON 都当空处理：读失败绝不能连带整轮提示词一起失败
    return fallback;
  }
}

/**
 * 原子写：临时文件 → 回读解析校验 → rename。
 *
 * rename 在同一分区上是原子的，所以进程被杀也只可能留下一个 .tmp；
 * 回读校验挡的是「写成功了一半」这种更隐蔽的情况。
 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(temp, text, 'utf8');
  try {
    JSON.parse(fs.readFileSync(temp, 'utf8'));
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* 清不掉也不影响主流程 */ }
    throw error;
  }
  fs.renameSync(temp, file);
}

function readEntries() {
  const raw = readJsonFile(entriesFile(), []);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((entry) => normalizeEntry(entry));
}

function readGroups() {
  const raw = readJsonFile(groupsFile(), []);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((group) => normalizeGroup(group));
}

function readSettings() {
  return normalizeSettings(readJsonFile(settingsFile(), {}));
}

function writeEntries(entries) {
  writeJsonAtomic(entriesFile(), entries);
}
function writeGroups(groups) {
  writeJsonAtomic(groupsFile(), groups);
}
function writeSettings(settings) {
  writeJsonAtomic(settingsFile(), settings);
}

/** 首次启动把三个空文件落盘：之后所有读取都走「文件不存在 = 空」的兜底。 */
function ensureDataFiles() {
  try {
    if (!fs.existsSync(entriesFile())) writeEntries([]);
    if (!fs.existsSync(groupsFile())) writeGroups([]);
    if (!fs.existsSync(settingsFile())) writeSettings(DEFAULT_SETTINGS);
  } catch {
    // 数据目录不可写时插件仍然要继续跑（只是保存会失败），诊断里能看出来
  }
}

function writeStatus(payload) {
  try {
    writeJsonAtomic(statusFile(), payload);
  } catch {
    // 诊断写不进去绝不能反过来拖垮插件
  }
}

// ── 会话读取 ───────────────────────────────────────────────────────────

/**
 * 会话当前预设。
 *
 * `header.agentPreset` 只是**创建时**的事实（DSH 里它 deep-frozen），用户中途切换预设
 * 只追加一条 `agent-preset/selected` 事件（DSH 官方语义：当前预设 = header 被最后一条
 * 选择事件推进后的值）。所以按事件流从新到旧找最后一条；装配期事件流可能只有本步事件，
 * 再退到磁盘日志；最后才用 header 兜底。
 *
 * 不这么做的后果：会话创建时是 standard、后来切到自定义预设的会话，绑定该预设的条目会被
 * 误判为「预设不匹配」而永远不注入。
 */
function sessionPresetOf(session) {
  try {
    const events = readOwnEvents(session);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== 'agent-preset/selected') continue;
      const selected = event.data?.agentPreset;
      if (typeof selected === 'string' && selected.trim()) return selected.trim();
    }
  } catch {
    // 事件流拿不到就继续往下退
  }
  const fromLog = sessionLogInfo(session).preset;
  if (fromLog) return fromLog;
  const preset = session?.header?.agentPreset;
  return typeof preset === 'string' ? preset.trim() : '';
}

/**
 * 是不是子代理会话。
 *
 * 实测会话头：主会话 `origin` 缺省、无 parentSession；子代理会话三项俱全——
 * `origin: 'subagent'`、`parentSession: '<父会话 id>'`、`delegationDepth: 1`。
 * 注意**不能用 preset 区分**：子代理沿用主会话的 agentPreset（都是 standard），
 * 所以绑定预设挡不住它，只能看会话来源。
 */
function isSubagentSession(session) {
  const header = session?.header;
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return true;
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true;
  return false;
}

/**
 * 会话里所有 USER 消息的正文，旧→新。
 *
 * 只数 USER（DESIGN §3）：assistant 的回复和 tool 的输出不参与关键词匹配，
 * 否则模型自己说过的话会反复触发条目，形成自激。
 */
/**
 * 会话里「用户亲手打的字」，按可靠度分两层取。
 *
 * 第一层 `deriveMessages()` 在**装配期可能返回空数组**（实测：messageCount 0，
 * 而会话明明有十几轮）。环境里的 tavern 对这个现象也做了同样的兜底——它先试
 * deriveMessages，空了就翻 `events` / `log` 的裸事件，最后才读磁盘。
 * 我们这里补第二层：`ownEvents()`（Session 接口自带），从 user/message 事件里取正文。
 */
function userTextsOfSession(session) {
  if (!session) return [];

  const derived = deriveUserTexts(session);
  if (derived.length > 0) return derived;

  const events = readOwnEvents(session);
  if (events.length === 0) return [];
  const texts = [];
  for (const event of events) {
    if (!event || event.type !== 'user/message') continue;
    // 事件里的 data 可能就是消息本身，也可能包了一层 { message }
    const message = isRecord(event.data?.message) ? event.data.message : event.data;
    if (!isAuthoredUserMessage(message)) continue;
    const text = messageText(message);
    if (text) texts.push(text);
  }
  return texts;
}

function deriveUserTexts(session) {
  if (typeof session?.deriveMessages !== 'function') return [];
  let messages;
  try {
    messages = session.deriveMessages();
  } catch {
    return [];
  }
  if (!Array.isArray(messages)) return [];
  const texts = [];
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    // 必须和裸事件路径同一口径：DSH 会把 runtime-context / time-context / 技能目录投影成
    // role=user 的消息。不过滤的话每轮都有一条 system-reminder 挤进扫描窗口，
    // scan_depth 的 N 条窗口会被这些噪音占满，真正的历史反而扫不到。
    if (!isAuthoredUserMessage(message)) continue;
    const text = messageText(message);
    if (text) texts.push(text);
  }
  return texts;
}

/**
 * 裸事件：`ownEvents()` 只覆盖本会话「自有」事件，重启/恢复后的历史可能在继承段里，
 * 所以再并上 `snapshotEvents()` 的全量快照，按 seq 去重后按顺序返回。
 */
function readOwnEvents(session) {
  const collected = new Map();
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (const event of list) {
      if (!event || typeof event !== 'object') continue;
      const key = typeof event.seq === 'number' ? `seq:${event.seq}` : `obj:${collected.size}`;
      collected.set(key, event);
    }
  };
  try {
    if (typeof session.ownEvents === 'function') add(session.ownEvents());
  } catch {
    // 继续试快照
  }
  try {
    if (typeof session.snapshotEvents === 'function') {
      // 有些实现要求显式区间：先试无参，空了再按 [0, seq+1] 要一次全量
      let list = null;
      try {
        list = session.snapshotEvents();
      } catch {
        list = null;
      }
      if (!Array.isArray(list) || list.length === 0) {
        const end = typeof session.seq === 'number' ? session.seq + 1 : undefined;
        try {
          list = end === undefined ? null : session.snapshotEvents(0, end);
        } catch {
          list = null;
        }
      }
      add(list);
    }
  } catch {
    // 都没有就只能放弃
  }
  return [...collected.values()].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
}

/** 记下本轮待进入的消息正文；同一会话每轮覆盖，容量上限做惰性回收。 */
function rememberCurrentInput(sessionId, messages, turn) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  if (!Array.isArray(messages) || messages.length === 0) return;
  const texts = messages.filter(isAuthoredUserMessage).map(messageText).filter(Boolean);
  if (texts.length === 0) return;
  const now = Date.now();
  // pre-step 也是一次可靠的观测点，同样写进历史缓冲（连续重复会被压掉）
  for (const text of texts) pushSessionHistory(sessionId, text, now);
  sweepCurrentInput(now);
  const cached = currentInputBySession.get(sessionId);
  // pre-step 可能在同一步里带进框架消息，也可能和 inbox 那次重复；
  // 用 Set 去重后写回，避免同一句话被扫两遍把正则算两轮。
  const merged = new Set(cached && cached.turn === turn ? cached.texts : []);
  for (const text of texts) merged.add(text);
  currentInputBySession.set(sessionId, { texts: [...merged], at: now, turn });
}

function pendingInputTexts(session) {
  const id = session?.id;
  if (typeof id !== 'string' || !id) return [];
  const cached = currentInputBySession.get(id);
  if (!cached) return [];
  if (Date.now() - cached.at > CURRENT_INPUT_TTL_MS) {
    currentInputBySession.delete(id);
    return [];
  }
  return cached.texts;
}

// ── 磁盘会话日志兜底（scan_depth 唯一的可靠历史来源）──────────────────
//
// 装配期 DSH 交给插件的 session 是残缺投影：deriveMessages() 为空、
// ownEvents() 只有本轮生命周期事件（实测 messageCount 0），而磁盘上的会话日志
// 是完整的。日志是「多帧 zstd」：整份交给 zstdDecompressSync 只会解出第一帧，
// 必须按魔数 28 B5 2F FD 切段、逐段解压再拼回 JSONL。
//
// 开销控制：解压结果按 (mtimeMs, size) 缓存，文件没变就只 stat 不再解；
// 路径按会话 id 缓存（会话目录不会搬家），找不到的 30 秒内不重复翻目录。

const SESSION_LOG_FILENAME = 'session.v4.jsonl.zstd';
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SESSION_LOG_MAX_TEXTS = 200;
const SESSION_LOG_MISS_TTL_MS = 30000;
const SESSION_LOG_CACHE_MAX = 32;

const sessionLogPathCache = new Map();
const sessionLogTextCache = new Map();

function trimMap(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** 多帧 zstd → 解压后的各段缓冲。切错边界（压缩数据里恰好撞见魔数）就并到下一段重试。 */
function zstdFramesOf(buffer) {
  const positions = [];
  let cursor = 0;
  while ((cursor = buffer.indexOf(ZSTD_MAGIC, cursor)) >= 0) {
    positions.push(cursor);
    cursor += ZSTD_MAGIC.length;
  }
  if (positions.length === 0) return [];
  const parts = [];
  let start = positions[0];
  for (let index = 1; index <= positions.length; index += 1) {
    const end = index < positions.length ? positions[index] : buffer.length;
    try {
      parts.push(zlib.zstdDecompressSync(buffer.subarray(start, end)));
      start = end;
    } catch {
      // 边界不对：start 不动，用下一段更长的切片再试
    }
  }
  return parts;
}

/**
 * 会话目录名不一定是 session.id 本身：有 `session-<uuid>` 目录，也有 `<uuid>` 目录，
 * 所以三个候选都试一遍。sessions/<工作区>/<会话>/session.v4.jsonl.zstd 是当前布局。
 */
function findSessionLogFile(sessionId) {
  const cached = sessionLogPathCache.get(sessionId);
  if (cached && (cached.path || Date.now() - cached.at < SESSION_LOG_MISS_TTL_MS)) return cached.path;
  let found = '';
  try {
    const sessionsDir = path.join(dshHome(), 'sessions');
    const candidates = new Set([sessionId, `session-${sessionId}`, sessionId.replace(/^session-/, '')]);
    for (const workspace of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      const workspacePath = path.join(sessionsDir, workspace.name);
      for (const candidate of candidates) {
        // 目录名只可能是 uuid（带/不带 session- 前缀）；挡住意外的路径分隔符，不做路径拼接猜测
        if (!candidate || !/^[A-Za-z0-9_-]+$/.test(candidate)) continue;
        const file = path.join(workspacePath, candidate, SESSION_LOG_FILENAME);
        if (fs.existsSync(file)) {
          found = file;
          break;
        }
      }
      if (found) break;
    }
  } catch {
    found = '';
  }
  sessionLogPathCache.set(sessionId, { path: found, at: Date.now() });
  trimMap(sessionLogPathCache, SESSION_LOG_CACHE_MAX);
  return found;
}

/** 磁盘可能存着注入后的用户消息（user 目标 + 写进对话消息），剥掉世界书块再参与匹配。 */
function stripWorldbookBlocks(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/<worldbook\b[\s\S]*?<\/worldbook>/g, '').trim();
}

/**
 * 一次解压取两样东西：USER 正文（扫描用）和当前预设（最后一条 `agent-preset/selected`）。
 * 两件事读的是同一份日志，分开解会白解两遍。
 */
function readSessionLog(file) {
  const parts = zstdFramesOf(fs.readFileSync(file));
  const texts = [];
  let preset = '';
  for (const part of parts) {
    for (const line of part.toString('utf8').split('\n')) {
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (!event) continue;
      if (event.type === 'agent-preset/selected') {
        // 最后一条为准：header 只是创建时的事实，中途切换只记事件
        const selected = event.data?.agentPreset;
        if (typeof selected === 'string' && selected.trim()) preset = selected.trim();
        continue;
      }
      if (event.type !== 'user/message') continue;
      const message = isRecord(event.data?.message) ? event.data.message : event.data;
      if (!isAuthoredUserMessage(message)) continue;
      const text = stripWorldbookBlocks(messageText(message));
      if (text) texts.push(text);
    }
  }
  return {
    texts: texts.length > SESSION_LOG_MAX_TEXTS ? texts.slice(-SESSION_LOG_MAX_TEXTS) : texts,
    preset,
  };
}

/** 会话日志里的 USER 正文（旧→新）+ 当前预设。任何一步失败都返回空：装配期不能抛。 */
function sessionLogInfo(session) {
  const id = session?.id;
  if (typeof id !== 'string' || !id) return { texts: [], preset: '' };
  const file = findSessionLogFile(id);
  if (!file) return { texts: [], preset: '' };
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { texts: [], preset: '' };
  }
  const cached = sessionLogTextCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  let info = { texts: [], preset: '' };
  try {
    info = readSessionLog(file);
  } catch {
    info = { texts: [], preset: '' };
  }
  sessionLogTextCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ...info });
  trimMap(sessionLogTextCache, SESSION_LOG_CACHE_MAX);
  return info;
}

/**
 * 装配期真正用于扫描的 USER 文本。
 *
 * 四个来源合并（都去重，保持「旧→新」）：
 *   1. **磁盘会话日志** —— 最全，scan_depth 真正能用的那一层（引擎只解第一帧的坑见上）
 *   2. `deriveMessages()` / 裸事件 —— 正常情况下最全，实测装配期通常为空
 *   3. 自维护环形缓冲 —— 从 `agent/inbox/claimed` 累积，进程内最可靠
 *   4. 本轮 pending —— 兜底，日志还没落盘时补上这一句
 */
function scanInputs(session) {
  const derived = userTextsOfSession(session);
  const own = historyOf(session?.id);
  const pending = pendingInputTexts(session);
  const disk = sessionLogInfo(session).texts;

  const texts = [];
  const seen = new Set();
  for (const text of [...disk, ...derived, ...own, ...pending]) {
    if (!text || seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
  }
  return {
    texts,
    historyCount: texts.length,
    derivedCount: derived.length,
    ownCount: own.length,
    pendingCount: pending.length,
    diskCount: disk.length,
  };
}

/** 诊断用：把会话可见的消息形状摊开，只在「历史看起来是空的」时调用。 */
function sessionSnapshot(session) {
  try {
    const messages = session.deriveMessages();
    if (!Array.isArray(messages)) return { messagesType: typeof messages };
    const users = messages.filter((message) => message?.role === 'user');
    const lastUser = users[users.length - 1];
    const blocks = Array.isArray(lastUser?.content) ? lastUser.content : null;
    return {
      messageCount: messages.length,
      userCount: users.length,
      roles: messages.slice(-8).map((message) => (message && typeof message.role === 'string' ? message.role : '?')),
      lastUserContentType: Array.isArray(lastUser?.content) ? 'array' : typeof lastUser?.content,
      lastUserBlockTypes: blocks ? blocks.map((block) => (block && typeof block.type === 'string' ? block.type : '?')) : null,
      lastUserTextLength: lastUser ? messageText(lastUser).length : -1,
      lastUserSourceKind: isRecord(lastUser?.source) ? String(lastUser.source.kind ?? '') : '',
    };
  } catch (error) {
    return { deriveError: errorText(error) };
  }
}

/** pre-step 的 payload.agent 只有 id 是公开契约，session 是运行时附加的，取不到就降级。 */
function sessionOfAgent(agent) {
  const session = agent?.session;
  if (!session || typeof session.deriveMessages !== 'function') return null;
  if (!session.header) return null;
  return session;
}

/**
 * 一个 Agent 可能对应两个都能当 key 的 id：`agent.id` 和 `agent.session.id`。
 * 装配期只拿得到 `context.session.id`，所以两边都记一份——省得猜它们是否相等。
 */
function agentSessionIds(agent) {
  const ids = new Set();
  if (typeof agent?.id === 'string' && agent.id) ids.add(agent.id);
  try {
    const session = agent?.session;
    if (typeof session?.id === 'string' && session.id) ids.add(session.id);
  } catch {
    // 取不到 session 就只用 agent.id
  }
  return [...ids];
}

// ── 组装：把通道算成文本 ───────────────────────────────────────────────

/**
 * 一个通道的渲染文本。装配阶段抛错会让整轮请求失败，所以整段吞异常。
 * 段是「动态文本」：每次装配都按磁盘上的最新条目重算，改完下一轮即生效。
 */
/**
 * 装配期拿到的 session 可能是残缺投影：有 id、没有 deriveMessages。
 * apply 时把 agents 服务记下来，装配期就能按 id 换回真正的 Agent.session。
 * （酒馆里那句 `context.agent.session ?? context.session` 就是同一个坑的补丁。）
 */
let agentsLookup = null;

function resolveSession(context) {
  const candidate = context?.session;
  if (candidate && typeof candidate.deriveMessages === 'function') return candidate;
  const id = candidate?.id;
  if (!agentsLookup || typeof agentsLookup.get !== 'function' || typeof id !== 'string' || !id) return candidate;
  try {
    const agent = agentsLookup.get(id);
    const live = agent?.session;
    if (live && typeof live.deriveMessages === 'function') return live;
  } catch {
    // 查不到就退回原对象，行为等于没这层兜底
  }
  return candidate;
}

/** 只在「装配期看到的历史是空的」时记一次诊断，供 _status.json 排查，最多 10 分钟一次。 */
let lastScanDiagnostic = null;

function noteScanDiagnostic(payload) {
  const now = Date.now();
  if (lastScanDiagnostic && now - lastScanDiagnostic.at < 600000) return;
  lastScanDiagnostic = { at: now, ...payload };
  // 最多 10 分钟写一次：只在链路看起来断了的时候落盘，正常聊天不会产生写操作
  try {
    const current = readJsonFile(statusFile(), {});
    writeJsonAtomic(statusFile(), { ...current, scanDiagnostic: lastScanDiagnostic });
  } catch {
    // 诊断写不进去就算了
  }
}

function channelText(channel, context) {
  try {
    const session = resolveSession(context);
    if (!session) return '';
    const settings = readSettings();
    if (!settings.enabled) return '';
    if (!settings.injectIntoSubagents && isSubagentSession(session)) return '';

    const entries = readEntries();
    if (entries.length === 0) return '';
    const scan = scanInputs(session);
    const userTexts = scan.texts;
    // 有关键词条目、但磁盘日志这一层没读到任何东西 → 留现场（最常出问题的一层）。
    // 注意不能用 texts.length 判断：本轮 pending 总是有值的，会把问题掩盖掉。
    if (scan.diskCount === 0 && entries.some((entry) => entry.enabled !== false && !entry.always_active)) {
      noteScanDiagnostic({
        channel,
        historyCount: scan.historyCount,
        pendingCount: scan.pendingCount,
        ownCount: scan.ownCount,
        derivedCount: scan.derivedCount,
        diskCount: scan.diskCount,
        sessionIdUsed: typeof session?.id === 'string' ? session.id : `non-string:${typeof session?.id}`,
        bufferKeys: [...sessionHistory.keys()].slice(0, 5),
        bufferSizes: [...sessionHistory.values()].slice(0, 5).map((entry) => entry.texts.length),
        rawSessionHasDerive: typeof context?.session?.deriveMessages === 'function',
        resolvedHasDerive: typeof session.deriveMessages === 'function',
        sameSessionObject: context?.session === session,
        sessionIdKind: typeof session?.id,
        snapshot: sessionSnapshot(session),
        derivedUsers: deriveUserTexts(session).length,
        rawEvents: readOwnEvents(session).length,
        sessionHistory: historyOf(session?.id).length,
        sessionLogFile: typeof session?.id === 'string' && session.id ? findSessionLogFile(session.id) : 'no-session-id',
        zstdAvailable: typeof zlib.zstdDecompressSync === 'function',
        eventTypes: (() => {
          const counts = {};
          for (const event of readOwnEvents(session)) {
            const type = typeof event?.type === 'string' ? event.type : '?';
            counts[type] = (counts[type] || 0) + 1;
          }
          return counts;
        })(),
      });
    }
    const picked = selectEntries(entries, {
      groups: readGroups(),
      userTexts,
      channel,
      sessionPresetId: sessionPresetOf(session),
      pluginPresetId: settings.presetId,
      userInMessage: settings.userInjectionInMessage,
    });
    return channel === CHANNEL_DEGRADED ? renderDegradedBlock(picked) : renderBlock(picked);
  } catch (error) {
    noteScanDiagnostic({ channel, error: errorText(error) });
    return '';
  }
}

// ── pre-step：user 目标 ───────────────────────────────────────────────

/** 这条消息是不是「用户亲手写的那条」。 */
function isAuthoredUserMessage(message) {
  if (!message || message.role !== 'user') return false;
  const kind = isRecord(message.source) ? message.source.kind : undefined;
  if (typeof kind !== 'string' || kind === '') return true;
  return !FOREIGN_USER_SOURCE_KINDS.has(kind);
}

/**
 * 把块并进 content 的首/尾。
 *
 * 优先并进已有文本块而不是新增一个块：多块文本在部分 provider 上会被拆成多条 content，
 * 拼接位置就变得不可预期。没有文本块时才补一个新块。
 */
function mergeBlockIntoContent(content, blockText, atStart) {
  const blocks = Array.isArray(content) ? content.slice() : [];
  const textIndexes = [];
  blocks.forEach((block, index) => {
    if (block && block.type === 'text' && typeof block.text === 'string') textIndexes.push(index);
  });
  if (textIndexes.length === 0) {
    const block = { type: 'text', text: blockText };
    return atStart ? [block, ...blocks] : [...blocks, block];
  }
  const index = atStart ? textIndexes[0] : textIndexes[textIndexes.length - 1];
  const original = blocks[index].text;
  blocks[index] = {
    ...blocks[index],
    text: atStart ? `${blockText}\n${original}` : `${original}\n${blockText}`,
  };
  return blocks;
}

/**
 * 生成替换后的 messages；没有任何块时返回 null（调用方原样放行）。
 *
 * 复用原消息对象/id、只换 content（DESIGN §5.3）：DSH 会把返回值 `session.append` 落盘，
 * 换 id 会多出一条用户消息，换 source.kind 会被框架重新投影。
 */
function injectUserBlocks(messages, prependBlock, appendBlock) {
  if (!prependBlock && !appendBlock) return null;
  const list = Array.isArray(messages) ? messages : [];
  const pool = list.filter(isAuthoredUserMessage);
  if (pool.length === 0) return null;

  const plans = new Map();
  const plan = (message, block, atStart) => {
    if (!block) return;
    const index = list.indexOf(message);
    if (index < 0) return;
    const current = plans.get(index) || { prepend: '', append: '' };
    if (atStart) current.prepend = block;
    else current.append = block;
    plans.set(index, current);
  };
  plan(pool[0], prependBlock, true);
  plan(pool[pool.length - 1], appendBlock, false);

  const next = list.slice();
  for (const [index, item] of plans) {
    let content = next[index].content;
    if (item.prepend) content = mergeBlockIntoContent(content, item.prepend, true);
    if (item.append) content = mergeBlockIntoContent(content, item.append, false);
    next[index] = { ...next[index], content };
  }
  return next;
}

/**
 * pre-step 的实际改动。返回 decision 本身表示「什么都不做」。
 *
 * 先 `await next()` 再改，是为了拿到内层监听器处理过的最终消息列表：
 * 返回值是**替换**不是合并，自己拼一份「原消息」会丢掉别的插件的修改。
 */
function applyUserInjection(payload, decision) {
  if (!decision || decision.kind !== 'enter') return decision;
  const messages = Array.isArray(decision.messages) ? decision.messages : [];
  if (messages.length === 0) return decision;

  const session = sessionOfAgent(payload?.agent);
  if (!session) return decision;

  const settings = readSettings();
  if (!settings.enabled) return decision;
  // 关掉「写进对话消息」时，user 目标已经改由系统段承载，这里就什么都不用做
  if (!settings.userInjectionInMessage) return decision;
  // 子代理默认不注入（与系统段保持一致，否则会出现「系统段没注入、消息里却有」的错位）
  if (!settings.injectIntoSubagents && isSubagentSession(session)) return decision;

  const entries = readEntries();
  if (entries.length === 0) return decision;

  const groups = readGroups();
  const presetId = sessionPresetOf(session);
  // 历史 USER 消息在前、本轮待进入的消息在后：扫描文本天然按「旧→新」排列。
  // 历史走 scanInputs（含磁盘日志兜底），本轮用 messages 补；两边可能有同一句，
  // 按文本去重，否则 buildScanText 的窗口会被重复内容占掉。
  const history = scanInputs(session).texts;
  const userTexts = [...history];
  const seen = new Set(history);
  for (const message of messages) {
    const text = messageText(message);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    userTexts.push(text);
  }
  const base = {
    groups,
    userTexts,
    sessionPresetId: presetId,
    pluginPresetId: settings.presetId,
    userInMessage: true,
  };

  const prependBlock = renderBlock(selectEntries(entries, { ...base, channel: CHANNEL_USER_PREPEND }));
  const appendBlock = renderBlock(selectEntries(entries, { ...base, channel: CHANNEL_USER_APPEND }));
  const nextMessages = injectUserBlocks(messages, prependBlock, appendBlock);
  if (!nextMessages) return decision;

  // 只有 messages 变了：startsRequestSeries 等字段靠展开保留，注入是续写不是新系列
  return { ...decision, messages: nextMessages };
}

// ── HTTP：七个接口（DESIGN §7）────────────────────────────────────────

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是有效 JSON'));
      }
    });
    request.on('error', reject);
  });
}

function readState() {
  return {
    entries: readEntries(),
    groups: readGroups(),
    settings: readSettings(),
    dataDir: dataDir(),
  };
}

// ── 导入 / 导出 ────────────────────────────────────────────────────────

function addWarning(warnings, message) {
  if (!warnings.includes(message)) warnings.push(message);
}

/**
 * SillyTavern 的宏语法我们不会执行，导入时必须说清楚，否则用户会以为条目能用。
 * 判定与上游一致：只认会「写」变量或读预设上下文的宏。
 */
function addTemplateCompatibilityWarnings(content, warnings) {
  if (/\{\{\s*get_preset_variable::/i.test(content)) {
    addWarning(warnings, '导入源包含酒馆助手的 preset 变量读取宏，当前宿主没有把活动预设上下文暴露给插件，这部分语法会原样保留。');
  }
  if (/\{\{\s*format_preset_variable::/i.test(content)) {
    addWarning(warnings, '导入源包含酒馆助手的 preset 变量格式化宏，这部分语法会原样保留。');
  }
  if (/\{\{\s*(?:set|inc|dec)(?:global)?var::/i.test(content)) {
    addWarning(warnings, '导入源包含会修改变量的 SillyTavern 宏，本插件不会执行这类内联写变量宏。');
  }
  if (/\{\{\s*[.$][A-Za-z][A-Za-z0-9_-]*\s*(?:\+\+|--|\+=|-=|\|\|=?|\?\?=?|==|!=|>=|<=|>|<|=)[^}]*\}\}/.test(content)) {
    addWarning(warnings, '导入源包含带运算或赋值的 SillyTavern 变量简写表达式，本插件只支持只读取值写法。');
  }
}

function readImportString(source, key) {
  const value = isRecord(source) ? source[key] : undefined;
  return typeof value === 'string' ? value.trim() : '';
}

function readImportBoolean(source, key, fallback, warnings, label) {
  if (!isRecord(source) || !hasOwn(source, key) || source[key] == null) return fallback;
  const value = source[key];
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  addWarning(warnings, `${label} 不是布尔值，已按默认值 ${fallback} 处理。`);
  return fallback;
}

function readImportNumber(source, key, fallback, warnings, label) {
  if (!isRecord(source) || !hasOwn(source, key)) return fallback;
  const value = source[key];
  if (value == null) return fallback;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  addWarning(warnings, `${label} 不是数字，已按默认值 ${fallback} 处理。`);
  return fallback;
}

function readImportKeywords(source, key, warnings, label) {
  if (!isRecord(source) || !hasOwn(source, key) || source[key] == null) return [];
  const value = source[key];
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
  }
  addWarning(warnings, `${label} 不是字符串数组，已忽略。`);
  return [];
}

/** Operit 原生条目（也是本插件自己导出的格式）。 */
function parseOperitEntries(rawEntries, warnings) {
  const entries = [];
  for (const raw of rawEntries) {
    if (!isRecord(raw)) continue;
    const name = readImportString(raw, 'name');
    const content = typeof raw.content === 'string' ? raw.content : '';
    if (!name || !content) {
      addWarning(warnings, '部分 Operit 条目缺少 name 或 content，已跳过。');
      continue;
    }
    entries.push({
      name,
      content,
      keywords: readImportKeywords(raw, 'keywords', warnings, 'Operit 条目 keywords'),
      is_regex: readImportBoolean(raw, 'is_regex', false, warnings, 'Operit 条目 is_regex'),
      case_sensitive: readImportBoolean(raw, 'case_sensitive', false, warnings, 'Operit 条目 case_sensitive'),
      whole_word: readImportBoolean(raw, 'whole_word', false, warnings, 'Operit 条目 whole_word'),
      always_active: readImportBoolean(raw, 'always_active', false, warnings, 'Operit 条目 always_active'),
      enabled: readImportBoolean(raw, 'enabled', true, warnings, 'Operit 条目 enabled'),
      priority: readImportNumber(raw, 'priority', 50, warnings, 'Operit 条目 priority'),
      scan_depth: readImportNumber(raw, 'scan_depth', 0, warnings, 'Operit 条目 scan_depth'),
      inject_target: raw.inject_target,
      inject_position: raw.inject_position,
      insertion_depth: readImportNumber(raw, 'insertion_depth', 0, warnings, 'Operit 条目 insertion_depth'),
      secondary_keywords: readImportKeywords(raw, 'secondary_keywords', warnings, 'Operit 条目 secondary_keywords'),
      secondary_match_mode: raw.secondary_match_mode,
    });
  }
  return entries;
}

function resolveCharacterBookPlacement(rawEntry, extensions, warnings) {
  const position = typeof rawEntry.position === 'string' ? rawEntry.position.trim().toLowerCase() : '';
  const roleValue = hasOwn(rawEntry, 'role') ? rawEntry.role : extensions.role;
  const depthValue = hasOwn(rawEntry, 'depth') ? rawEntry.depth : extensions.depth;
  const roleTarget = () => {
    if (roleValue === 1 || roleValue === 'user') return 'user';
    if (roleValue === 2 || roleValue === 'assistant' || roleValue === 'char') return 'assistant';
    if (roleValue == null || roleValue === 0 || roleValue === 'system') return 'system';
    addWarning(warnings, `角色卡世界书包含未识别的 role 值 ${String(roleValue)}，已按 system 处理。`);
    return 'system';
  };
  switch (position) {
    case '':
      return { inject_target: 'system', inject_position: 'append', insertion_depth: 0 };
    case 'before_char':
      return { inject_target: 'system', inject_position: 'prepend', insertion_depth: 0 };
    case 'after_char':
      return { inject_target: 'system', inject_position: 'append', insertion_depth: 0 };
    case 'top_an':
      addWarning(warnings, '角色卡世界书位置 top_an 已近似映射为系统提示词顶部插入。');
      return { inject_target: 'system', inject_position: 'prepend', insertion_depth: 0 };
    case 'bottom_an':
    case 'after_examples':
      addWarning(warnings, `角色卡世界书位置 ${position} 已近似映射为系统提示词尾部插入。`);
      return { inject_target: 'system', inject_position: 'append', insertion_depth: 0 };
    case 'at_depth':
    case 'in_chat':
      return {
        inject_target: roleTarget(),
        inject_position: 'at_depth',
        insertion_depth: normalizeNumber(depthValue, 0),
      };
    default:
      addWarning(warnings, `角色卡世界书位置 ${position} 暂不支持，已按系统提示词尾部插入。`);
      return { inject_target: 'system', inject_position: 'append', insertion_depth: 0 };
  }
}

/** SillyTavern 独立世界书：`{ entries: { "0": {...}, "1": {...} } }`。 */
function parseSillyTavernWorldBook(raw, warnings) {
  if (!isRecord(raw.entries) || Array.isArray(raw.entries)) return [];
  const entries = [];
  for (const rawEntry of Object.values(raw.entries)) {
    if (!isRecord(rawEntry)) continue;
    const name = readImportString(rawEntry, 'name') || readImportString(rawEntry, 'comment') || readImportString(rawEntry, 'id');
    const content = typeof rawEntry.content === 'string' ? rawEntry.content : '';
    if (!name || !content) {
      addWarning(warnings, '部分 SillyTavern 条目缺少 name/comment 或 content，已跳过。');
      continue;
    }
    const alwaysActive = readImportBoolean(rawEntry, 'constant', false, warnings, 'SillyTavern 条目 constant');
    const keywords = readImportKeywords(rawEntry, 'key', warnings, 'SillyTavern 条目 key');
    if (keywords.length === 0 && !alwaysActive) {
      addWarning(warnings, '部分 SillyTavern 条目既没有主关键词也不是常驻条目，已跳过。');
      continue;
    }
    addTemplateCompatibilityWarnings(content, warnings);
    const secondary = readImportKeywords(rawEntry, 'keysecondary', warnings, 'SillyTavern 条目 keysecondary');
    const selective = readImportBoolean(rawEntry, 'selective', false, warnings, 'SillyTavern 条目 selective');
    if (secondary.length > 0 && !selective) {
      addWarning(warnings, '导入源含 keysecondary 但 selective 未开启，按 SillyTavern 语义忽略次级关键词。');
    }
    entries.push({
      name,
      content,
      keywords,
      is_regex: readImportBoolean(rawEntry, 'use_regex', false, warnings, 'SillyTavern 条目 use_regex'),
      case_sensitive: readImportBoolean(rawEntry, 'caseSensitive', false, warnings, 'SillyTavern 条目 caseSensitive'),
      whole_word: readImportBoolean(rawEntry, 'match_whole_words', false, warnings, 'SillyTavern 条目 match_whole_words'),
      always_active: alwaysActive,
      enabled: !readImportBoolean(rawEntry, 'disable', false, warnings, 'SillyTavern 条目 disable'),
      priority: hasOwn(rawEntry, 'display_index')
        ? readImportNumber(rawEntry, 'display_index', 50, warnings, 'SillyTavern 条目 display_index')
        : readImportNumber(rawEntry, 'order', 50, warnings, 'SillyTavern 条目 order'),
      scan_depth: hasOwn(rawEntry, 'scanDepth')
        ? readImportNumber(rawEntry, 'scanDepth', 0, warnings, 'SillyTavern 条目 scanDepth')
        : readImportNumber(rawEntry, 'depth', 0, warnings, 'SillyTavern 条目 depth'),
      inject_target: 'system',
      inject_position: 'append',
      insertion_depth: 0,
      secondary_keywords: selective === true ? secondary : [],
      secondary_match_mode: selective === true && secondary.length > 0 ? 'AND_ANY' : 'NONE',
    });
  }
  return entries;
}

/** 角色卡内嵌世界书：`{ entries: [ { keys, content, extensions } ] }`。 */
function parseCharacterBook(raw, warnings) {
  if (!Array.isArray(raw.entries)) return [];
  const entries = [];
  for (const rawEntry of raw.entries) {
    if (!isRecord(rawEntry)) continue;
    const name = readImportString(rawEntry, 'comment') || readImportString(rawEntry, 'name') || readImportString(rawEntry, 'id');
    const content = typeof rawEntry.content === 'string' ? rawEntry.content : '';
    if (!name || !content) {
      addWarning(warnings, '部分角色卡世界书条目缺少 comment/name 或 content，已跳过。');
      continue;
    }
    const alwaysActive = readImportBoolean(rawEntry, 'constant', false, warnings, 'character_book 条目 constant');
    const keywords = readImportKeywords(rawEntry, 'keys', warnings, 'character_book 条目 keys');
    if (keywords.length === 0 && !alwaysActive) {
      addWarning(warnings, '部分角色卡世界书条目既没有主关键词也不是常驻条目，已跳过。');
      continue;
    }
    addTemplateCompatibilityWarnings(content, warnings);
    const extensions = isRecord(rawEntry.extensions) ? rawEntry.extensions : {};
    const secondary = readImportKeywords(rawEntry, 'secondary_keys', warnings, 'character_book 条目 secondary_keys');
    const selective = readImportBoolean(rawEntry, 'selective', false, warnings, 'character_book 条目 selective');
    if (secondary.length > 0 && !selective) {
      addWarning(warnings, '角色卡世界书含 secondary_keys 但 selective 未开启，按语义忽略次级关键词。');
    }
    const placement = resolveCharacterBookPlacement(rawEntry, extensions, warnings);
    entries.push({
      name,
      content,
      keywords,
      is_regex: readImportBoolean(rawEntry, 'use_regex', false, warnings, 'character_book 条目 use_regex'),
      case_sensitive: readImportBoolean(extensions, 'case_sensitive', false, warnings, 'character_book 条目 extensions.case_sensitive'),
      whole_word: readImportBoolean(rawEntry, 'match_whole_words', false, warnings, 'character_book 条目 match_whole_words'),
      always_active: alwaysActive,
      enabled: readImportBoolean(rawEntry, 'enabled', true, warnings, 'character_book 条目 enabled'),
      priority: readImportNumber(rawEntry, 'insertion_order', 50, warnings, 'character_book 条目 insertion_order'),
      scan_depth: readImportNumber(extensions, 'depth', 0, warnings, 'character_book 条目 extensions.depth'),
      inject_target: placement.inject_target,
      inject_position: placement.inject_position,
      insertion_depth: placement.insertion_depth,
      secondary_keywords: selective === true ? secondary : [],
      secondary_match_mode: selective === true && secondary.length > 0 ? 'AND_ANY' : 'NONE',
    });
  }
  return entries;
}

/**
 * 判断 entries 数组更像我方（keywords / always_active / inject_target）还是角色卡（keys / insertion_order）。
 * 自己导出的文件必须能原样导回来，所以这条判断要在 character_book 之前跑。
 */
function looksLikeOperitEntries(rawEntries) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return false;
  let operitLike = 0;
  let characterBookLike = 0;
  for (const rawEntry of rawEntries) {
    if (!isRecord(rawEntry)) continue;
    if (hasOwn(rawEntry, 'keywords') || hasOwn(rawEntry, 'always_active') || hasOwn(rawEntry, 'inject_target')) operitLike += 1;
    if (hasOwn(rawEntry, 'keys') || hasOwn(rawEntry, 'insertion_order') || hasOwn(rawEntry, 'secondary_keys')) characterBookLike += 1;
  }
  return operitLike > 0 && operitLike >= characterBookLike;
}

function parseImportPayload(raw) {
  const warnings = [];

  if (Array.isArray(raw)) {
    const entries = parseOperitEntries(raw, warnings);
    if (entries.length === 0) throw new Error('没有可导入的条目');
    return { sourceType: 'operit_entries', entries, warnings };
  }
  if (!isRecord(raw)) throw new Error('导入内容不是世界书 JSON 结构');

  if (looksLikeOperitEntries(raw.entries)) {
    const entries = parseOperitEntries(raw.entries, warnings);
    if (entries.length > 0) return { sourceType: 'operit_entries', entries, warnings };
  }
  if (isRecord(raw.character_book)) {
    const entries = parseCharacterBook(raw.character_book, warnings);
    if (entries.length > 0) return { sourceType: 'character_book', entries, warnings };
  }
  if (isRecord(raw.originalData)) {
    const asCharacterBook = parseCharacterBook(raw.originalData, warnings);
    if (asCharacterBook.length > 0) return { sourceType: 'character_book', entries: asCharacterBook, warnings };
    const asWorldBook = parseSillyTavernWorldBook(raw.originalData, warnings);
    if (asWorldBook.length > 0) return { sourceType: 'sillytavern_worldbook', entries: asWorldBook, warnings };
  }
  const worldBook = parseSillyTavernWorldBook(raw, warnings);
  if (worldBook.length > 0) return { sourceType: 'sillytavern_worldbook', entries: worldBook, warnings };
  const characterBook = parseCharacterBook(raw, warnings);
  if (characterBook.length > 0) return { sourceType: 'character_book', entries: characterBook, warnings };

  throw new Error('暂不支持该世界书格式（支持 Operit、SillyTavern 独立世界书、角色卡内嵌 character_book）');
}

/** 导出：与导入端对称的 Operit 形状，去掉运行期字段，可直接回导。 */
function buildExport(entries) {
  return {
    meta: {
      format: 'operit_worldbook_plus_export',
      exported_at: isoNow(),
      count: entries.length,
    },
    entries: entries.map((entry) => {
      const copy = { ...entry };
      delete copy.id;
      delete copy.created_at;
      delete copy.updated_at;
      return copy;
    }),
  };
}

// ── 预览（注入示意 + 当前会注入的块）──────────────────────────────────

/**
 * /preview 的计算。
 *
 * 它没有会话：HTTP 请求是浏览器来的，拿不到 AssembleContext。所以按查询参数给的
 * `q` 当本轮输入来跑匹配，并把「未接入会话历史」写进 warnings —— 预览可以近似，
 * 但不能假装自己是精确的。
 */
function previewReport(query) {
  const settings = readSettings();
  const entries = readEntries();
  const groups = readGroups();
  const { disabledEntryIds, cardIdsByEntry } = groupIndex(groups);
  const q = typeof query.q === 'string' ? query.q : '';
  const presetId = typeof query.presetId === 'string' ? query.presetId.trim() : '';
  const userTexts = q ? [q] : [];
  const base = {
    groups,
    userTexts,
    sessionPresetId: presetId,
    pluginPresetId: settings.enabled ? settings.presetId : '',
    userInMessage: settings.userInjectionInMessage,
  };

  const channels = [
    CHANNEL_SYSTEM_PREPEND,
    CHANNEL_SYSTEM_APPEND,
    CHANNEL_USER_PREPEND,
    CHANNEL_USER_APPEND,
    CHANNEL_DEGRADED,
  ];
  const buckets = {};
  const selectedByEntry = new Map();
  for (const channel of channels) {
    buckets[channel] = selectEntries(entries, { ...base, channel });
    for (const entry of buckets[channel]) selectedByEntry.set(entry.id, channel);
  }

  const warnings = [];
  if (!settings.enabled) warnings.push('世界书总开关是关闭的：当前不会注入任何条目。');
  if (settings.presetId && settings.presetId !== presetId) {
    warnings.push(`设置里限定只在预设「${settings.presetId}」生效，与本次预览的预设「${presetId || '（空）'}」不符。`);
  }
  if (!q) warnings.push('未传 q 参数：关键词条目按空输入计算，通常不会命中；常驻条目不受影响。');
  warnings.push('预览不接入会话历史，扫描深度按「q 即本轮输入」近似；真实装配会带上最近 N 条 USER 消息。');

  const rows = entries.map((entry) => {
    const channel = channelOf(entry, settings.userInjectionInMessage);
    const selected = selectedByEntry.has(entry.id);
    let skipped = '';
    if (!selected) {
      if (entry.enabled === false) skipped = 'disabled';
      else if (disabledEntryIds.has(entry.id)) skipped = 'group-disabled';
      else if (!matchesPresetBinding(entry, presetId, cardIdsByEntry)) skipped = 'preset-mismatch';
      else if (!entry.always_active) skipped = 'no-match';
      else skipped = 'blocked';
    }
    return {
      id: entry.id,
      name: entry.name,
      channel,
      degraded: channel === CHANNEL_DEGRADED,
      always_active: entry.always_active === true,
      priority: effectivePriority(entry),
      selected,
      skipped,
      diagram: resolveInjectionDiagram(entry, settings.userInjectionInMessage),
    };
  });

  return {
    input: { q, presetId, settings },
    entryCount: entries.length,
    selectedCount: selectedByEntry.size,
    entries: rows,
    blocks: {
      systemPrepend: renderBlock(buckets[CHANNEL_SYSTEM_PREPEND]),
      systemAppend: renderBlock(buckets[CHANNEL_SYSTEM_APPEND]),
      degraded: renderDegradedBlock(buckets[CHANNEL_DEGRADED]),
      userPrepend: renderBlock(buckets[CHANNEL_USER_PREPEND]),
      userAppend: renderBlock(buckets[CHANNEL_USER_APPEND]),
    },
    warnings,
  };
}

// ── 路由 ───────────────────────────────────────────────────────────────

/**
 * 当前宿主里可选的 Agent 预设。面板的「绑定预设」用真实列表，而不是让人手填 id。
 * 故意在请求时现取：插件启动时该服务可能还没就绪，取不到就返回空列表，面板降级成只显示已存的 id。
 */
async function listAgentPresets(ctx) {
  // 只能通过 ctx.get 取：`agentPresets` 不在 inject 里，直接读属性会抛
  // 「cannot get property "agentPresets" without inject」，连后面的兜底都进不去。
  let service;
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined;
  } catch {
    service = undefined;
  }
  if (!service || typeof service.list !== 'function') return [];
  try {
    const presets = await service.list();
    if (!Array.isArray(presets)) return [];
    return presets.map((preset) => ({
      id: String(preset?.id ?? preset?.name ?? ''),
      name: String(preset?.name ?? preset?.id ?? ''),
      description: String(preset?.description ?? ''),
    })).filter((preset) => preset.id);
  } catch {
    return [];
  }
}

function createRequestHandler(ctx) {
  return async (request, response) => {
    try {
      const url = new URL(request.url || '/', 'http://localhost');
      const route = url.pathname.slice(API_PREFIX.length).replace(/^\/+/, '');
      const method = String(request.method || 'GET').toUpperCase();

      if (route === 'state' && method === 'GET') {
        return sendJson(response, 200, { ok: true, data: readState() });
      }

      if (route === 'presets' && method === 'GET') {
        return sendJson(response, 200, { ok: true, data: { presets: await listAgentPresets(ctx) } });
      }

      if (route === 'entries' && method === 'PUT') {
        const body = await readBody(request);
        const incoming = Array.isArray(body) ? body : Array.isArray(body?.entries) ? body.entries : [];
        const entries = incoming.filter(isRecord).map((entry) => normalizeEntry(entry));
        writeEntries(entries);
        return sendJson(response, 200, { ok: true, data: { entries } });
      }

      if (route === 'groups' && method === 'PUT') {
        const body = await readBody(request);
        const incoming = Array.isArray(body) ? body : Array.isArray(body?.groups) ? body.groups : [];
        const groups = incoming.filter(isRecord).map((group) => normalizeGroup(group));
        writeGroups(groups);
        return sendJson(response, 200, { ok: true, data: { groups } });
      }

      if (route === 'settings' && method === 'PUT') {
        const body = await readBody(request);
        const incoming = isRecord(body?.settings) ? body.settings : isRecord(body) ? body : {};
        // 合并而不是覆盖：客户端只改一个开关时不该把 presetId / scanDepth 抹掉
        const settings = normalizeSettings({ ...readSettings(), ...incoming });
        writeSettings(settings);
        return sendJson(response, 200, { ok: true, data: { settings } });
      }

      if (route === 'import' && method === 'POST') {
        const body = await readBody(request);
        let payload = body;
        if (isRecord(body) && typeof body.content === 'string' && body.content.trim()) {
          try {
            payload = JSON.parse(body.content);
          } catch {
            throw new Error('导入内容不是有效 JSON');
          }
        } else if (isRecord(body) && body.payload != null) {
          payload = body.payload;
        }
        const parsed = parseImportPayload(payload);
        const now = isoNow();
        const imported = parsed.entries.map((entry) => normalizeEntry({
          ...entry,
          id: generateId('wb'),
          created_at: now,
          updated_at: now,
        }));
        const entries = [...readEntries(), ...imported];
        writeEntries(entries);
        return sendJson(response, 200, {
          ok: true,
          data: {
            sourceType: parsed.sourceType,
            importedCount: imported.length,
            warningCount: parsed.warnings.length,
            warnings: parsed.warnings,
            entries: imported,
          },
        });
      }

      if (route === 'export' && method === 'GET') {
        const payload = buildExport(readEntries());
        const body = JSON.stringify(payload, null, 2);
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-disposition': `attachment; filename="worldbook-${Date.now()}.json"`,
        });
        return response.end(body);
      }

      if (route === 'preview' && method === 'GET') {
        const query = Object.fromEntries(url.searchParams.entries());
        return sendJson(response, 200, { ok: true, data: previewReport(query) });
      }

      return sendJson(response, 404, { ok: false, error: `未知接口：${method} ${url.pathname}` });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: errorText(error) });
    }
  };
}

// ══════════════════════════════════════════════════════════════════════
// Agent 工具：一个入口工具 + 按需加载的六个具体工具
// ══════════════════════════════════════════════════════════════════════
//
// 模型只看见 `worldbook` 一个工具；list/get/save/delete/toggle/groups 全走
// action 分派，没有 open/close 的加载态。DSH 的工具注册天生是全局的（per-session
// 试过 createScope，拿不到 agent），合并后恒定 1 个 schema，也不会「忘了 close」。

function textBlock(text) {
  return [{ type: 'text', text }];
}

/** 条目的摘要视图：带上它所在的分组，免得 AI 还得再查一遍分组。 */
function summaryOf(entry, groups) {
  let groupId = '';
  let groupName = '';
  for (const group of Array.isArray(groups) ? groups : []) {
    if (Array.isArray(group.entry_ids) && group.entry_ids.includes(entry.id)) {
      groupId = group.id;
      groupName = group.name || '';
      break;
    }
  }
  return {
    id: entry.id,
    name: entry.name,
    keywords: entry.keywords,
    always_active: entry.always_active === true,
    enabled: entry.enabled !== false,
    priority: entry.priority,
    scan_depth: entry.scan_depth,
    inject_target: entry.inject_target,
    inject_position: entry.inject_position,
    group_id: groupId || null,
    group_name: groupName || null,
  };
}

function groupView(group, entries) {
  const ids = Array.isArray(group.entry_ids) ? group.entry_ids : [];
  return {
    id: group.id,
    name: group.name,
    enabled: group.enabled !== false,
    entry_count: ids.filter((id) => entries.some((entry) => entry.id === id)).length,
    character_card_ids: Array.isArray(group.character_card_ids) ? group.character_card_ids : [],
  };
}

function summaryLine(entry) {
  const tags = [];
  if (entry.always_active) tags.push('常驻');
  else if (entry.keywords.length > 0) tags.push(`关键词:${entry.keywords.join('、')}`);
  else tags.push('无触发条件');
  if (!entry.enabled) tags.push('已禁用');
  if (entry.group_name) tags.push(`组:${entry.group_name}`);
  return `- ${entry.name} (${entry.id}) · ${tags.join(' · ')} · 优先级 ${entry.priority} · 目标 ${entry.inject_target}/${entry.inject_position}`;
}

function asKeywordList(value) {
  return normalizeKeywordList(value);
}

/** 六个具体工具的定义。只在入口工具 open 之后才会注册。 */
function buildWorldbookTools() {
  const listTool = {
    name: 'worldbook_list',
    description: '列出世界书条目摘要（名称、关键词、是否常驻、启用状态、所属分组）。只读。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '按名称或关键词过滤，大小写不敏感' },
        group_id: { type: 'string', description: '只看这个分组里的条目' },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          total: { type: 'number' },
          entries: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (args, value) =>
        textBlock(
          value.total === 0
            ? '没有匹配的条目。'
            : `共 ${value.total} 条：\n${value.entries.map(summaryLine).join('\n')}`,
        ),
    },
    execute: async (args) => {
      const entries = readEntries();
      const groups = readGroups();
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const groupId = typeof args.group_id === 'string' ? args.group_id.trim() : '';
      const out = [];
      for (const entry of entries) {
        const summary = summaryOf(entry, groups);
        if (groupId && summary.group_id !== groupId) continue;
        if (query) {
          const haystack = `${entry.name} ${entry.keywords.join(' ')}`.toLowerCase();
          if (!haystack.includes(query)) continue;
        }
        out.push(summary);
      }
      return { total: out.length, entries: out };
    },
  };

  const getTool = {
    name: 'worldbook_get',
    description: '读取一条世界书条目的完整内容（含全部字段与所属分组）。只读。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '条目 id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          entry: { type: 'object' },
          group: { type: 'object' },
        },
      },
      render: (args, value) =>
        textBlock(
          [
            `条目：${value.entry.name} (${value.entry.id})`,
            `触发：${value.entry.always_active ? '常驻' : value.entry.keywords.length ? `关键词 ${value.entry.keywords.join('、')}` : '无'}`,
            `启用：${value.entry.enabled ? '是' : '否'} · 优先级 ${value.entry.priority} · 扫描深度 ${value.entry.scan_depth}`,
            `注入：${value.entry.inject_target}/${value.entry.inject_position}`,
            `分组：${value.group.group_name || '未分组'}`,
            '',
            value.entry.content,
          ].join('\n'),
        ),
    },
    execute: async (args) => {
      const id = String(args.id ?? '').trim();
      const entry = readEntries().find((item) => item.id === id);
      if (!entry) throw new Error(`条目不存在：${id || '(空 id)'}`);
      const groups = readGroups();
      return { entry, group: summaryOf(entry, groups) };
    },
  };

  const saveTool = {
    name: 'worldbook_save',
    description:
      '新建或更新世界书条目（省略 id 新建，给了 id 就更新；只改传入的字段）。新建时 name 和 content 必填。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '更新已有条目时给 id；省略则新建' },
        name: { type: 'string', description: '条目名称（新建必填）' },
        content: { type: 'string', description: '注入内容（新建必填）' },
        keywords: { type: 'array', items: { type: 'string' }, description: '触发关键词' },
        always_active: { type: 'boolean', description: '常驻注入（不需要关键词）' },
        enabled: { type: 'boolean', description: '是否启用，默认 true' },
        priority: { type: 'number', description: '优先级，默认 50' },
        scan_depth: { type: 'number', description: '扫描最近 N 条用户消息，0=只看当前输入' },
        inject_target: { type: 'string', enum: ['system', 'user', 'assistant'] },
        inject_position: { type: 'string', enum: ['prepend', 'append', 'at_depth'] },
        insertion_depth: { type: 'number', description: 'at_depth 时的插入深度' },
        character_card_id: { type: 'string', description: '绑定预设 id（空=全局）' },
        secondary_keywords: { type: 'array', items: { type: 'string' } },
        secondary_match_mode: { type: 'string', enum: SECONDARY_MATCH_MODES },
        group_id: { type: 'string', description: '移入这个分组；空字符串=移出分组；省略=不动' },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          created: { type: 'boolean' },
          entry: { type: 'object' },
        },
      },
      render: (args, value) =>
        textBlock(
          `${value.created ? '已创建' : '已更新'}：${value.entry.name} (${value.id})${value.entry.group_name ? ` · 分组「${value.entry.group_name}」` : ''}`,
        ),
    },
    execute: async (args) => {
      const now = isoNow();
      const entries = readEntries();
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      const targetGroupId = args.group_id !== undefined ? String(args.group_id ?? '').trim() : null;
      if (targetGroupId) {
        const groups = readGroups();
        if (!groups.some((group) => group.id === targetGroupId)) throw new Error(`分组不存在：${targetGroupId}`);
      }
      const patch = {};
      if (args.name !== undefined) patch.name = String(args.name);
      if (args.content !== undefined) patch.content = String(args.content);
      if (args.keywords !== undefined) patch.keywords = asKeywordList(args.keywords);
      if (args.always_active !== undefined) patch.always_active = args.always_active === true;
      if (args.enabled !== undefined) patch.enabled = args.enabled !== false;
      if (args.priority !== undefined) patch.priority = clampInt(args.priority, 0, 100000, 50);
      if (args.scan_depth !== undefined) patch.scan_depth = clampInt(args.scan_depth, 0, 100000, 0);
      if (args.inject_target !== undefined) patch.inject_target = args.inject_target;
      if (args.inject_position !== undefined) patch.inject_position = args.inject_position;
      if (args.insertion_depth !== undefined) patch.insertion_depth = clampInt(args.insertion_depth, 0, 100000, 0);
      if (args.character_card_id !== undefined) patch.character_card_id = String(args.character_card_id);
      if (args.secondary_keywords !== undefined) patch.secondary_keywords = asKeywordList(args.secondary_keywords);
      if (args.secondary_match_mode !== undefined) patch.secondary_match_mode = args.secondary_match_mode;

      let created = false;
      let saved;
      let nextEntries;
      if (id) {
        const index = entries.findIndex((entry) => entry.id === id);
        if (index < 0) throw new Error(`条目不存在：${id}`);
        saved = normalizeEntry({ ...entries[index], ...patch, updated_at: now });
        nextEntries = entries.slice();
        nextEntries[index] = saved;
      } else {
        const name = String(patch.name ?? '').trim();
        if (!name) throw new Error('新建条目需要 name');
        if (!String(patch.content ?? '').trim()) throw new Error('新建条目需要 content');
        created = true;
        saved = normalizeEntry({ ...patch, id: generateId('wb'), created_at: now, updated_at: now });
        nextEntries = [...entries, saved];
      }
      writeEntries(nextEntries);

      if (targetGroupId !== null) {
        const groups = readGroups();
        const nextGroups = groups.map((group) => {
          const kept = group.entry_ids.filter((entryId) => entryId !== saved.id);
          if (group.id === targetGroupId) {
            return { ...group, entry_ids: [...kept, saved.id], updated_at: now };
          }
          return kept.length === group.entry_ids.length ? group : { ...group, entry_ids: kept, updated_at: now };
        });
        writeGroups(nextGroups);
      }
      return { id: saved.id, created, entry: summaryOf(saved, readGroups()) };
    },
  };

  const deleteTool = {
    name: 'worldbook_delete',
    description: '删除一条世界书条目，并把它从所有分组里摘掉。不可撤销。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '条目 id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          deleted: { type: 'boolean' },
        },
      },
      render: (args, value) => textBlock(`已删除：${value.name} (${value.id})`),
    },
    execute: async (args) => {
      const id = String(args.id ?? '').trim();
      const entries = readEntries();
      const entry = entries.find((item) => item.id === id);
      if (!entry) throw new Error(`条目不存在：${id || '(空 id)'}`);
      const nextEntries = entries.filter((item) => item.id !== id);
      const groups = readGroups();
      const nextGroups = groups.map((group) => {
        const kept = group.entry_ids.filter((entryId) => entryId !== id);
        return kept.length === group.entry_ids.length ? group : { ...group, entry_ids: kept, updated_at: isoNow() };
      });
      writeEntries(nextEntries);
      writeGroups(nextGroups);
      return { id, name: entry.name, deleted: true };
    },
  };

  const toggleTool = {
    name: 'worldbook_toggle',
    description: '启用或禁用一条世界书条目（禁用后保留数据，但不参与注入）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '条目 id' },
        enabled: { type: 'boolean', description: 'true 启用 / false 禁用' },
      },
      required: ['id', 'enabled'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          enabled: { type: 'boolean' },
        },
      },
      render: (args, value) => textBlock(`${value.enabled ? '已启用' : '已禁用'}：${value.name} (${value.id})`),
    },
    execute: async (args) => {
      const id = String(args.id ?? '').trim();
      const enabled = args.enabled !== false;
      const entries = readEntries();
      const index = entries.findIndex((item) => item.id === id);
      if (index < 0) throw new Error(`条目不存在：${id || '(空 id)'}`);
      const next = entries.slice();
      next[index] = { ...entries[index], enabled, updated_at: isoNow() };
      writeEntries(next);
      return { id, name: entries[index].name, enabled };
    },
  };

  const groupsTool = {
    name: 'worldbook_groups',
    description:
      '分组操作：list 列分组；create 新建；update 改名称/条目集合/启用/绑定预设；delete 删除（可连条目一起删）；move_entry 把条目移入或移出分组。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete', 'move_entry'] },
        group_id: { type: 'string', description: 'update / delete / move_entry 用；move_entry 传空字符串表示移出分组' },
        name: { type: 'string', description: 'create / update 用' },
        entry_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'update：组内条目的全量集合；move_entry：要移动的条目',
        },
        enabled: { type: 'boolean', description: 'update 用' },
        character_card_ids: { type: 'array', items: { type: 'string' }, description: 'update：绑定的预设 id 集合' },
        delete_entries: { type: 'boolean', description: 'delete：是否连组内条目一起删' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          groups: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (args, value) => {
        if (value.action === 'list') {
          return textBlock(
            value.groups.length === 0
              ? '还没有分组。'
              : `共 ${value.groups.length} 个分组：\n${value.groups
                  .map((group) => `- ${group.name} (${group.id}) · ${group.entry_count} 条${group.enabled ? '' : ' · 已禁用'}`)
                  .join('\n')}`,
          );
        }
        return textBlock(`已完成：${value.action}`);
      },
    },
    execute: async (args) => {
      const action = String(args.action ?? '').trim();
      const now = isoNow();
      const entries = readEntries();
      let groups = readGroups();
      const findGroup = (id) => groups.find((group) => group.id === id);

      if (action === 'list') {
        return { action, groups: groups.map((group) => groupView(group, entries)) };
      }

      if (action === 'create') {
        const name = String(args.name ?? '').trim();
        if (!name) throw new Error('create 需要 name');
        const group = normalizeGroup({
          id: generateId('wg'),
          name,
          entry_ids: Array.isArray(args.entry_ids) ? args.entry_ids : [],
          character_card_ids: Array.isArray(args.character_card_ids) ? args.character_card_ids : [],
          created_at: now,
          updated_at: now,
        });
        groups = [...groups, group];
        writeGroups(groups);
        return { action, groups: [groupView(group, entries)] };
      }

      const groupId = String(args.group_id ?? '').trim();
      const group = findGroup(groupId);
      if (!group) throw new Error(`分组不存在：${groupId || '(空 id)'}`);

      if (action === 'update') {
        const patch = { updated_at: now };
        if (args.name !== undefined) patch.name = String(args.name);
        if (args.enabled !== undefined) patch.enabled = args.enabled !== false;
        if (Array.isArray(args.entry_ids)) patch.entry_ids = args.entry_ids.map(String);
        if (Array.isArray(args.character_card_ids)) patch.character_card_ids = args.character_card_ids.map(String);
        groups = groups.map((item) => (item.id === groupId ? normalizeGroup({ ...item, ...patch }) : item));
        writeGroups(groups);
        return { action, groups: [groupView(findGroup(groupId), entries)] };
      }

      if (action === 'delete') {
        const removeEntries = args.delete_entries === true;
        const removedIds = new Set(group.entry_ids.filter((id) => entries.some((entry) => entry.id === id)));
        let nextEntries = entries;
        if (removeEntries && removedIds.size > 0) {
          nextEntries = entries.filter((entry) => !removedIds.has(entry.id));
        }
        groups = groups
          .filter((item) => item.id !== groupId)
          .map((item) => {
            const kept = item.entry_ids.filter((id) => !removedIds.has(id));
            return kept.length === item.entry_ids.length ? item : { ...item, entry_ids: kept, updated_at: now };
          });
        if (removeEntries) writeEntries(nextEntries);
        writeGroups(groups);
        return { action, groups: [] };
      }

      if (action === 'move_entry') {
        const ids = Array.isArray(args.entry_ids) ? args.entry_ids.map(String).filter(Boolean) : [];
        if (ids.length === 0) throw new Error('move_entry 需要 entry_ids');
        const moving = new Set(ids);
        groups = groups.map((item) => {
          const kept = item.entry_ids.filter((id) => !moving.has(id));
          if (item.id === groupId) {
            return { ...item, entry_ids: [...kept, ...ids], updated_at: now };
          }
          return kept.length === item.entry_ids.length ? item : { ...item, entry_ids: kept, updated_at: now };
        });
        writeGroups(groups);
        return { action, groups: [groupView(findGroup(groupId), entries)] };
      }

      throw new Error(`未知 action：${action}`);
    },
  };

  return [listTool, getTool, saveTool, deleteTool, toggleTool, groupsTool];
}

/**
 * 对外唯一的工具：六个动作收进一个 action 参数。
 *
 * 只注册这一个，工具表里恒为 1 个 schema；动作分派在 execute 里做，
 * 校验也从 JSON Schema 挪进来（未知 action 直接给出可用清单）。
 */
function buildWorldbookTool() {
  const tools = buildWorldbookTools();
  const byAction = {
    list: tools[0],
    get: tools[1],
    save: tools[2],
    delete: tools[3],
    toggle: tools[4],
    groups: tools[5],
  };

  return {
    name: 'worldbook',
    description: [
      '世界书读写（单入口，用 action 选操作）：',
      'list 列条目摘要（可选 query / group_id 过滤）；',
      'get 读一条全文（id）；',
      'save 新建或更新（无 id 新建、需 name+content；有 id 只改传入字段；group_id 可一并移组）；',
      'delete 删除（id，不可撤销）；',
      'toggle 启用/禁用（id, enabled）；',
      'groups 分组管理（group_action = list|create|update|delete|move_entry）。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'save', 'delete', 'toggle', 'groups'],
          description: '要执行的操作',
        },
        query: { type: 'string', description: 'list：按名称或关键词过滤，大小写不敏感' },
        group_id: {
          type: 'string',
          description: 'list 过滤分组 / groups 的目标分组 / save 移入分组（空字符串=移出）',
        },
        id: { type: 'string', description: 'get / save（更新）/ delete / toggle 的条目 id' },
        enabled: { type: 'boolean', description: 'save / toggle：启用状态' },
        name: { type: 'string', description: 'save：条目名称（新建必填）' },
        content: { type: 'string', description: 'save：注入内容（新建必填）' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'save：触发关键词' },
        always_active: { type: 'boolean', description: 'save：常驻注入' },
        priority: { type: 'number', description: 'save：优先级，默认 50' },
        scan_depth: { type: 'number', description: 'save：扫描最近 N 条用户消息，0=只看当前输入' },
        inject_target: { type: 'string', enum: ['system', 'user', 'assistant'] },
        inject_position: { type: 'string', enum: ['prepend', 'append', 'at_depth'] },
        insertion_depth: { type: 'number', description: 'save：at_depth 时的插入深度' },
        character_card_id: { type: 'string', description: 'save：绑定预设 id（空=全局）' },
        secondary_keywords: { type: 'array', items: { type: 'string' } },
        secondary_match_mode: { type: 'string', enum: SECONDARY_MATCH_MODES },
        group_action: {
          type: 'string',
          enum: ['list', 'create', 'update', 'delete', 'move_entry'],
          description: 'action=groups 时的子操作',
        },
        entry_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'groups：update 的条目全量集合 / move_entry 要移动的条目',
        },
        character_card_ids: { type: 'array', items: { type: 'string' }, description: 'groups：绑定的预设 id' },
        delete_entries: { type: 'boolean', description: 'groups delete：是否连条目一起删' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    isConcurrencySafe: (args) => args?.action === 'list' || args?.action === 'get',
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          id: { type: 'string' },
          text: { type: 'string' },
        },
      },
      render: (args, value) => textBlock(value.text),
    },
    execute: async (args) => {
      const action = String(args?.action ?? '').trim();
      const tool = byAction[action];
      if (!tool) {
        throw new Error(`未知 action：${action || '(空)'}；可用 list/get/save/delete/toggle/groups`);
      }
      const inner =
        action === 'groups'
          ? { ...args, action: String(args?.group_action ?? 'list').trim() }
          : { ...args };
      const value = await tool.execute(inner, {});
      const text = tool.output
        .render(inner, value)
        .map((block) => block.text ?? '')
        .join('');
      const groups = Array.isArray(value?.groups) && value.groups.length === 1 ? value.groups[0] : undefined;
      const id = value?.id ?? value?.entry?.id ?? groups?.id;
      return { action, id: typeof id === 'string' ? id : '', text };
    },
  };
}

// ── 插件入口 ───────────────────────────────────────────────────────────

export function apply(ctx) {
  const disposers = [];
  let cleaned = false;

  // 装配期的 session 可能是残缺投影，用 agents 服务按 id 换回真身
  try {
    agentsLookup = typeof ctx?.get === 'function' ? ctx.get('agents') ?? null : null;
  } catch {
    agentsLookup = null;
  }

  // 诊断：装上却「什么都不工作」时，第一件事就是看这个文件里哪一格是 false
  const status = {
    plugin: 'dsh-worldbook',
    dataDir: dataDir(),
    loadedAt: Date.now(),
    hasAgents: Boolean(agentsLookup),
    hasTools: false,
    toolError: '',
    toolScope: '',
    hasSystemPrompt: Boolean(ctx?.systemPrompt && typeof ctx.systemPrompt.section === 'function'),
    hasWebServer: Boolean(ctx?.webServer && typeof ctx.webServer.register === 'function'),
    sections: {},
    sectionErrors: {},
    inbox: false,
    inboxError: '',
    preStep: false,
    preStepError: '',
    route: false,
    routeError: '',
    disposers: 0,
  };

  /** 注册一个资源并把清理函数收进来；失败只记诊断，不让整个插件起不来。 */
  const register = (factory, onError) => {
    try {
      const dispose = factory();
      if (typeof dispose === 'function') disposers.push(dispose);
      return true;
    } catch (error) {
      onError(errorText(error));
      return false;
    }
  };

  // 0) Agent 工具：一个 `worldbook`，action 分派（list/get/save/delete/toggle/groups）
  let toolsService = null;
  try {
    toolsService = typeof ctx?.get === 'function' ? ctx.get('tools') ?? null : null;
  } catch {
    toolsService = null;
  }
  status.hasTools = Boolean(toolsService && typeof toolsService.register === 'function');
  if (status.hasTools) {
    status.toolScope = 'single';
    register(
      () => toolsService.register(buildWorldbookTool()),
      (message) => {
        status.toolError = message;
      },
    );
  }

  // 1) 三个系统段：system 目标（顶部/尾部）+ assistant/at_depth 的降级块
  const sectionPlan = [
    { section: SECTION_PREPEND, channel: CHANNEL_SYSTEM_PREPEND },
    { section: SECTION_SIMULATED, channel: CHANNEL_DEGRADED },
    { section: SECTION_APPEND, channel: CHANNEL_SYSTEM_APPEND },
  ];
  if (status.hasSystemPrompt) {
    for (const { section, channel } of sectionPlan) {
      const ok = register(
        () => ctx.systemPrompt.section({
          name: section.name,
          order: section.order,
          // interpolate:false —— 条目正文是用户的自由文本，里面可能有 {{…}}，
          // 交给 DSH 做变量插值会因未知变量导致整轮装配失败
          interpolate: false,
          text: (context) => channelText(channel, context),
        }),
        (message) => {
          status.sectionErrors[section.name] = message;
        },
      );
      status.sections[section.name] = ok ? `ok(order ${section.order})` : 'failed';
    }
  } else {
    for (const { section } of sectionPlan) status.sections[section.name] = 'missing-service';
  }

  // 2) inbox/claimed：本轮输入的**最早**可观测点。
  // agent-loop 在 preStep 里先 claim（→ 本事件）再 assemble 系统提示，所以这里记下的
  // 文本，同轮装配时就能看见；只在 pre-step 记会晚一步，关键词条目会永远晚一轮命中。
  if (typeof ctx?.on === 'function') {
    status.inbox = register(
      () => ctx.on('agent/inbox/claimed', (payload) => {
        try {
          for (const id of agentSessionIds(payload?.agent)) rememberClaimedInput(id, payload?.message, payload?.turn);
        } catch {
          // 这一路只是准确性优化，绝不能因为它打断正常回合
        }
      }),
      (message) => {
        status.inboxError = message;
      },
    );
  }

  // 3) pre-step：user 目标唯一能落地的地方
  if (typeof ctx?.on === 'function') {
    status.preStep = register(
      () => ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        try {
          // 先记下本轮输入：system 段装配时可能还看不到这批消息
          for (const id of agentSessionIds(payload?.agent)) rememberCurrentInput(id, decision?.messages, payload?.turn);
          return applyUserInjection(payload, decision);
        } catch {
          // 注入失败必须放行原decision，否则整轮对话被一个世界书条目带崩
          return decision;
        }
      }),
      (message) => {
        status.preStepError = message;
      },
    );
  } else {
    status.preStepError = 'ctx.on 不可用';
  }

  // 4) 路由：kind:'prefix'，handler 必须写在 route 对象里
  if (status.hasWebServer) {
    status.route = register(
      () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: createRequestHandler(ctx) }),
      (message) => {
        status.routeError = message;
      },
    );
  } else {
    status.routeError = 'webServer 服务不可用';
  }

  // 5) 数据文件只在缺失时补一次（完成态写，不是每轮写）
  ensureDataFiles();

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    // 逆序释放：路由在任何段之后注册，先撤外部依赖再撤内部
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // 清理失败不能挡住剩下的 disposer
      }
    }
    status.disposedAt = Date.now();
    status.disposers = disposers.length;
    writeStatus(status);
  };

  status.disposers = disposers.length;
  writeStatus(status);

  // 双保险：ctx.effect 负责「插件卸载」，返回值负责「宿主主动调用 cleanup」
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => cleanup);
    } catch {
      // effect 不可用时返回值仍然是唯一清理路径，不能因此失败
    }
  }
  return cleanup;
}
