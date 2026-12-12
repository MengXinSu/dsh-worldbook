# dsh-worldbook

> DeepSeek Harness 的独立世界书（lorebook）插件：把常驻 / 关键词 / 正则触发的设定条目，按优先级注入系统提示词，附带可分组的面板与一个 AI 读写工具。

在 DSH 0.2.x（Windows desktop profile）实机验证：面板、注入链路、AI 工具、四套测试（125 项）。

## 特性

- **条目模型**：关键词（OR）、正则、大小写敏感、整词匹配、次级关键词 5 种判定（AND_ANY / AND_ALL / NOT_ANY / NOT_ALL）、中文否定窗口（"不要提起…"不算命中）
- **扫描窗口**：当前输入 + 最近 N 条用户消息；装配期从磁盘会话日志兜底读取（DSH 装配期 `session` 拿不到历史）
- **注入目标**：`system`（前 / 后）、`user`（默认写进系统段，可切换为并进用户消息）、`assistant` / `at_depth`（降级为系统段并如实标注）
- **优先级排序**，命中即整条注入，不做 token 预算（由使用方自己控制条目长度）
- **分组**：组开关、组内条目全量编辑、组绑定预设；删除分组可选"连条目一起删"
- **导入导出**：兼容 Operit / SillyTavern 风格的世界书 JSON
- **面板**：列表 + 详情 + "注入示意"（如实画出条目落在系统提示词哪一段，降级项明确标注）
- **AI 工具**：单入口 `worldbook`，`action = list / get / save / delete / toggle / groups`
- **零运行时依赖**：只用 `node:fs` / `node:path` / `node:zlib`

## 安装

本仓库尚未发布到 npm。DSH 插件按 profile 加载，手动安装方式：

```powershell
# 1) 克隆到任意目录
git clone https://github.com/MengXinSu/dsh-worldbook.git D:\plugins\dsh-worldbook

# 2) 在 profile 的 node_modules 里建 Junction（Windows）
#    <DSH_HOME> 默认是 %USERPROFILE%\.dsh
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-worldbook" `
  -Target "D:\plugins\dsh-worldbook"
```

然后在 profile 的 `package.json` 里加入依赖（`link:` 或 `file:`）并把插件名加进 `dsh.profile.bundles`，重启 DSH。

> 面板在侧栏「世界书」。Host 半改动后必须**完全重启 DSH**；Client 半改动刷新页面即可。

## 使用

1. 打开侧栏「世界书」→ 右上「＋ 新建条目」
2. 填名称、关键词、注入内容；需要每轮都注入就打开「常驻激活」
3. 详情最下方「预览 → 注入示意」确认落点
4. 让 AI 读写：直接调用 `worldbook` 工具（例如 `{"action":"save","name":"王城","content":"…"}`）

### AI 工具

| action | 作用 |
|---|---|
| `list` | 列条目摘要（可按 `query` / `group_id` 过滤） |
| `get` | 读一条全文（`id`） |
| `save` | 新建（无 `id`，需 `name` + `content`）或更新（只改传入字段）；`group_id` 可一并移组 |
| `delete` | 删除（不可撤销） |
| `toggle` | 启用 / 禁用（`id`, `enabled`） |
| `groups` | 分组管理：`group_action = list / create / update / delete / move_entry` |

## 注入位置

三个系统段各有一个 `order`，DSH 按 `order` 升序拼接（同号按段名字母序）：

| section | order | 说明 |
|---|---|---|
| `worldbook:system:prepend` | 10 | 尽量靠前 |
| `worldbook:simulated` | 100 | assistant / at_depth 的降级块 |
| `worldbook:system:append` | 10250 | 官方最后一档（`DEPLOYMENT_PERSONA_SUFFIX` = 10200）之后 |

> **实测提醒**：DeepSeek 路由声明了 `systemPromptUpdate: "in-history"`。新建会话的第一条 `system/message` 是整份渲染（段顺序生效）；运行中段内容变化时，DSH 会**追加一条只含该段的 `system/message`**，位置在"当下"，不参与段序。想让条目按 order 落位，请让它在**新会话**里出现。

## 数据

```
<DSH_HOME>/worldbook/entries.json    条目
<DSH_HOME>/worldbook/groups.json     分组
<DSH_HOME>/worldbook/settings.json   全局设置
<DSH_HOME>/worldbook/_status.json    启动诊断（排查第一现场）
```

三个数据文件都是**原子写**（临时文件 → 回读校验 → rename）。

## 配置

| 设置 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `presetId` | `''` | 限定会话预设；空 = 全部会话 |
| `scanDepth` | 12 | 新建条目的默认扫描深度（0 = 只看当前输入） |
| `userInjectionInMessage` | false | user 目标是否并进用户消息（打开后对话记录可见 `<worldbook>` 块） |
| `injectIntoSubagents` | false | 是否向子代理注入 |

## 导入 / 迁移

```powershell
# 指向世界书导出目录（含 entries.json / groups.json）
$env:WB_SOURCE_DIR = "D:\worldbook-export"

# 预演（只打印统计，不写盘）
node scripts/migrate-operit.mjs

# 真写（先备份现有数据）
node scripts/migrate-operit.mjs --apply
```

分组上原有的「角色卡 id」在 DSH 里没有对应物，迁移后会显示为失效绑定且不生效，需要在面板里重新绑定预设。

## 开发

```
index.js      Host 半：匹配、选择、渲染、三个 section、pre-step、HTTP 路由、AI 工具
client.js     Client 半：面板（列表 / 详情 / 注入示意 / 设置）
test/         四套测试：match / host / client-logic / client-flow
scripts/      dump-system-messages.mjs（从会话日志看系统提示词段序）、迁移脚本
```

修改后跑：

```powershell
node test/match.test.mjs
node test/host.test.mjs
node test/client-logic.test.mjs
node test/client-flow.test.mjs
# 或 npm test
```

> 这台机器上 `node --test` 会 spawn 子进程报 EPERM，所以逐个文件跑。

## 已知限制

- `assistant` / `at_depth` 在 DSH 里没有合法的消息落点，降级为系统段并带 `depth` / `target` 属性，注入示意里会标注
- 子代理默认不注入：子代理会话沿用主会话的 `agentPreset`，不能靠"绑定预设"区分，只能看会话头（`origin` / `parentSession` / `delegationDepth`）
- 没有 token 预算；条目过长会挤占上下文
- 中文否定窗口只对 CJK 关键词生效，英文不适用

## License

MIT
