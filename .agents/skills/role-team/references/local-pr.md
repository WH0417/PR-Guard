# 个人电脑的本地 Git 审阅

在 Git 工程里使用 `$role-team review` 或为大型开发结果做 PR 验收时，主代理执行本页流程。只需 Git、带内置 `node:sqlite` 的 Node.js 和项目原有检查工具。本机验证环境为 Windows、Node 24、Git 2.52。脚本不调用模型、不访问远端。审阅代理由 Codex 宿主调度。

## 开始前

代码缺陷按[缺陷验证](defect-verification.md)处理。在 Git 管理目录的本机配置中设置 `defect_verifier`。遇到阻断项、待复查修复或预选的 regressions 时调用。需要跨版本保护时从上次 result.json 的 defects.candidates 中选择条目加入本机配置，重新 prepare。自动检查失败时先处理 `resolve_automation`，失败退出码不能直接确定缺陷严重度。

1. 核对用户要求和可信基线，选用已有的本地分支或提交，不自动 fetch。用 `git rev-parse --absolute-git-dir` 找管理目录，使用该目录的 `role-team-pr.json`。无配置时由主代理根据[示例](pr.example.json)和可信项目说明创建本次配置，已有配置先核对，保留用户自定义值。配置存本机，不随业务代码提交。
2. 填写真实 `base`、`intent`、`authors`、`inputs`、`checks` 和 `code_review`。按[审阅指引](project-review.md)分级。跨模块整合填 `large:true`。显式深审填 `deep:true` 并为专项提供检查项。输入为工程根相对路径，包含可信契约及数据。新增、删除和修改由 Git 自动列入。
3. `automation` 每项是一个程序及参数数组，不用 shell 拼接。必须提供 test，lint、build 仅在该工程无对应步骤时允许填 `{"skip":"具体原因"}`。默认每项 120 秒，单个输出流上限 4 MiB。Windows 推荐使用可执行文件或 `node` 加脚本路径。确认命令和待运行代码可信、适合本地无上传执行，检查是否会写入受审业务文件。脚本不是代码沙箱，不要直接运行陌生分支提供的安装、发布或联网脚本。
4. 默认不启用钩子。不要将日志或密钥写入仓库受审范围。工作区变化会进入本地差异文件，保存与分享报告前检查敏感内容。

## 主代理操作

以下命令中的 `<入口>` 是本项目版 `scripts/local-pr.cjs` 的路径。路径含空格时加引号。

```text
node <入口> prepare <工程根> [上一轮目录]
node <入口> verify <工程根> <本轮目录> [本人决定文件]
```

**准备。** `prepare` 收集共同祖先至 HEAD、暂存区、工作区、非忽略的未跟踪文件。重命名覆盖原路径和新路径。未跟踪文件按实际内容哈希并列出，不出现在 Git 的补丁文本中。保留 `role-team-output/` 作非跟踪运行区。合并冲突、同文件部分暂存、涉及链接或子模块和不明确的基线均停止自动放行。检查期间交件变化时重新准备。

输出目录位于 `role-team-output/<时间戳>_PR-<随机串>/v001/`。读取 `scope.json`、`diff.patch`、`tests.json` 和三份检查日志。把实际阶段与审核安排记入流程记录。只在状态为 `ready_for_review` 时派发。测试失败先按用户授权处理，未授权修改时只交问题清单。测试未过不消耗独立审阅轮次。开始新准备会撤销本机钩子的旧放行标记。

**派审。** 读取 `dispatch.json`。按方向挑选任务，给每个新角色分配唯一名称。严格使用其中的 `action`、`fork_turns` 和原样 `message`。新建角色显式选择 `none`，不得附加父对话、判断或答案。子代理用一次独立的 `Get-Content -Raw -Encoding utf8 -LiteralPath` 读取所派简报，确认输出完整。只读简报和指定工程材料，返回纯 JSON。在 `dispatch_echo` 逐字复述本轮实际收到的派发指令。检查项状态用 `pass/fail/unverified`，发现未结问题用 `open` 或 `disputed`，复查结案沿用原 ID 并给出 `fixed` 或 `dismissed` 和证据。初审先全部独立交卷，再讨论。角色路径按本机实际响应登记在本轮 `bindings.json`，例如

```json
{"correctness":"/root/review_01","security":"/root/security_01"}
```

**核实。** `verify` 从本地 Codex 索引查父子关系，再核对派发参数、原始简报、会话继承标志及公开交卷。只将结构化结果和必要标识写入签收。默认用准备时的 `CODEX_THREAD_ID`；若准备是在独立终端执行，须在绑定文件提供真实的 `parent_thread`。宿主不能给出完整派发与交卷日志、记录缺失或版本变化时标记 `unverified`。禁止填写替代回执。当前适配本机 Codex 的 `state_5.sqlite` 和 `sessions` 格式，未来格式变动需重新验证。本地文件可由本机管理员修改，无法提供抗篡改身份认证。

**本机记录的两种形式。** 明文派发逐字核对原指令。Windows 的 Codex 宿主若保存加密派发，核对父调用和子会话收件是否为同一密文、收发双方、启动类型、顺序、当前轮成功读取的简报正文摘要、公开答卷回显与本轮版本。原密文和会话正文不复制到工程。记录中的 `dispatch_evidence` 区分两种核验方式。加密模式不能从密文直接证明明文逐字一致，回显必须与派发模板完全相同，还必须通过实际交付与读取记录核对。缺少任一项、出现额外消息或身份不符时阻塞。仅凭回显不能签收。

- `run_fresh_final` 表示首审已通过。新派 `final`，在同一绑定文件加 `"final":"/root/final_01"`，再运行 verify。先派终审再补初审会因时间不符被拒。
- 返工后 prepare 附上一轮目录。只有 `dispatch.json` 给出 incremental 的方向才能用原实例 `followup_task` 并在绑定中加入 `"resume":["correctness"]`。沿用未结问题 ID，附修复依据。规则或输入变更须用新会话。最多初审加两轮复核。
- 上轮争议或待撤销的 open 项在新一轮由对应审查者提交处理状态，再用 verification 指定的全新实例独立核实。在绑定中加入 `"verification":{"问题ID":"/root/verify_01"}`。状态不一致时继续阻塞。
- 高风险等待用户本人决定。按[签收说明](review-checks.md)把真实决定存入单独文件，再调用 verify。只有退出 0 且 `release_allowed:true` 才能宣称本地放行。状态记录在运行目录和 Git 管理目录的 `role-team-pr/` 下。不要用通用校验器覆盖本流程。

## 可选钩子

`hooks:[]` 为默认值。用户明确启用后填 `["pre-commit"]`、`["pre-push"]` 或两者，执行以下命令中的相应一条。

```text
node <入口> hooks <工程根> install
node <入口> hooks <工程根> remove
```

只管理本仓库、当前入口生成的钩子。发现自定义路径、共享目录或已有同名钩子时不覆盖。调整开关先移除旧钩子再按新配置安装。安装后移走脚本前先移除。钩子只复核本地签收和文件版本。提交时需暂存完整且无其他未暂存或未跟踪业务改动。推送前仅接受已审的干净 HEAD，提交后须对新提交重新准备和审阅。标签、删除或其他未审提交不自动通过。钩子不会执行提交或推送，个人可手动绕过，不能替代服务端保护。
