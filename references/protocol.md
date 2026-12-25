---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 655b826b87d8ec0b2df2a9b292b6bc45_ce591943008a11f2b7a2525400f8a581
    ReservedCode1: qiFLNSL59xXDcfOHKB2PX06gsrO+XB4CB25es6a2EnTwUhUUYptljUzmNPqcZZz/n8XDm4R0BkhPqSjwWqUY+yY/b8J0eLpm4+5eeFEq6RZ9eCbvr+OG0uEJu9AyrPuCb8c7tV3SOVkK04NMLImGzmGvviR8wsHJBqP4OV+jFVQYmOyFz6kj/AJJrNQ=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 655b826b87d8ec0b2df2a9b292b6bc45_ce591943008a11f2b7a2525400f8a581
    ReservedCode2: qiFLNSL59xXDcfOHKB2PX06gsrO+XB4CB25es6a2EnTwUhUUYptljUzmNPqcZZz/n8XDm4R0BkhPqSjwWqUY+yY/b8J0eLpm4+5eeFEq6RZ9eCbvr+OG0uEJu9AyrPuCb8c7tV3SOVkK04NMLImGzmGvviR8wsHJBqP4OV+jFVQYmOyFz6kj/AJJrNQ=
---

# 并发会话编排协议（详细规则）

## 1. 冲突分类与裁决通道

| 类型 | 触发条件 | 处理 | 是否需要 LLM |
|---|---|---|---|
| 写冲突 | 两 intent 的 paths 存在前缀包含关系 | 拒绝派发（claim 阶段拦截） | 否 |
| 资源冲突 | 共享独占资源（lockfile / 端口 / 本地服务） | claim 拒绝，排队等待释放 | 否 |
| 重复劳动 | 同一目标路径被两个任务声明 | claim 拒绝并提示已有 owner | 否 |
| 认知漂移 | baseRevision 不一致 | 强制 `git apply --3way` | 否 |
| 语义冲突 | 三向合并后仍有冲突块 | 裁决会话 | 是 |

前四类全部在 claim / merge 阶段由脚本确定性拦下，不产生任何模型调用。

## 2. 路径冲突判定算法

两条路径冲突当且仅当：

```
a === b                        // 完全相同
|| a.startsWith(b + '/')       // a 在 b 的子目录下
|| b.startsWith(a + '/')       // b 在 a 的子目录下
```

比较前统一：转相对路径、正斜杠、去掉首尾 `/`、`path.normalize` 后去 `./`。
大小写：Windows 下统一转小写再比较（文件系统不区分大小写）。

**注意**：声明 `src` 等于独占整个 `src/` 目录，会与任何 `src/*` 冲突。声明要尽量细，例如 `src/api/user.ts` 而非 `src`。

## 3. 独占资源清单

| 资源键 | 含义 | 建议 |
|---|---|---|
| `lockfile` | package-lock.json / pnpm-lock.yaml / yarn.lock | 必独占，串行 |
| `node_modules` | 依赖安装 | 串行，一次装完 |
| `port:<n>` | dev server / 测试服务 | 带超时自动释放 |
| `db:test` | 测试数据库 | 建议每任务独立实例 |
| `public-api` | 对外接口定义、共享类型 | 串行 |

租约默认 30 分钟，`claim --lease 60m` 可调，`release` 立即释放，`gc` 清理过期。

## 4. 合并流程（严格串行）

```
取队首 pending patch
  ├─ git apply --check       失败 → 标记 conflict，读冲突文件列表
  ├─ git apply --3way --binary 成功 → 标记 merged，弹出队列
  └─ 生成集成验证任务，串行执行
集成验证失败 → 只回滚该 patch（git checkout -- <files>），其余保留
```

关键：`merge` 全程持有 `.orch/lock`，同一时刻只允许一个合并进程。

## 5. 裁决会话提示词模板（第 4 步使用）

当三向合并出现不可自动解决的冲突时，起一个**上下文干净的新会话**，输入如下：

```
你是合并裁决者。下面是两个并行会话对同一文件的改动，各自基于不同的 baseRevision。
请判断保留哪一方，或给出合并后的完整文件内容。

约束：
1. 只依据下方提供的 diff 与测试结果，不要引入外部假设。
2. 若一方改动能通过其自带测试而另一方不能，优先保留能让测试通过者。
3. 若两者都合理但设计不兼容，选择改动范围更小、更易回滚的一方，并说明理由。
4. 输出格式：
   { "decision": "take-A" | "take-B" | "synthesize",
     "citedEvidence": ["<证据行>"],
     "rationale": "<不超过 100 字>",
     "mergedContent": "<仅 synthesize 时提供>" }

--- Patch A (agent: ___, base: ___) ---
<patch A diff>

--- Patch B (agent: ___, base: ___) ---
<patch B diff>

--- 测试结果 ---
A: <pass/fail + 关键输出>
B: <pass/fail + 关键输出>
```

裁决结果必须能追溯到 `citedEvidence`，无法追溯则视为无效裁决，走第 5 步 reject 重做。

## 6. 验收时序约束

1. **apply 原子性**：一个 task 的全部 patch 要么全应用要么全回滚，不留半成品。
2. **集成验证串行**：不要在多个 worktree 里并行跑集成测试。
3. **回滚粒度 = 单个 patch**：用 bisect 思路定位，不要全推倒。
4. **已 merged 的 patch 不可静默修改**：改动必须走新的 claim。

## 7. 状态机

```
intent:  active → released / expired
patch:   pending → merged / conflict → rejected
```

只允许单向推进。`conflict` 状态必须显式 `release --task` 或产生新 patch 解决，不允许改回 `pending`。

## 8. 已知限制

- 不处理二进制文件的三向合并（`git apply` 会直接失败，需要人工）
- 不自动执行集成测试（只做应用与冲突检测），验证逻辑由调用方接入
- 假设主工作区停留在目标分支；切换分支需先 `release` 全部 intent
*（内容由AI生成，仅供参考）*
