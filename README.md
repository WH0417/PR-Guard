# role-team 角色协作工作流与 pr-review 本地审阅

## 只做 PR 审阅

独立技能 [pr-review 0.6.2](.agents/skills/pr-review/SKILL.md) 可单独放入目标项目的 `.agents/skills/pr-review/`，不依赖 role-team。需要 Node.js 24、Git 和支持独立会话的 Codex 宿主。

首次使用建议输入「$pr-review 只审当前改动，不提交」。先在可信本地项目配置检查命令与范围，见[配置和回滚说明](.agents/skills/pr-review/references/local.md)。常规调用允许通过验收后自动本地提交，涉及高风险时需要本人签收。不会自动推送。

每组审查者独立核查同一份变更，争议交给新会话核实。大补丁按不重叠的行段阅读，摘要不替代原始证据。可在仓库 Git 管理目录的 `pr-review.json` 中设置 `"reading": "classic"` 切回旧阅读方式。

## 需要分工协作

`role-team` 是一个 Codex skill。设计者先读取工作量估算，根据交付速度、可维护性、独立审查要求和预算选择普通单代理、团队单 worker 或多 worker。项目内版本为 **2.0.0-rc.2**。

将仓库中的 `.agents/skills/role-team/` 放到目标工程的同名目录，在 Codex 中输入 `$role-team` 和任务描述即可使用。例如「$role-team 实现一个排期工具，分开验收日历与依赖计算，交付前需要独立审查」。

## 本地 PR 审查

输入 `$role-team review` 审阅已有改动。默认只读业务文件。高风险或深度审查可分别核实功能契约与状态恢复，保留独立终审、仲裁和人工批准。建议与阻断分开记录，S1/S2 自动技术驳回需要可信反例复验。使用前请阅读[本地 Git 审阅](.agents/skills/role-team/references/local-pr.md)和[验证器配置](.agents/skills/role-team/references/defect-verification.md)。

在仓库根目录使用 `node --test tests/*.test.cjs` 运行回归。[最新首审对照](最新运行对比.md)基于四份历史 PR，样本有限。

## 如何分工

- 一个总分配者负责派发和汇总。工作者可在共享席位内继续拆分，接口与写入范围独立的模块可以并行。
- 审查者独立核对交件，有权驳回并要求修订。多个已交稿模块可分别送审。论文、报告等文字交付可在技术验收后触发调整者润色。
- 必须独审时以团队单 worker 为基线。只有工期、额外输出 token、维护收益、边界验收和可用席位都满足要求，估算模块才建议增派。
- 默认采用通用角色。可在任务中直接给出身份，或在工程根目录提供 `role-team.roles.json`。[角色配置与调用说明](.agents/skills/role-team/SKILL.md) · [估算规则](.agents/skills/role-team/references/workload-estimate.md) · [设计文档](角色协作Skill_设计文档.md)

![估算、设计、派发与独立审查流程](流程图/设计流程图.png)

## 对比结果

在仓储发运的两组换序实测中，双 worker 相对团队单 worker 的维护性盲评平均提高 2.50/15 分，四份交付均通过 41/41 项隐藏验收。双 worker 一组慢 41.5 秒，另一组快 20.9 秒，只有一组同时满足事先约定的增派条件。[13 项记录的综合报告](role-team_运行对比综合报告.md) · [匿名实测数据](公开实测数据.json)

## 运行产物

每次调用将设计、分工、讨论、审查和流程图写入当前工程的 `role-team-output/<起始时间与时区_任务名>/v001/`。`流程记录.md` 保存运行 ID、产物版本、skill 版本、时间戳及交付索引。已交付成果需要修订时创建 `v002` 等新版本。

使用 Node.js 可从图源生成 SVG。提供第三个输出路径时同时导出 PNG，需要 Playwright 及可用的 Chromium 或 Edge。可用 `PLAYWRIGHT_MODULE_PATH` 和 `EDGE_EXECUTABLE_PATH` 指定本机路径。

```sh
node .agents/skills/role-team/scripts/render-flowcharts.cjs 流程图/renderer-smoke.json preview.svg
```
