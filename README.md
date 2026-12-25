---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 655b826b87d8ec0b2df2a9b292b6bc45_cb8f6ada008a11f29b6352540072b1e8
    ReservedCode1: 4zLtp0mbire40EyoTrLG9KuyBMhGAZ9fDOLC1GXim8BaIPsuw0q9hOexuUf2QgGnqb7hQ7VoBXT0LheAT3lpd3ydyISFRx+davxFGl33gWHs5zeOKNvyiJVNnr/PMjFInBmUNb2QdlL7h3BT1B7Fl9RUAUn4mefCx0THVKbigG/Ed+zj77VuSNzfZms=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 655b826b87d8ec0b2df2a9b292b6bc45_cb8f6ada008a11f29b6352540072b1e8
    ReservedCode2: 4zLtp0mbire40EyoTrLG9KuyBMhGAZ9fDOLC1GXim8BaIPsuw0q9hOexuUf2QgGnqb7hQ7VoBXT0LheAT3lpd3ydyISFRx+davxFGl33gWHs5zeOKNvyiJVNnr/PMjFInBmUNb2QdlL7h3BT1B7Fl9RUAUn4mefCx0THVKbigG/Ed+zj77VuSNzfZms=
---

# concurrent-orchestrator

> 单个 AI Agent 并行跑多个子代理时，防止互相覆盖、重复劳动和脏状态。
> 一句话：**子代理永不直接写主工作区，只回 patch，父会话串行落盘。**

零依赖。只需要 `Node.js ≥ 18` 和 `git ≥ 2.30`。任何能执行 shell 的 agent 都能用。

## 解决什么问题

让 3 个子代理同时改一个仓库，通常会遇到：

| 症状 | 本技能的解法 |
|---|---|
| 两个子代理改同一文件，后写的覆盖先写的 | 开工前登记路径，重叠直接拒绝派发 |
| 两个 `npm install` 同时跑，lockfile 损坏 | 独占资源租约（lockfile / 端口 / 测试库） |
| 合并时"以最新为准"静默丢改动 | baseRevision 锚定 + 强制三向合并 |
| 合并失败后工作区满是 `<<<<<<<` 冲突标记 | 失败自动回滚，工作区保持干净 |
| 两个子代理互相争论，成本爆炸 | 冲突升级到干净的第三方裁决会话，不让子代理互喷 |

## 安装

### Marvis / 技能目录型 agent

```bash
# 用户级（推荐）
cp -r concurrent-orchestrator ~/.marvis/skills/custom/
# 或在 Marvis 客户端中导入该目录
```

### Claude Code / Anthropic Agent Skills 规范

```bash
mkdir -p .claude/skills
cp -r concurrent-orchestrator .claude/skills/
```

### 其他 agent（Codex / Cursor / 自研框架）

把整个目录放到任意位置，然后：
- 让 agent 读 `SKILL.md` 作为规则说明；
- 它通过 shell 调用 `node <path>/scripts/orch.mjs <command>` 执行。

不需要 MCP、不需要 API Key、不需要联网。

## 30 秒上手

在**项目根目录**（必须是 git 仓库）：

```bash
# 1. 初始化，创建 .orch/ 状态目录（自动加入 .git/info/exclude）
node scripts/orch.mjs init

# 2. 派发子代理前，声明它要改哪些路径
node scripts/orch.mjs claim --task T1 --agent sub-a --paths "src/api"
node scripts/orch.mjs claim --task T2 --agent sub-b --paths "src/db"
# 若两者路径重叠，第二条会被拒绝并以退出码 1 结束 —— 此时不要派发

# 3. 子代理在返回的 worktree 里干活（可以随便写、随便跑测试）
#    claim 返回：{"worktree":".orch/worktrees/T1","branch":"task/T1"}

# 4. 子代理干完，回收产出（不碰主工作区）
node scripts/orch.mjs submit --task T1 --message "add user api"
node scripts/orch.mjs submit --task T2 --message "add db layer"

# 5. 父会话串行合并
node scripts/orch.mjs merge --all
```

合并前的任何时刻，`git status` 在主工作区都是干净的 —— 这是可以验证的硬约束。

## 命令参考

| 命令 | 说明 | 关键参数 |
|---|---|---|
| `init` | 初始化，创建 `.orch/` | — |
| `claim` | 登记意图，冲突则拒绝 | `--task` `--agent` `--paths` `--resources` `--lease` `--readonly` |
| `submit` | 提交子代理产出为 patch | `--task` `--message` |
| `merge` | 串行应用队列 | `--all` / `--id p001` |
| `status` | 查看意图、租约、队列 | — |
| `release` | 释放任务与租约 | `--task` `--keep` |
| `gc` | 清理残留 worktree/分支/过期租约 | — |

所有命令输出 JSON，退出码：`0` 成功、`1` 被拒绝/参数错误、`2` 合并出现冲突。

## 隔离级别怎么选

| 子代理在做什么 | 怎么 claim |
|---|---|
| 只读、只调研 | `claim --readonly`，只登记资源和路径，不建 worktree |
| 要写代码、跑单测 | `claim`（默认建私有 worktree） |
| 要改 lockfile / 公共接口 / 配置 | 作为独占资源 `--resources lockfile`，天然串行 |

## 目录结构

```
concurrent-orchestrator/
├── SKILL.md              # 给 agent 读的规则与调用约定（渐进式披露入口）
├── README.md             # 人读的安装与使用说明
├── references/
│   └── protocol.md       # 完整协议：冲突分类、裁决模板、状态机、已知限制
└── scripts/
    └── orch.mjs          # 全部确定性逻辑，单文件，零依赖
```

## 运行期产生的文件

全部在项目内 `.orch/`，纯文件，任何 agent 都能读：

```
.orch/
├── state.json            # 意图、队列、租约
├── patches/              # 子代理产出的 patch
└── worktrees/            # 各任务的私有 worktree
```

`.orch/` 会自动写入 `.git/info/exclude`，不会污染仓库，也不会改动你的 `.gitignore`。

## 已知限制

- 需要 git。无版本控制的项目无法使用（没有 baseRevision 锚点）。
- 不做二进制文件的三向合并，会直接判冲突交给人工。
- 不内置集成测试执行，只负责应用与冲突检测；验证逻辑由调用方接入。
- 假设主工作区停留在目标分支；切分支前需 `release` 全部任务。

## 许可

MIT
*（内容由AI生成，仅供参考）*
