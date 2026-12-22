# 关键验收与审查签收 · v3

正式 Git PR 走[本地 Git 审阅](local-pr.md)。带 `local_pr` 的规则只允许通过 `local-pr.cjs verify` 放行，本页手工组装只用于普通非 PR 交件。

适用于需要独立签收的团队交件。普通单代理任务只做自检，不生成虚构的独立签收。用 Node.js 运行下列脚本。示例中从本轮版本目录执行，`<scripts>` 换为本技能的 scripts 绝对路径，`<root>` 换为受审工程根目录，含空格的路径加引号。所有 JSON 为 UTF-8，逐轮另存文件。

## 固定原始要求

先写 `rules.json`。示例采用一个正确性审查方向，真实任务按 [本地工程审阅](project-review.md) 补全。依照[上下文派审](review-context.md)保留启动证据。将每项检查需要的输入文件列入顶层 `inputs`，文件以外的时间边界等写在 `input_boundary`。检查 `inputs` 必须引用顶层输入或其中的具体文件，无外部文件时填空数组。

```json
{
  "schema_version": 3,
  "kind": "code",
  "intent": "查询接口兼容原有空结果格式",
  "authors": ["worker-1"],
  "artifacts": ["src", "tests"],
  "inputs": ["contract.json"],
  "code_review": {"large": false, "scope": "shared", "impacts": [], "rollback": "easy"},
  "checks": [{
    "id": "empty",
    "lane": "correctness",
    "inputs": ["contract.json"],
    "method": "从空库调用接口，核对返回类型及状态码",
    "pass_condition": "返回 200 和空数组"
  }]
}
```

- `authors` 填真实作者实例或原交件来源。代码任务必须给出 `code_review`。专项另加唯一 ID 的检查，`lane` 取策略要求的 `security` 或 `impact`。非代码团队任务用 `kind:"general"`，去掉 `code_review`，只保留正确性审查，自动测试可选。
- `artifacts` 和 `inputs` 使用根目录相对文件名或非空目录。目录递归扫描，跳过 .git。避免重复包含，不接受绝对路径、点段、通配符和符号链接。将删除的路径记入 `deleted` 数组并与基线核对，工具只确认当前确实不存在。重命名同时纳入新路径。不要把不断写入的运行目录包含在交件中。
- 将可信基线标识及必要约束也写入规则或绑定输入。先核对范围再派审。签收绑定整个规则 JSON、实际交件和输入文件内容。规则中对象字段顺序及 JSON 排版不影响规则摘要。

## 冻结、核验、汇总

```text
node <scripts>/check-review.cjs --plan rules.json <root> > snapshot1.json
```

`--plan` 会先检查验收项是否覆盖全部方向、用到的输入是否已冻结，给出 `review_plan`、按方向划分的 `assignments`、本轮 `snapshot` 和相对上轮的 `comparison`。按分工派发真实角色，主代理把 `snapshot.review_sha256` 交给测试和各审查者。仅需原始快照时可用 `review-snapshot.cjs rules.json <root> [上一轮快照]`，首轮输出直接包含 `review_sha256`。每个角色先核对实际版本，再带回自己的 `review_sha256`。按真实结果组合为 `round1.json`，如下仅演示格式。脚本不会运行项目测试或编造证据。`run_fresh_final` 表示需在同轮补齐独立终审，不消耗返工次数。

```json
{
  "tests": {"review_sha256": "<本轮摘要>", "status": "pass", "evidence": "在工程根执行 npm test，退出码 0，12 项通过"},
  "reviews": [{
    "lane": "correctness", "actor": "reviewer-1", "review_sha256": "<本轮摘要>",
    "context": {"mode":"fresh", "action":"spawn_agent", "fork_turns":"none", "session_id":"<实际实例>", "brief_sha256":"<本方向简报摘要>"},
    "checks": [{"id": "empty", "status": "pass", "evidence": "使用空库调用 GET /items，得到 HTTP 200 和 []"}]
  }],
  "findings": []
}
```

`status` 取 `pass/fail/unverified`。只把 `briefs` 下对应方向的单份简报发给审查者。每个方向恰好一个独立审查者，各自完成本方向全部检查。每个审查者均须与作者及其他方向的实例不同。证据写明命令或核验办法、观察值和判据。仅写「通过」不构成证据。聚合时保留各方原始版本号，不把旧签收重盖为新版本。

```text
node <scripts>/check-review.cjs --append snapshot1.json round1.json > receipt1.json
node <scripts>/check-review.cjs rules.json receipt1.json <root> > result1.json
```

`--append` 只组装历史，每轮的 `snapshot` 由快照文件提供。最终校验还会现场重读工程文件。检查每步退出码，组装失败不可继续。只有最终校验退出 0 且 `release_allowed:true` 可本地交付。

## 问题、复查与人工决定

- 每轮 `findings` 必填。代码阻断项按[缺陷验证](defect-verification.md)提交 `id,status,evidence,severity,probe`。同一根因沿用 ID。阻塞项 `open` 或 `disputed` 不能在后续轮次消失或降成建议 `note`。修复后记 `fixed`，误判记 `dismissed`，两者都要有证据。
- 从争议转为其他状态时还要在该项中给出 `verification: {actor,review_sha256,evidence,context}`，由作者和该争议历轮审查者之外的实例独立复核当前版本。保留原审查者的原始反馈。仍无法核实就保持未结。
- 交件变化时复核差异、相关调用链和未结问题。规则、基线或输入变化时全审。版本未变可补证。新签收仍要覆盖全部检查，引用旧证据要标明来源和适用理由。不可覆盖旧文件、删历史或通过重新编号规避上限。

```text
node <scripts>/check-review.cjs --plan rules.json <root> snapshot1.json > snapshot2.json
node <scripts>/check-review.cjs --append snapshot2.json round2.json receipt1.json > receipt2.json
node <scripts>/check-review.cjs rules.json receipt2.json <root> > result2.json
```

第二轮起读取 `snapshot.review_sha256` 及 `comparison`。第三轮沿用第二轮文件作前序。最多初审加两次复查，仍阻塞就交用户决定。不得把阻塞写成通过。

| 最终校验 | 处理 |
| --- | --- |
| 0，`passed` 且允许交付 | 仅当前本地版本通过 |
| 1，`rejected` | 修复失败项、核实问题，或按 `next_action:escalate` 停止自动返工 |
| 1，`unverified` | 缺项、未执行或证据不足，补证后复核 |
| 1，`awaiting_human` | 高风险技术检查完成，向用户展示摘要、风险与回退方法，等待明确决定 |
| 2，标准错误 | 输入、证据版本或角色关系无效，修正记录或重新审阅 |

高风险确认文件独立于签收，包含 `approval_sha256`（取自待确认结果，绑定完整签收）、`actor`（本人标识）、`decision`（`approve` 或 `reject`）、`evidence`（用户明确决定的原文与来源）。收到真实决定后在最后一条校验命令追加 `--approval decision.json`，无需新增审查轮次。签收变动须重新确认。严禁代理代批，系统拒绝以审查者或争议核实者的标识代替用户。

v2 只用 `node <scripts>/check-review.cjs --replay-v2 rules.json receipt.json <root>` 重放，历史结果不产生放行权限。旧版无版本号的历史样例只能用 `node <scripts>/check-review.cjs --legacy 旧验收.json 旧审查.json [原交件]` 回放。即使历史检查为通过也会返回 `historical_only:true` 和 `release_allowed:false`。这些本地脚本校验记录一致性，无法鉴别冒名身份、虚假证据、被删除的完整历史或漏报的文件，必须由宿主和独立审查者核实。
