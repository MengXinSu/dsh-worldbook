#!/usr/bin/env node
/**
 * 把 Operit 世界书Plus 的数据迁进 dsh-worldbook。
 *
 * 只做一件事：读源文件 → 用插件自己的 normalizeEntry/normalizeGroup 归一化 → 原子写。
 * 不猜绑定关系：分组上原来绑的是角色卡 id，DSH 里没有角色卡，这些 id 会显示成
 * 「失效绑定」并且**不生效**（安全侧）。绑定请到面板里重新选预设。
 *
 * 用法：
 *   node scripts/migrate-operit.mjs            # 预演，只打印不写盘
 *   node scripts/migrate-operit.mjs --apply    # 真写（会先备份现有数据）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeEntry, normalizeGroup } from '../index.js';

const SOURCE_DIR = process.env.WB_SOURCE_DIR || '';
if (!SOURCE_DIR) {
  console.error('用法：WB_SOURCE_DIR=<世界书导出目录> node scripts/migrate-operit.mjs [--apply]');
  process.exit(2);
}

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const TARGET_DIR = path.join(DSH_HOME, 'worldbook');
const APPLY = process.argv.includes('--apply');

/** 临时文件 → 回读校验 → rename，和宿主侧同一套写法。 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  JSON.parse(fs.readFileSync(tmp, 'utf8'));
  fs.renameSync(tmp, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readIfExists(file) {
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const sourceEntries = readJson(path.join(SOURCE_DIR, 'entries.json'));
const sourceGroups = readIfExists(path.join(SOURCE_DIR, 'groups.json')) || [];

const entries = sourceEntries.filter((entry) => entry && typeof entry === 'object').map((entry) => normalizeEntry(entry));
const groups = sourceGroups.filter((group) => group && typeof group === 'object').map((group) => normalizeGroup(group));

const entryIds = new Set(entries.map((entry) => entry.id));

// 分组里指向不存在条目的 id 要清掉，否则面板会出现「0 条的组」
let danglingRefs = 0;
for (const group of groups) {
  const kept = group.entry_ids.filter((id) => entryIds.has(id));
  danglingRefs += group.entry_ids.length - kept.length;
  group.entry_ids = kept;
}

const boundGroups = groups.filter((group) => (group.character_card_ids || []).length > 0);
const boundEntries = entries.filter((entry) => entry.character_card_id);
const alwaysActive = entries.filter((entry) => entry.always_active).length;
const byTarget = entries.reduce((acc, entry) => {
  acc[entry.inject_target] = (acc[entry.inject_target] || 0) + 1;
  return acc;
}, {});
const byMode = entries.reduce((acc, entry) => {
  acc[entry.secondary_match_mode] = (acc[entry.secondary_match_mode] || 0) + 1;
  return acc;
}, {});

console.log('源目录：', SOURCE_DIR);
console.log('目标目录：', TARGET_DIR);
console.log('模式：', APPLY ? '真写（会先备份）' : '预演（不写盘）');
console.log('---');
console.log(`条目：${entries.length}  分组：${groups.length}`);
console.log(`常驻条目：${alwaysActive}   按注入目标：`, byTarget);
console.log(`次级判定模式分布：`, byMode);
console.log(`带角色卡绑定的分组：${boundGroups.length}（迁移后为「失效绑定」，不生效）`);
console.log(`带角色卡绑定的条目：${boundEntries.length}（同上）`);
console.log(`分组里指向已不存在条目的引用：${danglingRefs} 条，已清理`);

const withoutKeywords = entries.filter((entry) => !entry.always_active && entry.keywords.length === 0);
console.log(`既非常驻、又没有关键词的条目：${withoutKeywords.length}（这些永远不会触发，可能是想删的）`);

if (!APPLY) {
  console.log('\n预演结束。确认无误后加 --apply 真写。');
  process.exit(0);
}

// 备份现有数据，任何一步失败都不该让原文件丢
const backupDir = path.join(TARGET_DIR, `_backup-migrate-${stamp()}`);
fs.mkdirSync(backupDir, { recursive: true });
for (const name of ['entries.json', 'groups.json', 'settings.json']) {
  const file = path.join(TARGET_DIR, name);
  if (fs.existsSync(file)) fs.copyFileSync(file, path.join(backupDir, name));
}
console.log(`\n已备份原数据到：${backupDir}`);

writeJsonAtomic(path.join(TARGET_DIR, 'entries.json'), entries);
writeJsonAtomic(path.join(TARGET_DIR, 'groups.json'), groups);
console.log('已写入 entries.json / groups.json');
console.log('\n下一步：重启 DSH（Host 半只认启动时的代码），然后打开侧栏「世界书」核对。');
