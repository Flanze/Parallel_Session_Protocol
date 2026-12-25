---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 655b826b87d8ec0b2df2a9b292b6bc45_c89ee0a3008a11f29b6352540072b1e8
    ReservedCode1: cdvfDCyjilP+N4ymBt/IhJZBSehQTYuMQwab8mldDynOhKKD3q+1iW1QweWesme0VtXxCdbi6WsqraVV9ddlefSFStPLDArsGiKMQEvLN+oeyZCNVwURCYJ/m+sKvh69kWMxUQRsHQMdmgTii+x8jF4GkptOPXqGpT/ixEWWm7JhJMz85UnuZo6lWkI=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 655b826b87d8ec0b2df2a9b292b6bc45_c89ee0a3008a11f29b6352540072b1e8
    ReservedCode2: cdvfDCyjilP+N4ymBt/IhJZBSehQTYuMQwab8mldDynOhKKD3q+1iW1QweWesme0VtXxCdbi6WsqraVV9ddlefSFStPLDArsGiKMQEvLN+oeyZCNVwURCYJ/m+sKvh69kWMxUQRsHQMdmgTii+x8jF4GkptOPXqGpT/ixEWWm7JhJMz85UnuZo6lWkI=
---



# 并发会话编排器（单写者模式）

## 一句话原则

**子代理永不直接写主工作区；只回 patch，父会话串行落盘。**

这条规则消灭 80% 的并行冲突，且不需要任何 LLM 参与判断。

## 何时使用

- 要并行派发 2 个及以上子代理/子会话改同一个仓库
- 子代理产出之间可能互相覆盖、重复劳动
- 需要合并多个会话的改动并判断谁对
- 出现"两个会话改了同一个文件不同版本"的情况

## 三条铁律

1. **单写者**：只有编排器（父会话）能写主工作区；子代理产出 patch。
2. **baseRevision 锚定**：子代理开工必须记录当时的 `git rev-parse HEAD`，提交时必须带回来。合并时 base 已变 → 强制三向合并，禁止"以最新为准"覆盖。
3. **意图先行**：开工**前**登记要写的路径与独占资源。事后发现冲突等于已经踩了。

详细判定规则见 `references/protocol.md`。

## 命令速查

所有命令在**项目根目录**执行，输出统一为 JSON（便于任何 agent 解析）。

```bash
# 0. 初始化（每个项目一次）
node scripts/orch.mjs init

# 1. 派发子代理前：声明意图，冲突则拒绝派发
node scripts/orch.mjs claim --task T1 --agent sub-a --paths "src/api,src/db" --resources "lockfile,port:3000"
# → {"ok":true,"baseRevision":"abc123","worktree":"../wt-T1","branch":"task/T1"}
# → 冲突时 {"ok":false,"conflicts":[...]} 并以退出码 1 结束，此时不要派发

# 2. 子代理干完：提交产出（不落主工作区）
node scripts/orch.mjs submit --task T1 --message "add user api"

# 3. 父会话：串行合并队列
node scripts/orch.mjs merge --all
# → {"merged":[...],"conflicts":[{"id":"...","files":[...]}]}

# 4. 查看当前意图 / 队列 / 租约
node scripts/orch.mjs status

# 5. 释放租约（任务结束或放弃）
node scripts/orch.mjs release --task T1

# 6. 清理残留 worktree / 分支 / 过期租约
node scripts/orch.mjs gc
```

## 三种隔离级别怎么选

| 情况 | 做法 |
|---|---|
| 子代理只读、只调研 | 不 claim 代码路径，只 claim 资源；不建 worktree |
| 子代理要写代码、跑测试 | `claim --worktree`，在私有 worktree 里随便写 |
| 要改 lockfile / 公共接口 / 配置文件 | 不并行，串行执行（claim 时把这些路径作为独占资源） |

## 冲突处理顺序

按成本从低到高，前四步都不烧 token：

1. **路径不重叠** → 直接各自 worktree，无冲突
2. **baseRevision 相同** → 快路径，直接 apply
3. **baseRevision 不同** → `git apply --3way` 三向合并
4. **三向冲突** → 读出冲突片段，交给一个**干净的裁决会话**读两份 diff 裁决（不要让孩子代理互相对话）
5. **裁决不成** → reject 双方，把冲突原因作为约束注入，单方重做

第 4 步的提示词模板见 `references/protocol.md`。

## 反模式（务必避免）

- ❌ 子代理直接写主工作区 → 单写者原则失效，无法回滚
- ❌ 合并时"以最新版本为准"覆盖 → 静默丢改动
- ❌ 并行跑两个 `npm install` → lockfile 损坏
- ❌ 并行跑两个集成测试 → 端口/临时目录互踩，误报失败
- ❌ 让孩子代理互相争论 → 上下文污染、成本爆炸、结果不可复现

## 跨 agent 兼容性

- 依赖：Node.js ≥ 18、git ≥ 2.30。除此之外零依赖，无 npm 包。
- 状态全部存于项目内 `.orch/`，纯文件，任何 agent 都能读写。
- 不依赖任何厂商专有 hook / MCP / API。任何能跑 shell 的 agent 均可使用。
- 项目无 git 时会拒绝执行并提示初始化，不支持无版本控制场景（因为无 baseRevision 锚点）。
*（内容由AI生成，仅供参考）*
