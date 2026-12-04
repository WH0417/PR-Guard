# 工作量估算与设计交接

流程入口先把已知任务和约束写入运行目录的 `估算输入.json`。运行下列命令生成报告，将两个文件的绝对路径、原始需求和用户指定模式一起交给设计者。

```text
node <skill目录>/scripts/estimate-workload.cjs <运行目录>/估算输入.json <运行目录>/估算报告.json
```

第二个路径省略时报告写到标准输出。使用 UTF-8 JSON。无效参数、重复任务、缺失依赖或依赖环会返回非零状态。没有测量依据的时间可用 `null`，助手仍会生成报告并标记未知项。设计者读取报告，在设计交接记录采用的模式、工作者人数、估算依据及必要的调整。时间、依赖或可用席位发生变化时，用剩余任务重新生成报告。用户约束和实际宿主容量优先。

## 输入

所有时间用秒。`{lo,base,hi}` 表示有依据的低、中、高估值，满足 `0 <= lo <= base <= hi`。若观察次数充足，可以用相同模型、同类任务与同一验收口径下的历史记录。保留取值依据。区间表示输入假设，统计置信水平需另行验证。

| 字段 | 格式与含义 |
| --- | --- |
| `tasks` | 任务数组。每项填写唯一 `id`、依赖 `deps`（任务 ID 数组）、`effort_s`（范围或 `null`）。未知 `effort_s` 可省略。 |
| `tasks[].parallel_safe` | 可省略，默认为 `false`，与其他任务互斥。接口、写入范围和验收边界已清楚，且独立工作无需抢占同一资源时填 `true`。互相有前置关系的任务仍需在 `deps` 中声明。 |
| `tasks[].evidence` | 可选字符串。简记阶段时长来源、对应的历史运行或试做方式。 |
| `worker_slots` | 可供工作者同时占用的已确认代理名额。计划中所需的设计者、分配者、审查者等占用应先考虑。普通单代理可以在此字段为 0 时工作。 |
| `worker_cap` | 可选的工作者上限，默认使用 `worker_slots`。两者均为非负整数。 |
| `requested_mode` | `auto`（默认）、`solo`、`team-one` 或 `team-many`。显式模式满足约束时优先；必须独审的多人模式须通过相同增派条件。 |
| `requires_independent_review` | 可选布尔值，默认 `false`。为 `true` 时要求作者之外的独立审查。 |
| `minimum_saving_s` | 可选的非负数字，默认 0。自动增加并行度时，必须超过这一最小保守节省时间。 |
| `overheads` | 按 `solo`、`team-one`、`team-many` 分别给阶段时间。每种结构为 `{stages:{阶段名:范围或null},per_extra_worker_s?:范围或null}`。可省略未知模式。 |
| `calibration` | 可选 `{profile,model,effort}`，画像、模型和强度都匹配时可载入本地校准。仅为同类工程的先验；本工程的显式 `evidence` 优先。 |

`tasks[].effort_s` 只计实现工作。设计、启动、调度、交接、集成、审查和收尾中实际延长交付的部分写到相应模式的 `stages`。重叠阶段只记一次，和实现重叠的部分无需再加。若只知道全部净开销，可只填一个合计阶段。已知为零时用全零范围或空的 `stages`。对于多人候选，`per_extra_worker_s` 乘以比一名工作者多出的人数，给额外协调中尚未计入各阶段的部分使用。未提供该字段时不额外加时。

```json
{
  "worker_slots": 2,
  "requested_mode": "auto",
  "minimum_saving_s": 20,
  "tasks": [
    {"id": "calendar", "deps": [], "effort_s": {"lo": 300, "base": 320, "hi": 350}, "parallel_safe": true, "evidence": "同接口试做"},
    {"id": "schedule", "deps": [], "effort_s": {"lo": 280, "base": 300, "hi": 330}, "parallel_safe": true, "evidence": "同接口试做"},
    {"id": "integrate", "deps": ["calendar", "schedule"], "effort_s": {"lo": 30, "base": 35, "hi": 45}}
  ],
  "overheads": {
    "solo": {"stages": {"self_review": {"lo": 30, "base": 40, "hi": 60}}},
    "team-one": {"stages": {"combined": {"lo": 90, "base": 120, "hi": 160}}},
    "team-many": {"stages": {"combined": {"lo": 100, "base": 130, "hi": 170}}, "per_extra_worker_s": {"lo": 10, "base": 15, "hi": 20}}
  }
}
```

## 读报告

