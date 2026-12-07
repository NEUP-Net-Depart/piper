# 预约系统审查策略切换

将 [完整配置](../examples/appointment.piper.yml) 作为独立 PR 提交到预约系统 `dev`，替换根目录的 `.piper.yml`。配置基于 **2026 年 12 月 7 日** 核对的 `dev` 提交 `dfbfebc35a541112d3a8531be82c40c2d997c9a0`。提交前若 `dev` 已更新，复核新目录以及 CI、Stack 和 Release 设置。

| 文件 | 审查领域 |
| --- | --- |
| `frontend/`、`functions/`、`public/`、`shared/`、`src/`、`warranty-verifier/` | `business`。应用数据库查询代码 `src/db/` 也在此领域 |
| `README.md`、普通 `docs/` 和业务测试 | `business` |
| `.github/`、`.piper.yml`、构建和部署配置、`scripts/`、路由和响应头配置、部署/发布/观测文档、工程测试 | `infrastructure`。领域规则先匹配这些路径 |
| `migrations/`、`database/`（含迁移校验和）、迁移测试 | `infrastructure`。数据库和迁移目录同时匹配 `database` 自动标签 |
| 未匹配路径 | `unknown`，需要全局审查者 |

## GitHub 权限和分支设置

| 权限 | 配置位置和作用 |
| --- | --- |
| GitHub 开发权限 | 外部贡献者可从 Fork 提交。需要在本仓库推送开发分支的人通过开发团队获得 `Write`，纯旁观者使用 `Read`。Piper 可为自己 PR 的外部作者执行 `/integrate` |
| Piper 审查 | 可信 `dev` 的 `reviewers.people`。`PeterPtroc` 为全局审查者，`RekaYOO` 仅审查 `business`。有效批准还要求 GitHub 写权限和当前 HEAD。通常有仓库写权限的人工非作者可满足 GitHub 的原生批准计数。Piper 按领域独立计算批准。有仓库写权限的非作者提交的有效修改请求仍会阻塞 Piper |
| Piper 协作管理 | 可信 `dev` 的 `collaboration.managers`。目前为 `PeterPtroc` 和 `RekaYOO`，操作者同时须有仓库写权限 |
| GitHub 管理和生产发布 | 仓库 `Maintain` / `Admin` 继续控制发布入口，GitHub 仓库 Admin 或组织 Owner 管理分支保护。按实际职责保留这些角色，审查与协作岗位最低只需仓库 `Write`。2026 年 12 月 7 日两位正式 Reviewer 在仓库均为 `Admin` |

在仓库 **Settings → Branches** 为精确的 `dev` 配置经典 Branch protection。

