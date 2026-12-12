#!/usr/bin/env node
/**
 * 打印一个 DSH 会话里每条 `system/message` 的元信息：
 * seq / turn / step / 字符数 / 段名@order / 结尾片段。
 *
 * 用法:
 *   node scripts/dump-system-messages.mjs <session.v4.jsonl.zstd>
 *
 * 会话日志在：<DSH_HOME>/sessions/<工作区>/<会话 id>/session.v4.jsonl.zstd
 *
 * 注意：DSH 用**多帧 zstd** 追加写会话日志，整份交给 zstdDecompressSync
 * 只会解出第一帧（约 200 字节的会话头）。必须按魔数切帧逐段解。
 */
import fs from 'node:fs';
import zlib from 'node:zlib';

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

function decompressFrames(buf) {
  const starts = [];
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (ZSTD_MAGIC.every((byte, offset) => buf[i + offset] === byte)) starts.push(i);
  }
  const parts = [];
  let failed = 0;
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)));
    } catch {
      failed += 1;
    }
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames: starts.length, failed };
}

const file = process.argv[2];
if (!file) {
  console.log('用法: node scripts/dump-system-messages.mjs <session.v4.jsonl.zstd>');
  process.exit(1);
}

const { text, frames, failed } = decompressFrames(fs.readFileSync(file));
const events = [];
for (const line of text.split('\n')) {
  if (line === '') continue;
  try {
    events.push(JSON.parse(line));
  } catch {
    // 进程被杀时留下的半截行
  }
}

const hits = events.filter((event) => event.type === 'system/message');
console.log(`帧 ${frames} / 解压失败 ${failed} / 事件 ${events.length} / system 消息 ${hits.length}`);

for (const event of hits) {
  const body = (event.data?.message?.content ?? []).map((block) => block.text ?? '').join('\n\n');
  const sections = (event.data?.message?.source?.sections ?? [])
    .map((section) => `${section.name}@${section.order}`)
    .join(', ');
  const op = event.surfaceOp ?? event.intent ?? event.data?.surfaceOp;
  console.log(`\nseq=${event.seq} turn=${event.data?.turn} step=${event.data?.step} len=${body.length} op=${JSON.stringify(op)}`);
  console.log(`  sections: ${sections}`);
  console.log(`  tail: ${JSON.stringify(body.slice(-60))}`);
}