- `critical_path_s` 是只考虑任务依赖时的实现下界。每种 `candidate` 的 `implementation_s` 会额外计入工作者数量、独占任务和工作者上的先后顺序。助手按基准下游路径排序，将任务分到可较早开始的工作者，并用固定分派计算三个场景。分派是一个可行计划，最终的真实作业就绪、等待与审查以宿主记录为准。
- `total_s` 是实现窗口和净开销之和。每个候选的 `unknown_inputs` 指出尚无估值的项。候选明确显示是否满足席位及独审约束。
- 无需独审且无质量证据时，自动模式以单代理起步，只有保守耗时节省超过 `minimum_saving_s` 才改变模式。必须独审时采用下文的团队单工作者基线与增派条件。约束无法满足时，`recommendation.mode` 为 `hold`。

## 质量、交付速度与 token

传入 `preferences`、`evidence` 或已匹配的本地校准即可使用质量与成本比较。独审模式总是执行增派判定。优先录入同任务范围、同验收口径、同模型预算的成对实测。下列数值属于用户给出的本次约束。

| `preferences` 字段 | 含义 |
| --- | --- |
| `priority` | `speed`（默认）或 `maintainability`。选速度基线，或在该可行基线上寻找有证据的可维护性增益。 |
| `max_total_s` | 可选硬交付时限。取计划高值及至少两次同模式历史实测最高值中较大的已知值。两者都未知时标记不可确认。 |
| `max_output_tokens` | 可选硬输出 token 上限。当前以至少两次同模式实测的最高值核对。无足够记录时标记不可确认。 |
| `max_extra_s`、`max_extra_output_tokens` | 为可维护性允许相对可行速度基线额外支付的秒数与输出 token。分别默认为 0。按同组观测最大增量核对，硬上限仍优先。 |
| `minimum_maintainability_gain` | 可选。可维护性满分 15，自动换模式要求每个配对的增益均为正并达到这个值。 |

`evidence` 为 `{source, samples}`。`source` 指向可复核的实测记录和评分口径。每条样本为 `{block, mode, workers, total_s, output_tokens, total_tokens, quality}`。`block` 为跨模式可匹配的区组 ID 字符串；相同模式、人数与区组只能有一条样本。 `mode` 用 `solo`、`team-one` 或 `team-many`，后者以实际人数匹配。 `quality` 包含 `boundary`（50）、`performance`（20）、`readability`（15）、`maintainability`（15）、`overall`（100）。这些是同一冻结评分口径下的原始分数。成本保留输出 token 和含缓存输入的总 token，预算字段明确使用输出量。

报告保留计划 `total_s`，另列 `candidates[].observed` 的次数和实测范围，以及 `comparisons` 的成对增减范围（候选减基线）。历史速度比较用至少两对中的最小节省。历史证据不足时依计划高低值比较速度。自动选多 worker 还需要任务计划显示所有拟用工作者能承担并行工作，且实现阶段有缩短。选择可维护性时，须有至少两对可比样本，各对边界评分均无回退、可维护性增益达标，且最大额外耗时和输出量分别在允许内。多个候选达标时优先采用成对最低可维护性增益较高的候选。 `tradeoffs` 记录各方案是否达标和原因。

### 必须独审时的增派门槛

固定以团队单 worker 为基线。候选须满足席位、硬预算、可并行实现，并有至少两组同口径配对。耗时上界取「本项目多人计划高值减单 worker 计划低值」与「历史配对最大耗时差」中较大者。额外输出 token 取配对最大增量，可维护性取配对最小增益，边界分取配对最小变化。耗时和输出不得超用户允许的额外开销，维护增益须为正且达到要求，边界不得下降。速度优先时，保守节省还须超过 `minimum_saving_s`。任一数据不足或门槛未过即留在可行的单 worker；显式多人要求与门槛冲突则返回 `hold`，实验组单列。报告的 `review_baseline`、`tradeoffs[].checks` 及相应上下界逐项说明原因。

本地 [校准数据](workload-calibration.json) 仅适用于同模型、同强度、具备两个可独立实现的 Python 大模块且要求独审的工程。使用时显式填写 `calibration.profile: "large-two-independent-python-modules"`，确认任务确实相近。不同范围的证据保持未知。实测先验可用来筛风险，迁移时仍由设计者核对本工程工作量、预算和未知项。校准的原始来源、哈希和最坏配对差见数据文件。

设计者在交接保留报告路径、模式、人数、比较基线、最小质量增益、最大额外耗时和 token，并说明样本局限和交付验收。历史普通单代理对照直接读题，其墙钟应按原计时口径引用；本轮已发生的估算和设计单列。综合分或性能分有反向样本时，写入取舍依据。独审要求依旧排除单代理，独审和关键边界的正式验收按设计执行。