- 开启 **Restrict who can push to matching branches**，仅列入现有 Piper App（`neup-piper`，App ID `5370436`）。开启 **Do not allow bypassing the above settings**，禁用 force push、删除与 PR 要求的 bypass，保留 Squash。这个 App 的推送资格仍受原生 PR 和状态检查要求约束。[GitHub 经典分支保护](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#restrict-who-can-push-to-matching-branches)
- 保留 **Require a pull request before merging**、原生 **Required approvals = 1** 和新提交撤销旧批准。将 GitHub Actions `test` 设为原生必需检查，来源选 GitHub Actions（App ID `15368`）。截至上述核对日期，`protect_dev`（`24945363`）已启用 PR、一票批准和撤销旧批准，尚无经典推送限制或原生必需状态检查。核对并移除 `protect_dev` 的 `OrganizationAdmin` 常驻 bypass，确保重叠规则共同生效。动态多人批准和标题校验由 Piper 执行。[Rulesets 可用规则](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
- GitHub Ruleset 的 **Restrict updates** 依赖 bypass actor。普通集成固定使用 `bypass_rules: false`。将 App 加入经典推送限制的允许名单，并保持 Ruleset 的 PR 和审查检查，以避免把 App 的更新资格配置成规则豁免。[GitHub 异步合并 API](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10)
- `main` 继续使用独立的 `protect_main`（`24865453`）及 `protect_main_reviews`（`27355901`）。后者已列入 Piper App，发布仍为 Merge Commit，沿用生产工作流与签名回执。[Release 操作说明](releases.md)

### 启用前的验证

由仓库管理员在已授权的测试仓库或测试分支复现这套规则，使用实际 Piper 安装身份验证以下行为。

1. Write 用户和 Admin 均不能直接推送或从 GitHub 页面合并。
2. App 缺少原生批准或 `test` 时均被 GitHub 拒绝。条件满足后可用 `bypass_rules: false` 完成 HEAD 锁定的异步 Squash。
3. 原生 Stack 下层合并后，上层能正常 Restack 并重新执行检查和审查。
4. 混合 PR 获得第一位 Reviewer 批准后，Piper 仍会等待第二位有效批准。

本地测试核验了请求参数、异步回执和 `mergeable_state` 门槛。实际安装的规则组合仍需现场验证。如果 GitHub 持续返回 `blocked`，对照合并区和规则日志检查安装、重叠规则及审批和 CI 来源。Piper 保持阻塞。

## 缺少独立审查者

`PeterPtroc` 提交基础设施变更时，`RekaYOO` 对该领域的批准无效，业务部分仍可照常审查。可由有独立判断能力及仓库写权限的第三方临时担任基础设施 Reviewer。由独立维护者提交最小的 `.piper.yml` 授权 PR，例如由 `RekaYOO` 编写、`PeterPtroc` 审查并集成。记录授权对象、`infrastructure` 范围、适用 PR 和截止时间，事先安排单独的移除 PR。临时资格在移除提交进入 `dev` 后结束。原 PR 继续按正常流程取得独立批准，原作者不参与原 PR 的批准。如两位正式 Reviewer 都无法完成配置 PR 的独立审查，暂停变更，交 GitHub 仓库管理员和组织 Owner 组织独立审查。切换或回滚确需打开人工入口时，只对已核准的配置 PR、固定 HEAD 和短窗口临时增加合并操作者，保留原生 PR、批准和检查。记录批准人、时间、合并提交和恢复结果，完成该 PR 后立即恢复 App 唯一入口。Piper 本身始终按配置执行审批条件。

## 切换步骤

1. 准备预约系统配置 PR 和 Piper `main` 上的部署提交。配置 PR 可用 `[chore] 更新 Piper 配置`，提前取得独立审查。保存 `dev` 上一版 `.piper.yml`、生产 Worker 部署 ID、当前分支规则和环境变量。核对 App 安装权限、`PIPER_ALLOWLIST`、Worker 与仓库的 Dry-run 设置，以及两位审查者的仓库写权限。
2. 核对 Piper 仓库 Settings → Secrets and variables → Actions 以及 `production` 环境。2026 年 12 月 7 日仓库级 `PIPER_ORG_DEFAULTS` 为 `{}`，生产环境没有同名覆盖，可直接沿用。如果值已改动，移除 `reviewers.pool`、`reviewers.count`，并替换带有 `branches`、`titlePrefixes`、`reviewers`、`reviewerCount`、`minApprovals` 或 `highRisk` 的旧 `labels` 规则。保留其余仍有效的默认项。仓库 YAML 整体替换同名数组，级联后的未知对象字段会使配置校验失败。正式 Reviewer 和协作管理授权放在各仓库自己的可信配置里。
3. 选一个短切换窗口。核实没有已受理仍待确认的 GitHub 合并，也没有即将到期的发布。协调暂停新集成与发布，执行 `npx wrangler queues pause-delivery piper-production`，等在途 Worker 任务结束。Webhook 仍可入队，消息按配置的保留期过期。若额外使用 `PIPER_EMERGENCY_STOP` 或 `PIPER_STOPPED_REPOSITORIES`，需要部署并用 `GET /admin/status` 确认生效，恢复时也需部署解除。[Cloudflare Queues 暂停投递](https://developers.cloudflare.com/queues/configuration/pause-purge/)
4. 在队列暂停期间按已有 GitHub 保护规则合并配置 PR，再手动运行 Piper `main` 的 **Deploy Piper**。两代配置严格校验，部署完成前保持消费者暂停。核对部署工作流的验证与 smoke check、安装 App 的配置读取权限和 `refs/heads/dev` 中的配置 blob。此前尚未启用 App 唯一入口的，在恢复消费者前应用已通过验收的分支设置。
5. 用 `npx wrangler queues resume-delivery piper-production` 恢复投递。在 `Authorization: Bearer` 请求头中携带现有 `ADMIN_TOKEN` 调用 `POST /admin/reconcile?repo=NEUP-Net-Depart/Pioneer-appointment-system`，也可以等待整点扫描。核对开放 PR 的 Progress、有效批准、待审查请求、缺员、标题不合规、修改请求及高风险场景。现有 Bot 回执、队列及 DO 状态直接沿用。未执行的审查选择按可信配置、当前提交、权限和缺少的任务重新计算。已执行记录可作为去重证据。只有需要补偿的任务从现有 DLQ 恢复。
6. 复核打开的 PR 标题。将普通 PR 的旧标题修成 `[type] 描述`，原 HEAD 的有效批准沿用。开放 PR 上已无规则的 Piper 托管旧标签随对账去除，保留人工覆盖。关闭的 PR 默认保留内容标签，远程标签定义保持原状。

## 回退

先暂停队列并确认在途任务结束，核实已受理的 GitHub 合并。通过独立 PR 恢复预约系统 `dev` 的上一版 `.piper.yml`，恢复上一部署对应的 `PIPER_ORG_DEFAULTS` 和 Worker 版本。已启用 App 唯一入口时，恢复配置 PR 可使用上文针对单一 PR 的人工流程。重新开放前检查恢复后的分支保护与旧版策略能否配合，用 `/admin/status` 确认运行状态。恢复投递后触发对账，核对开放 PR、发布、积压和 DLQ。整个过程保留 Queue、Durable Object 和 GitHub 回执。GitHub 已受理的请求以其实际结果为准。

## 运行限制

- Piper 在提交普通合并前重新读取可信默认分支配置、PR 标题和状态、审查与当前权限，然后持久化意图并发送带 HEAD SHA 的合并请求。GitHub API 提供 HEAD 约束，标题、审查集合、配置 blob 和原生 Stack 状态均没有共同的原子锁。最后一次读取、意图落盘、异步请求受理及执行之间仍有竞态。受理后由 GitHub 原生规则约束，Piper 无法撤回。
- 24 小时提醒和 48 小时轮换通过现有队列和整点扫描执行，实际发送时间可能稍晚。资格覆盖不足或轮换失败会维持批准要求。
- 变更达到 GitHub 的文件读取上限时保持阻塞。跨领域重命名按两个路径分别检查。
