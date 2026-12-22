# 本机事故记录与固定样本复测

在 [本地 PR 审阅](local-pr.md) 中，维护者可随时读取本机汇总。下文的 `<脚本>` 指 `scripts/review-history.cjs`，`<运行目录>` 指 `prepare` 返回的 `v001` 目录。

```text
node <脚本> report <工程根>
node <脚本> report <工程根> holdout
```

报告按实际作用范围、风险、是否深审分组。`series` 依准备时间列出当前轮的问题 ID、核实结果和开销，按运行目录名回查证据。每轮只统计一次，重复审阅同一交件只增加运行次数。`samples` 按交件内容去重。`confirmed` 为本轮新核实的报告，`fixed` 要求原反例复验恢复，争议和技术驳回分别列作 `disputed`、`dismissed`。只有历史反例再次复现才记作 `regressed`。维护者按[缺陷验证](defect-verification.md)选入历史反例。超时及待定项不能当作已确认事故。

报告核对 Git 管理目录下的签收、快照、范围、规则及结果摘要。缺件、未封存或有改动的记录计入 `skipped`。旧版缺结果摘要时只展示回执信息，标记 `legacy_receipt_only`。成本含审阅人数次、准备就绪至最后交卷的时间窗口、自动检查和反例进程的累计毫秒。窗口含调度等待。并行耗时不能直接相加。`cost_delta` 为组内末次减首次，样本不足或缺值记作 `null`。

## 固定基准

1. 在 `prepare` 后、派审前，维护者用独立依据冻结真值。先用 `git rev-parse --absolute-git-dir` 定位 Git 管理目录。把以下示例改成真实条目，保存为该目录直属文件 `truth.json`。每项 ID 唯一。`expected` 可取 `S1`、`S2`、`S3`、`clean`。日常样本用 `train`，保留样本用 `holdout`。

```json
{"split":"holdout","cases":[
  {"id":"empty","expected":"S2","evidence":"对照契约第 3 项，空输入导出值不符"},
  {"id":"normal","expected":"clean","evidence":"正常输入逐项匹配契约"}
]}
```

```text
node <脚本> freeze <工程根> <运行目录> <Git管理目录>/truth.json
```

2. 正常派发全新独审。评测文件、基准答案、历史报告均不可放入工作区、审查提示或检查项。每次复测用相同交件、基线共同祖先、输入、目标和检查项重新 `prepare`，不传上一轮目录，无需再次冻结。固定模型、预算与其他环境，另行记录，脚本不代为验证这些外部条件。
3. `verify` 封存结果后，由维护者逐项核实对应关系，在 Git 管理目录直属文件 `matches.json` 中填入当轮真实问题 ID，无对应报告填 `null`。如能核实本轮总 token，可附 `tokens`，缺失时省略。

```json
{"matches":[
  {"id":"empty","finding":"D1","evidence":"D1 的输入与结果均吻合"},
  {"id":"normal","finding":null,"evidence":"核对本轮全部交卷，无相关报告"}
]}
```

```text
node <脚本> score <工程根> <运行目录> <Git管理目录>/matches.json
node <脚本> report <工程根> holdout
```

同一交件的分区与真值、同一运行的标注均只写一次，保存在 Git 管理目录的 `role-team-history/`。基准不匹配或复用同一问题 ID 时拒绝评分。普通报告和自动建议排除保留交件。保留报告仅供维护者在评测结束后查看。隔离依赖本机文件权限及派审纪律，无法防止本机管理员改写文件。

仅已标注的样本进入检出、漏检、误报和分级偏差统计。S1/S2 需同时有复现证据，S3 依据人工匹配。正常项误报需有人工确认的对应报告。整轮未核实且无对应报告的正常项单列 `uncertain`。未标注不代表正确，报告不推算总体准确率。

## 可选加审

只有用户在本机 `role-team-pr.json` 中显式启用 `"history_auto_deep": true`，且相同作用范围内至少两个不同的常规审阅交件有人工标注并发生漏检或已核实回归，才建议自动开启深审。只传递是否加审和样本数。保留样本不参与。不会自动降低既有策略、授权、预算或验收条件。
