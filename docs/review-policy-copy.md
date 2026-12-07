# 审查策略重构文案对照

对照基线为 Piper 提交 `e377731`。下表用 `{名称}` 表示动态内容，原有 Markdown、标点与 Emoji 按源文核对。预约系统欢迎语另与 `dev` 的现行配置比较。

## Piper Progress 和合并阻塞说明

| 位置 | 修改前 | 修改后 | 必要性 |
| --- | --- | --- | --- |
| [`src/pulls.ts` 草稿](../src/pulls.ts#L112) | 常驻 `准备审查`。正式 PR 显示 `已标记为可审查`，草稿显示 `仍为草稿` | 只在草稿显示 `准备审查：仍为草稿`。沿用 `代码准备好后，点击 PR 页面上的 Ready for review，开始正式审查。` | 只在异常状态给操作提示 |
| [`src/pulls.ts` 标题](../src/pulls.ts#L123)、[`src/pr-title.ts`](../src/pr-title.ts#L11) | 无 | `标题规范`。通过为 `标题符合规范`，阻塞为 `标题格式应为 [type] 描述（type：{允许的类型，以「、」分隔}）`，同一阻塞原因也用于 `/integrate` | 给出可直接修复的格式，更新原 Progress，不新增标题评论或标签 |
| [`src/pulls.ts` GitHub 条件](../src/pulls.ts#L131) | `合并冲突` 和 `GitHub 分支规则` 两行。通过分别显示 `没有冲突`、`GitHub 允许继续核验 CI 和审查` | `GitHub 合并条件` 一行，通过显示 `GitHub 允许继续核验 CI 和审查` | 用一行表示两项均满足 |
| [`src/pulls.ts` GitHub 阻塞](../src/pulls.ts#L218) | 等待时有 `GitHub 正在检查`、`等待 GitHub 完成冲突检查。` 或 `等待 GitHub 完成冲突检查后重新核对分支规则`。冲突时显示 `存在冲突` 和 `存在合并冲突，解决后重新核对 GitHub 分支规则` | 等待只显示 `等待 GitHub 完成冲突检查后重新核对分支规则`。冲突只显示 `存在合并冲突` 和原解冲突操作提示。落后、已知检查或审查未完成、其他 GitHub 要求的原有说明沿用 | 等待和冲突原因各出现一次。`blocked` 继续阻塞 |
| [`src/pulls.ts` 目标分支](../src/pulls.ts#L172) | 常驻 `目标分支：{分支}`，异常另提示 `确认 PR 的目标分支；普通贡献使用 {分支或仓库配置允许的分支}。` | 仅有异常时显示 `目标分支`，复用 `目标分支 {分支} 不允许普通集成。普通贡献可使用：{分支或暂无可用分支}。` 和适用时的 `发布目标分支必须使用发布流程`。复用到列表时省略末尾句号 | 正常目标已在顶部的分支信息中显示。异常项直接说明原因 |
| [`src/pulls.ts` 检查顺序](../src/pulls.ts#L203) | `人工审查` 在 `CI · {检查名}` 之前 | 正常项依次为 `标题规范`、`GitHub 合并条件`、`CI · {检查名}`、`人工审查`。CI 的名称、结果和故障操作指引沿用 | 将检查与覆盖结果集中展示 |
| [`src/status.ts` Stack](../src/status.ts#L113)、[`src/pulls.ts` Stack](../src/pulls.ts#L140) | Stack 说明同时出现在顶部和 `Stack 依赖` 行。部分阻塞原因还作为操作提示重复 | 只在存在依赖或阻塞时保留 `Stack 依赖` 行，沿用依赖、阻塞和等待下层 PR 的原文 | 去掉相同的依赖说明 |
| [`src/status.ts` 任务区](../src/status.ts#L140) | `#### 需要处理`、`#### 等待处理`、`#### 等待系统检查` 与 `#### 检查进度` 分列 | 保留 `#### 检查进度`。必要操作在对应未通过项下以 `**{角色}**：{操作}` 展示，等待原因在对应行展示。两段顶部状态原文继续按是否需要行动选择 | 避免同一原因出现在多区。到达文件数或提交数上限时仍单独提示 |
| [`src/reviews.ts` 审查人数](../src/reviews.ts#L123) | `当前提交需要至少 {人数} 位有仓库写权限的人工审查者批准，目前已有 {人数} 位。PR 作者和 Bot 不计入批准人数。` | `当前提交需要至少 {人数} 位有仓库写权限且具备对应领域资格的人工审查者批准，目前已有 {人数} 位。PR 作者和 Bot 不计入批准人数。` | 说明新批准资格，沿用原告警句式 |
| [`src/reviews.ts` 独立性](../src/reviews.ts#L130)、[`src/status.ts` 领域子项](../src/status.ts#L195) | `人工审查：当前提交已获 {已获}/{门槛} 位审查者批准`，另有 `模块审查要求：{标签列表}；至少 {人数} 位批准者` | 保留 `当前提交已获 {已获}/{门槛} 位审查者批准`。需独立审查时追加 `独立领域批准 {已获}/{门槛}`，阻塞原因写作 `独立领域批准：{已获}/{门槛}`。新增 `{领域}：{有效批准者}`、`{领域}：尚无有效批准`、`{领域}：无合格审查者，需要人工处理`，其中 `unknown` 是未匹配领域 | 一处说明覆盖、有效人数与独立性，模块和标签不再决定审查 |
| [`src/reviews.ts` 缺员](../src/reviews.ts#L133) | 只有人数不足或无人等待的通用提示 | 覆盖领域但人数下限无法满足时显示 `合格审查者人数不足，需要人工处理`。无法覆盖或人数不足时指引 `核对 .piper.yml 的审查授权和仓库写权限。`，显示在 `维护者` 名下 | 区分缺员与等待批准，避免暗示需要自审或放行 |
| [`src/status.ts` 审查详情](../src/status.ts#L192)、[`src/reviews.ts` 审查状态](../src/reviews.ts#L147) | `<summary>审查详情</summary>` 下单列 `已批准当前提交：{人员}。`、`等待审查：{人员或暂无}。`，并列出 `已批准，未计入有效批准`、`要求修改`、`审查已撤销`，附 `对应 {SHA 链接}。`。旧批准另说明 `{人} 的批准对应旧提交 {链接}，未覆盖当前提交 {HEAD}，该历史批准不代表当前审查任务。` | 移除折叠。批准者并入对应领域。仅有未满足且仍待处理的正式请求时展示 `等待审查：{人员}。`。追加 `参考审查：{人员}（不计入必要批准）。`。在 `人工审查` 主行沿用 `{人员} 要求修改`、`{人员} 的批准对应旧提交`，增加 `{人员} 的审查已撤销`。旧 SHA 链接与无效批准历史列表退出 Progress | 状态聚焦当前 HEAD 与待办。保留有效反对意见、过期和撤销提示及 GitHub 的 `审查意见` 入口 |
| [`src/status.ts` 审查指引](../src/status.ts#L193) | 审查折叠另有 `请协助审查 [PR #{编号}]({链接})；批准请在 GitHub 的 Review changes 中选择 Approve。` | 删除重复邀请。正式等待时在检查项下沿用 `在 Files changed → Review changes 中提交批准或修改意见。`。修改请求和可用审查者未受邀时沿用原操作指引。审查满足后不再展示操作提示 | 一处显示怎么处理，避免对已满足的任务重复催审 |
| [`src/status.ts` 原标签折叠](../src/status.ts#L192)，旧 `src/status.ts:241` | `<summary>标签与审查规则</summary>`、`本次修改匹配以下标签与审查规则：`、`` `{标签}`：{匹配原因}；至少 {人数} 位批准者；审查池：{人员}。 ``。匹配原因包含 `标题前缀匹配`、`源分支 {分支}`、`文件 {路径}（原路径 {旧路径}）`。还提示 `维护者可使用 /label add/remove 标签名 调整展示标签，或使用 /label auto 标签名 恢复自动规则；审查要求仍按修改范围计算。` | 删除整个折叠。领域覆盖在 `人工审查` 展示。人工标签命令仍见 `/help label` | 旧展示将标签误作授权来源 |
| [`src/status.ts` 自动请求](../src/status.ts#L71) | `` **自动集成请求无法继续**：请求人已无仓库写权限。请维护者重新发送 `/integrate auto`，或由作者、维护者使用 `/integrate` 手动合并。 `` | `` **自动集成请求无法继续**：请求人已无 Piper 协作管理权限或仓库写权限。请维护者重新发送 `/integrate auto`，或由作者、维护者使用 `/integrate` 手动合并。 `` | 覆盖两种失权原因 |
| [`src/release-policy.ts` 自动发布](../src/release-policy.ts#L153)、[`src/releases.ts` 操作入口](../src/releases.ts#L147) | `发布入口需要 maintain / admin 维护者权限` 仅用于操作入口。`发布请求必须来自默认分支的维护者 workflow_dispatch` 和 `提前发布需要 maintain / admin 维护者权限` 各用于首次验权 | 原文复用为自动发布的阻塞原因。写入前复核失败继续使用已有入口原文。发布标题、摘要和发布进度结构保持现有格式 | 解释到期或重试时的角色变化，不需要新增发布话术 |

## 命令和帮助

| 位置 | 修改前 | 修改后 | 必要性 |
| --- | --- | --- | --- |
| [`src/commands.ts` 管理操作](../src/commands.ts#L120) | `该命令需要仓库 write / maintain / admin 权限。请维护者执行；可发送 /help {命令} 查看用法。` | `该命令需要 Piper 协作管理权限和仓库写权限。请维护者执行；可发送 /help {命令} 查看用法。` | 命令需要显式授权 |
| [`src/commands.ts` 作者或维护者](../src/commands.ts#L163)、[`src/pulls.ts` 集成](../src/pulls.ts#L291) | `该命令需要 PR 作者或仓库维护者执行。维护者须具有 write、maintain 或 admin 权限。`，集成前缀为 `集成需要 PR 作者或仓库维护者执行。` | 前缀分别沿用，后句改为 `维护者须具有 Piper 协作管理权限和仓库写权限。` | 保留作者入口，解释维护者要求 |
| [`src/pulls.ts` 自动集成](../src/pulls.ts#L293) | `自动集成需要当前仍有仓库 write、maintain 或 admin 权限。` | `自动集成需要当前仍有 Piper 协作管理权限和仓库写权限。` | 同时复核两种授权 |
| [`src/pulls.ts` 集成下一步](../src/pulls.ts#L307) | `条件满足后请重新发送` 后提示 `可由有写权限的作者或维护者使用` `/integrate auto` | 改为 `可由有 Piper 协作管理权限及仓库写权限的维护者使用` `/integrate auto`。保留原句其他部分 | 避免把普通 Write 当成自动集成资格 |
| [`src/commands.ts` 接收回执](../src/commands.ts#L202)、[`src/merging.ts` 结果回执](../src/merging.ts#L85) | 后续阶段也写 `命令已接收，正在核验当前提交、CI、人工批准与 Stack 依赖。`，再独立更新结果 | 首次接收沿用原文。Stack 后续阶段的结果与完成回执合并写入原评论，避免重复显示接收中。异步合并、失败及成功结果文案沿用 | 减少多余的状态写入，保留原评论追踪 |
| [`src/commands.ts` 查看审查](../src/commands.ts#L216) | `### 当前审查进度` 下列所有 GitHub 待审查者为 `等待审查：{人员或暂无}。` | 保留标题及 `已批准当前提交：{人员或暂无}。`。逐领域增加 `{领域}：{有效批准者、尚无有效批准或无合格审查者，需要人工处理}。`。`等待审查：{人员或暂无}。` 仅列正式未满足请求。增加 `参考审查：{人员}（不计入必要批准）。` | 只读命令与 Merge Gate 使用相同资格和任务信息 |
| [`src/commands.ts` 调整人数](../src/commands.ts#L249) | `所需批准人数必须为 {下限}–10，不能低于仓库或模块要求。请使用 /reviewers 数字。` | 将 `仓库或模块要求` 改为 `仓库或领域要求` | 解释当前下限来源 |
| [`src/commands.ts` 人数回执](../src/commands.ts#L255) | `所需批准人数已设为 {人数}。批准须来自有写权限、非作者、非 Bot 的人工审查者，并覆盖当前提交。` | `所需批准人数已设为 {人数}。批准须来自有写权限、非作者、非 Bot 且具备对应领域资格的人工审查者，并覆盖当前提交。` | 明确批准资格 |
| [`src/commands.ts` 人工邀请](../src/commands.ts#L270) | `已请求 {人员} 审查当前 PR。审查者请在 Files changed → Review changes 中提交批准或修改意见。` | 保留原确认。含非正式审查者时追加 `{人员} 的审查仅供参考，不计入必要批准。`。没有新增邀请时显示 `没有新增审查请求。`，交接未发出时也用此说明 | 说明参考性质并避免将去重误报为新请求 |
| [`src/reviews.ts` 人工交接](../src/reviews.ts#L423) | 无覆盖不足提示 | `新审查者无法接替原审查者的必要审查任务。可用 /reviewers add 邀请其提供参考意见。`。有效交接的成功原文保留 | 原任务在替换导致覆盖不足时继续有效 |
| [`src/reviews.ts` 邀请验权和提醒](../src/reviews.ts#L374) | 作者自审、写权限不足、新审查者需写权限、24 小时提醒和无替补回执分别在原请求或命令代码中展示 | 文案原样迁移。交接达到文件上限时复用 `文件数量达到 GitHub 上限，需要人工处理` | 统一验权和轮换语义，避免在不完整的文件清单上交接 |
| [`src/help.ts` 共用定义](../src/help.ts#L5) | `维护者指具有仓库 write、maintain 或 admin 权限的人。` | `此处维护者指具有 Piper 协作管理权限及仓库 write、maintain 或 admin 权限的人。生产发布另按其权限规则执行。` | 区分协作与发布权限 |
| [`src/help.ts` 集成](../src/help.ts#L13) | `发令者必须有仓库写权限。` | `发令者必须有 Piper 协作管理权限及仓库写权限。` | `/integrate auto` 帮助与命令一致 |
| [`src/help.ts` 审查](../src/help.ts#L19) | `其余操作需要维护者权限。`、`仓库及模块最低要求`、`有效批准须来自有写权限的非作者、非 Bot 审查者，并覆盖当前提交。`、`handoff 会先邀请新审查者，再撤销旧请求。` | `其余操作需要 Piper 协作管理权限和仓库写权限。`、`仓库及领域最低要求`、`有效批准须来自有写权限的非作者、非 Bot 审查者，具备对应领域资格，并覆盖当前提交。`、`handoff 会先邀请新审查者，再撤销旧请求，且不能丢失必要审查任务。`。新增 `邀请无对应资格者的批准仅供参考。有写权限的非作者提交的有效修改请求仍会阻止集成。` | 准确区分命令权限、批准和修改请求 |

## GitHub 标签

| 位置 | 修改前 | 修改后 | 必要性 |
| --- | --- | --- | --- |
| [预约系统配置](../examples/appointment.piper.yml#L82) | `area/frontend`、`area/backend`、`area/shared`、`area/tests` | 从自动规则移除 | 避免用模块标签承担审查授权 |
| [预约系统配置](../examples/appointment.piper.yml#L91) | `area/tooling`、`area/ci`、`area/database` | `infrastructure` 合并前两类，`database` 取代数据库标签 | 保留工程和数据库变更的展示。领域与风险另外配置 |
| [预约系统配置](../examples/appointment.piper.yml#L82) | `bug`、`enhancement` 由标题前缀或分支名命中 | 原标签名沿用，按合法 `[fix]`、`[feat]` 添加。`[refactor]` 新增 `refactor` | 标题编辑触发重新分类。分支名不能弥补非法标题 |
| [预约系统配置](../examples/appointment.piper.yml#L89) | 任一 `docs/**` 或 `**/*.md` 命中即加 `documentation` | 所有变更路径均匹配 `**/*.md` 时才自动添加。重命名检查前后路径 | 只标纯文档变更 |
| [`src/labels.ts` 流程](../src/labels.ts#L69) | 就绪的开放 PR 可同时带 `rfr`、`ready`。流程标签定义统一为 `Piper 协作阶段` | `rfr`、`ready`、`integrated` 互斥。`auto` 仍独立，新增 `auto` 定义时描述为 `Piper 自动集成`。已有远程定义沿用 | 区分阶段与命令登记状态 |
| [`src/labels.ts` 人工操作拒绝](../src/labels.ts#L134) | `rfr、ready、auto 和 integrated 是 Piper 维护的协作阶段标签，根据实际状态计算，不能通过 /label 手动修改。` | `rfr、ready 和 integrated 是 Piper 维护的协作阶段标签，auto 表示自动集成。所有这些标签均根据实际状态计算，不能通过 /label 手动修改。` | 对应新的标签互斥关系 |

## 配置文档和审计信息

| 位置 | 修改前 | 修改后 | 必要性 |
| --- | --- | --- | --- |
| [`README.md` App 设置](../README.md#L42)、[`docs/releases.md` 规则](releases.md#L39) | 普通集成 `bypass_rules: false`。发布文档称 `也不要改动 protect_dev` | 补充 `dev` 正常更新仅允许现有 App，并让 Release 文档引用 `dev` 切换步骤。独立 `main` 人工审查 Ruleset 和发布豁免沿用 | 让新 `dev` 权限设置与 Release 文档一致 |
| [`README.md` 配置](../README.md#L139)、[`examples/organization-defaults.json`](../examples/organization-defaults.json) | `reviewers.pool/count`，`labels` 里的 `titlePrefixes/branches/reviewers/reviewerCount/minApprovals/highRisk` | 示例和字段说明改为 `title.types`、`reviewers.people/domains/autoAssign`、`collaboration.managers`、`labels.titleTypes/files/allFiles`。组织默认值示例不再提供全局人员名单 | 同步新的严格 Schema，部署前识别旧键 |
| [`README.md` 审查与标签](../README.md#L269) | `标签与模块审查规则`，模块要求取最高值且没有独立覆盖要求 | `审查领域与自动标签`。说明领域匹配顺序、未知领域、独立覆盖、人数下限、非正式意见、修改请求、标签互斥和风险配置 | 文档与合并条件对应 |
| [`README.md` 集成和发布](../README.md#L241)、[`docs/releases.md` 操作](releases.md#L14) | 普通命令以 `write/maintain/admin` 为协作权限。发布说明只描述等待时间及检查。Backport 说明未讨论标题门槛 | 写明可信配置、协作管理授权、普通标题复核与批准沿用、Backport 原生成标题。Release 文档的 `普通 Piper 命令原有 write/maintain/admin 权限语义保持不变。` 改为 `` 普通 Piper 协作权限和领域审查资格在默认分支 `.piper.yml` 中独立配置。 ``。增加到期复核请求人及 Actions 原触发人权限的说明 | 说明入口和延迟复核的行为 |
| [预约系统切换](review-policy-cutover.md) | 无独立的一次性审查配置切换说明 | 新增目录映射、角色与分支保护、缺员处理、暂停与配置切换、恢复、回退及竞态限制 | 旧字段会被严格校验拒绝，需协调单次切换 |
| [预约系统完整配置](../examples/appointment.piper.yml#L9) | 仓库示例是通用预演文案。实际 `dev` 有自己的欢迎、感谢语、动图和指南 | 示例改为可直接替换的生产配置。`welcome.issue/pr/merged/image/guide` 与当前 `dev` 一致，包括换行、标点及 👋、🎉。实际 `enabled`、`dryRun` 和 Stack 开关照搬 | 使用方切换没有欢迎语改写或运行模式变化 |
| [`src/config.ts` 配置诊断](../src/config.ts#L195)、[`src/github.ts` 配置读取](../src/github.ts#L169) | 旧对象校验及 `Duplicate reviewers` 等通用诊断 | 增加 `Duplicate title types`、`Duplicate collaboration managers`、`Duplicate or reserved review domain`、`Invalid review domains for {login}`、`Unknown title type in label {name}`、`allFiles must be the only condition for label {name}`、`The documentation label requires allFiles`、`Missing default branch`、`Trusted configuration changed during operation`。配置加载日志的 `ref` 由短分支名改为 `refs/heads/{默认分支}` | 拒绝无效的规则与授权，便于定位可信配置和竞态。诊断不写入 Progress |
| [`src/reviews.ts` 写入前校验](../src/reviews.ts#L298)、[`src/pulls.ts` 合并前校验](../src/pulls.ts#L340)、[`src/pulls.ts` 刷新](../src/pulls.ts#L467) | 审查请求和合并重校验缺少新策略的竞态诊断 | 新增 `PR changed during review assignment`、`Review requests changed during assignment`、`Review requirements changed during assignment/invitation/rotation/integration`（各场景一条）、`Collaboration permission changed during invitation/handoff`（各一条）、`PR changed during review handoff`、`PR title changed during integration`、`Integration request changed during integration`、`Stack changed during integration`、`PR changed during integration`、`PR risk changed during integration`、`PR changed during review reconciliation`。已有 `PR changed during status refresh` 也用于标题等字段变化 | 重新读取后检测到过期证据时重试，英文诊断进入审计日志 |

## 预约系统示例的欢迎语

Piper 原示例

```yaml
welcome:
  issue: 感谢反馈。请按 Issue 模板补充问题信息。新功能和新 UI 请先在 issue 中讨论；Bug 修复可以直接提交 PR。
  pr: 普通贡献向 dev 提交；main 为生产分支。修改代码后，继续推送到当前分支。
  merged: 感谢贡献。
  image: ''
  guide: https://github.com/NEUP-Net-Depart/Pioneer-appointment-system/issues/39
```

替换后的完整配置直接沿用预约系统 `dev` 的 `welcome`。参与指南地址和源仓库的实际欢迎内容都已核对。

```yaml
welcome:
  issue: |
    感谢反馈，欢迎！👋

    请尽可能完整的描述问题/建议。
    Bug 请提供复现步骤、预期表现和实际表现；
  pr: |
    欢迎回来！请在上方查看待办事项。
    修改代码后，继续推送到当前分支即可，会自动更新。
  merged: |
    感谢你的贡献！🎉
    期待我们下次见面！
  image: /assets/neurobounce.gif
  guide: https://github.com/NEUP-Net-Depart/Pioneer-appointment-system/issues/39
```
