# Piper

Piper 是运行在 Cloudflare Workers 上的 GitHub App，负责 PR 审查分配、检查进度、合并和发布。业务状态保存在 GitHub 评论中，Queues 处理任务，Durable Objects 协调并发，Cron 每五分钟核验待发布 PR，每小时整点补偿普通 PR 检查；无需 D1 数据库。发布请求去重还使用现有 Durable Object storage。

本文包含[机器人部署](#机器人部署)和[仓库 YAML 配置](#仓库-yaml-配置)。使用机器人时，在 Issue 或 PR 中新建评论发送 `/help`；单项用法用 `/help integrate` 等，完整列表用 `/help all`。

PR 描述底部的 Piper Progress 自动更新协作状态和检查清单。Piper 维护 `<!-- piper:progress -->` 与 `<!-- piper:progress:end -->` 之间的内容，保留作者原文。就绪通知包含最终提交信息和合并命令；新提交或检查失败时，通知更新为进度链接。

## 机器人部署

### 1. 准备环境

需要 Node.js 22.22+、可使用 Workers / Queues / Durable Objects 的 Cloudflare 账户，以及创建和安装 GitHub App 的权限。

```powershell
npm ci
npm run verify
npx wrangler login
```

`verify` 执行 TypeScript 类型检查、Biome Lint 与格式检查、自动化测试和正式环境打包，不会部署或访问真实 GitHub 仓库。修改代码后可运行 `npm run format` 统一格式；单独检查用 `npm run lint` 和 `npm run format:check`。以下命令使用 PowerShell；替换示例中的账号、App ID、登录名和域名后再执行。

只需部署一套 `production` 环境：Worker 和任务队列均名为 `piper-production`，失败队列名为 `piper-production-dlq`。公开或私有仓库均可接入。

### 2. 创建 GitHub App

在账号或组织的 Settings → Developer settings → GitHub Apps 中创建 App，记录 **App ID** 和实际机器人登录名（以 `[bot]` 结尾），生成私钥 PEM，并设置 Webhook secret。

- Homepage URL：Piper 仓库地址。
- Webhook URL：对应 Worker 的 `https://你的域名/webhooks/github`。首次部署和密钥配置完成后再启用 Webhook。
- Repository permissions：按下表授权。
- Subscribe to events：`pull_request`、`pull_request_review`、`issue_comment`、`issues`、`check_run`、`check_suite`、`status`、`push`、`workflow_run`、`create`、`delete`。已有 App 启用自动 Stack 时也需补选分支创建和删除事件。
- 安装时选择需要管理的仓库，并让安装范围与后面的仓库白名单一致。

| Repository permission | 级别 |
| --- | --- |
| Metadata、Checks、Commit statuses、Actions | Read-only |
| Contents、Pull requests、Issues | Read and write |

也可运行 `npm run manifest -- https://你的域名` 生成相同配置的 Manifest，按照 [GitHub Manifest 注册流程](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)注册。该脚本只输出 JSON，不会自动创建 App。

目标仓库应启用 Squash。配置必需 CI、人工审查、推送新提交后旧批准失效及分支删除保护。要让预约系统 `dev` 只经 Piper 合并，在经典分支保护中仅允许现有 Piper App 更新，并保留原生 PR、一票批准和 GitHub Actions 的 `test` 检查。使用 App 身份验证 `bypass_rules: false` 的 Squash 合并。需要发布时也启用 Merge Commit，并保留发布源分支和目标分支。发布目标的保护配置见 [Release 操作说明](docs/releases.md)。

### 3. 创建 Cloudflare 队列

```powershell
npx wrangler queues create piper-production
npx wrangler queues create piper-production-dlq
```

仓库的 `wrangler.jsonc` 已配置 `TASKS`、`COORDINATORS`、类迁移、静态资源和 Cron；首次部署自动创建 Durable Objects 命名空间，无需执行 SQL。任务失败最多重试 5 次，随后进入失败队列（DLQ）。

### 4. 配置并部署 Worker

设置下列环境变量，生成正式环境部署配置：

```powershell
$env:PIPER_APP_ID = '123456'
$env:PIPER_BOT_LOGIN = 'your-piper[bot]'
$env:PIPER_ALLOWLIST = 'YOUR_ORG/YOUR_REPO'
$env:PIPER_WORKER_URL = 'https://piper-production.YOUR-SUBDOMAIN.workers.dev'
$env:PIPER_ORG_DEFAULTS = '{}'
$env:PIPER_DRY_RUN = 'true'
$env:PIPER_EMERGENCY_STOP = 'false'
$env:PIPER_STOPPED_REPOSITORIES = ''

node scripts/deploy-config.mjs
npx wrangler deploy --env production --config .piper.deploy.jsonc
```

脚本从 `wrangler.jsonc` 生成 `.piper.deploy.jsonc`，并填写 `production` 的部署变量。每次修改变量后重新运行脚本，不要复用旧的生成文件。`PIPER_WORKER_URL` 必须是实际可访问的 HTTPS origin，不含路径、查询参数或用户名密码；`public/` 中的静态资源部署到这个地址下。

| 部署变量 | Worker 中的名称 | 用途 |
| --- | --- | --- |
| `PIPER_APP_ID` | `APP_ID` | 对应 GitHub App 的数字 ID |
| `PIPER_BOT_LOGIN` | `BOT_LOGIN` | 对应 App 的实际机器人登录名 |
| `PIPER_ALLOWLIST` | `ALLOWED_REPOSITORIES` | 完整仓库名，多个用逗号分隔 |
| `PIPER_WORKER_URL` | `PUBLIC_URL` | 当前 Worker 的 HTTPS origin |
| `PIPER_ORG_DEFAULTS` | `ORG_DEFAULTS` | 组织默认配置 JSON，默认 `{}` |
| `PIPER_DRY_RUN` | `DRY_RUN` | 默认 `true`，只记录拟执行的操作；`false` 允许写入 |
| `PIPER_EMERGENCY_STOP` | `EMERGENCY_STOP` | 默认 `false`；`true` 停用全部仓库 |
| `PIPER_STOPPED_REPOSITORIES` | `STOPPED_REPOSITORIES` | 停用仓库名，逗号分隔；默认空 |

Worker 创建后写入本环境的三个密钥，按提示输入值：

```powershell
npx wrangler secret put APP_PRIVATE_KEY --env production --config .piper.deploy.jsonc
npx wrangler secret put WEBHOOK_SECRET --env production --config .piper.deploy.jsonc
npx wrangler secret put ADMIN_TOKEN --env production --config .piper.deploy.jsonc
```

`APP_PRIVATE_KEY` 是对应 App 的完整多行 PEM；`WEBHOOK_SECRET` 与 GitHub App 中填写的值一致；`ADMIN_TOKEN` 使用至少 32 字符的随机值。三者保存在 Cloudflare Worker secrets，不放入 YAML、组织配置或 Git。

### 5. 接入仓库并启用写入

1. 在目标仓库的**默认分支根目录**放置 `.piper.yml`，按下文配置 `enabled: true`、检查名和审查者，先保留 `dryRun: true`。
2. 启用 GitHub App Webhook，执行 `node scripts/smoke.mjs`。它通过 `PIPER_WORKER_URL` 检查健康接口、无签名 Webhook 和未认证管理请求的拒绝行为，不执行审查、合并或发布。
3. 查看 GitHub App 的 Recent deliveries 和 Worker 日志，确认事件被接收、配置已加载。Dry-run 是上线前的预演开关：只记录拟执行操作，不发评论、不修改仓库，也不保存待执行命令意图。
4. **正式启用：将部署变量 `PIPER_DRY_RUN` 和默认分支 `.piper.yml` 的 `dryRun` 都设为 `false`，重新生成配置并部署 Worker。** 此前在 Dry-run 中发送的命令需要新建评论重发。
5. 在 Issue 或 PR 中新建评论发送 `/help`，确认机器人回复；根据 PR 描述中的待处理事项、CI 和审查进度推进合并。

### 6. 使用 GitHub Actions 部署

Piper 仓库的 `.github/workflows/ci.yml` 在 push / PR 时检查代码；`.github/workflows/deploy.yml` 仅从 `main` 手动触发。它先验证，再部署 `production`，最后检查 HTTP 健康状态与认证。

在 Piper 仓库创建名为 `production` 的 GitHub Environment，配置：

- Secrets：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`。Token 需要允许对应账户的 Worker 部署、Queue 配置和 Durable Objects 类迁移。
- Variables：上表中的 `PIPER_*` 变量；正式运行时设置 `PIPER_DRY_RUN=false`。

三个 Worker secrets 仍使用上一步的 Wrangler 命令设置；部署工作流不会替你上传它们。为 `production` 设置必需人工审批、禁止自批，并限制只能从 `main` 部署。准备好后，在 Actions → Deploy Piper → Run workflow 中选择 `main` 并运行。

### 7. 停用与排查

全局停用：设置 `PIPER_EMERGENCY_STOP=true` 后重新生成配置并部署。单仓库停用：将仓库加入 `PIPER_STOPPED_REPOSITORIES` 后部署，或在默认分支的 `.piper.yml` 设置 `enabled: false`。

| 现象 | 处理 |
| --- | --- |
| `/health` 返回 503 | 检查 `COORDINATORS` binding 和类迁移，使用当前配置重新部署 |
| Webhook 返回 401 | 核对 App 与 Worker 的 `WEBHOOK_SECRET` |
| 收到事件但没有评论 | 检查 App 安装范围、仓库白名单、`enabled`、两层 Dry-run 和停用开关 |
| Webhook 入队失败 | 在 GitHub App Recent deliveries 重投原事件；Cron 不恢复未入队命令 |
| 任务进入 DLQ | 核对失败原因，在保留期内将原消息重放到 `piper-production` 队列，保留原 job ID |
| 发布部署失败 | 查看业务仓库 Actions，修复并重跑同一提交；部署及 Smoke 成功后由 Actions 创建 Tag |
| 命令评论或提交已改变 | 在新评论中重新发送命令 |

管理接口使用 `Authorization: Bearer ADMIN_TOKEN`：`GET /admin/status` 查看环境开关，`GET /admin/audit?repo=owner/repo&number=1` 读取 Bot 回执，`POST /admin/reconcile?repo=owner/repo` 请求状态重扫。重扫不会重放命令。保留 Bot 评论中的隐藏回执，并监控 Worker 日志、队列积压和 DLQ。恢复记录只从 Piper 自己的 Bot 评论读取，PR 描述中的复选框不作为合并授权依据。停用不撤回已发出的请求；环境停用期间消息可能继续重试并进入 DLQ。

## 仓库 YAML 配置

### 配置放在哪里

Piper 读取每个仓库**默认分支根目录**的 `.piper.yml`。PR 自己修改的配置要先合入默认分支才生效。

生效顺序：内置默认值 → Worker 的 `ORG_DEFAULTS` JSON → 仓库 `.piper.yml`。对象按字段合并，数组整体替换。配置是严格格式，不接受未知字段、重复 YAML 键或超过 64 KiB 的文件。

默认 `enabled: false`、`dryRun: true`。实际写入还要求仓库在 Worker 白名单内、App 已安装、停用开关关闭，且 Worker `DRY_RUN` 和仓库 `dryRun` 均为 `false`。

### 完整示例

以下示例使用 `dev` 开发分支、`main` 发布目标和 `verify` 检查。替换参与指南、审查者、协作管理者和实际 CI 名称；按需启用 Backport 或发布。

```yaml
enabled: true
dryRun: true

stack:
  enabled: false
  dryRun: true

welcome:
  issue: '感谢反馈。请按 Issue 模板补充问题信息。'
  pr: ''
  merged: '感谢贡献。'
  image: ''
  guide: https://github.com/YOUR_ORG/YOUR_REPO

title:
  types: [feat, fix, refactor, perf, ci, docs, test, chore, sync]

collaboration:
  managers: [reviewer-one, reviewer-two]

reviewers:
  people:
    - {login: reviewer-one, domains: ['*']}
    - {login: reviewer-two, domains: [business]}
  domains:
    - {name: infrastructure, files: ['.github/**', '.piper.yml', 'migrations/**']}
    - {name: business, files: ['src/**', 'tests/**', '**/*.md']}
  supportingFiles: ['tests/**']
  autoAssign: true
  remindHours: 24
  rotateHours: 48

merge:
  requiredChecks: [verify]
  trustedCheckAppIds: [] # 必须填写实际 CI 应用的 app.id；空列表会阻止集成
  minApprovals: 1
  auto: false
  allowedBases: [dev]
  protectedBranches: [main]
  highRiskFiles: ['.github/**', 'migrations/**', '**/migrations/**', '.piper.yml']
  highRiskLabels: [security, high-risk]

labels:
  - {name: bug, titleTypes: [fix]}
  - {name: enhancement, titleTypes: [feat]}
  - {name: refactor, titleTypes: [refactor]}
  - {name: documentation, allFiles: ['**/*.md']}
  - {name: infrastructure, files: ['.github/**', '.piper.yml']}
  - {name: database, files: ['migrations/**']}

backport:
  enabled: false
  targets: []
  maxFiles: 50

release:
  enabled: false
  source: dev
  target: main
  requestWorkflow: release.yml
  deploymentWorkflow: ci.yml
  deploymentJob: release
  requiredChecks: [verify] # 同一 dev push 工作流的实际 Job 名，另强制校验 deploymentJob
```

### 字段说明

| 配置 | 默认值与行为 |
| --- | --- |
| `enabled` | 默认 `false`；开启该仓库的 Piper 处理 |
| `dryRun` | 默认 `true`；只记录拟执行操作 |
| `stack.enabled` | 默认 `false`；自动发现依赖，创建或追加原生 Stack |
| `stack.dryRun` | 默认 `true`；预演 Stack 管理，仅记录拟执行操作 |
| `welcome.issue` / `pr` / `merged` | 首次 Issue 回复、PR 状态补充说明、普通 PR 合并致谢；内置中文文案，可设空字符串关闭相应文字，单项最多 10,000 字符 |
| `welcome.image` | 默认关闭；接受 Worker 的 `/assets/文件名` 或 HTTPS 图片地址，空字符串关闭图片；`merged` 为空时也不展示图片 |
| `welcome.guide` | 参与指南 URL；内置值为预约系统 Issue #39，接入其他项目时应覆盖 |
| `title.types` | 默认 `[feat, fix, refactor, perf, ci, docs, test, chore, sync]`。普通 PR 使用 `[type] 描述`，类型区分大小写，描述不能为空 |
| `reviewers.people` | 默认 `[]`，最多 30 人。`login` 使用 GitHub 用户名（不带 `@`，忽略大小写），`domains` 列出授权范围。`['*']` 授权全部领域，包括未知领域 |
| `reviewers.domains` | 默认 `[]`，最多 20 个领域。每条规则填写唯一 `name` 和 `files`，按顺序取首个匹配。保留 `unknown` 表示未匹配的路径 |
| `reviewers.supportingFiles` | 默认 `[]`，填写辅助文件的路径 glob。普通辅助文件跟随同一 PR 的其他文件，只有普通辅助文件时按原领域规则匹配 |
| `reviewers.autoAssign` | 默认 `true`。设为 `false` 时暂停新任务的自动分配，已有审查请求仍可提醒和轮换，批准要求继续生效 |
| `collaboration.managers` | 默认 `[]`，最多 30 人。指定可管理审查和集成的人工操作者，执行时仍须有仓库写权限。正式 Reviewer 不会自动获得协作管理权限 |
| `reviewers.remindHours` | 默认 `24`，范围 1–168 小时；未回应时提醒 |
| `reviewers.rotateHours` | 默认 `48`，范围 2–336 小时，必须大于提醒时间；未回应时尝试换人，无可用替补时提示维护者交接 |
| `merge.requiredChecks` | 默认 `[verify]`，1–30 个必需检查名称；填写 GitHub Checks 中的名称，不是工作流文件名；要求检查成功，跳过或 neutral 不算成功 |
| `merge.trustedCheckAppIds` | 默认 `[]`，拒绝通过 CI 门槛；必须填写可信 CI 的 Check Run `app.id`，仅接受这些 App 的检查，不接受无法绑定 App 身份的 commit status |
| `merge.minApprovals` | 默认 `1`，范围 1–10；当前提交所需人工批准人数下限，同时须满足领域覆盖和独立审查要求 |
| `merge.auto` | 默认 `false`；开启后可自动合并具有 Piper 协作管理权限及仓库写权限作者的非高风险 PR，仍检查标题、CI、审查和 GitHub 分支规则 |
| `merge.allowedBases` | 默认 `[dev]`；普通 Squash 合并允许的目标分支，至少一项 |
| `merge.protectedBranches` | 默认 `[main]`；禁止普通集成和 Backport 直接写入的分支；发布流程另行校验 |
| `merge.highRiskFiles` / `highRiskLabels` | 默认见示例；匹配后要求人工批准及显式集成请求 |
| `labels` | 默认 `[]`，最多 50 条；按下面的规则自动设置标签 |
| `backport.enabled` / `targets` / `maxFiles` | 默认 `false` / `[]` / `50`；允许将已合并 PR 移植到列出的分支，目标最多 20 个，文件限制 1–100 |
| `release.enabled` | 默认 `false`；为 Worker 仓库白名单内的仓库启用下述发布流程 |
| `release.source` / `target` | 固定 `dev` / `main`；目标分支即使未开启发布，也不能走普通 Squash 或 Backport |
| `release.requestWorkflow` | 默认 `release.yml`；只接受默认分支上 maintain/admin 发起且成功完成的 workflow_dispatch |
| `release.requiredChecks` | 默认 `[verify]`；dev push 工作流必须成功的 Job 名，同时强制校验 `deploymentJob`；不检查 PR 中刻意跳过的测试 |
| `release.deploymentWorkflow` / `deploymentJob` | 默认 `ci.yml` / `release`；dev push 的 CI/Preview 工作流文件名和部署、Smoke Job 名称 |

`merge.trustedCheckAppIds` 须使用已知可信 CI 运行记录中的 `app.id`，也适用于发布 PR。缺少必需检查时，从首次观察到当前提交起等待五分钟，再通过延迟队列任务重新检查；重启、评论和标签更新不会重置计时，队列重试或服务停用可能使实际检查延后。普通 PR 达到 250 个提交的读取上限时，Piper 停止集成并提示人工处理。

当前审查责任以 GitHub 待处理审查请求为准。Piper 从有仓库写权限、具备对应领域资格的非作者、非 Bot 人员中选择，优先保留已满足的批准与仍有用的请求，再按请求历史和负载补齐缺项。审查提醒和换人基于审查请求时间线，每小时 Cron 和队列等待可能使实际提醒晚于配置时间。历史审查者在距离最近一次请求、撤销或审查达到 `rotateHours` 后可重新进入候选池。新提交使旧批准失效，Piper 可重新请求该审查者核对当前提交。

自动集成请求人的 Piper 协作管理权限和仓库写权限在刷新和执行时复核。失权后移除自动集成标签并提示重新请求。`merge.auto` 是独立的仓库规则，`/integrate cancel` 仅取消命令登记的自动请求，不会关闭它。

普通 PR 标题不合规时，Progress 显示标题规范并阻止集成。编辑标题会重新核验，当前提交的有效批准继续生效。提交合并请求前再次读取标题。

普通集成统一使用 GitHub 异步合并 API（版本 `2026-03-10`），绑定已核验的 HEAD，指定 Squash、直接合并且不绕过规则。命令回执表示命令已处理；GitHub 受理后，Piper 更新同一回复及 PR Progress，直到确认成功或失败。`/integrate cancel` 不会撤回 GitHub 已受理的请求。

异步结果通过已保存的 UUID 查询，以 `merged` 结果的 `details.sha` 核验最终提交。PR 读取及发布 Merge Commit 固定使用 `2022-11-28` 契约，保留其依赖的 `merge_commit_sha` 字段；Stack 和异步合并接口使用 `2026-03-10`。成功后在原回执中展示提交、感谢文案及配置的庆祝图片。

合并意图、UUID 和最终结果保存在 Bot 评论回执中，延迟 Queue 任务查询进度，Cron/状态刷新可恢复丢失的轮询。临时查询故障最多连续重试五次。提交响应丢失时只观察 PR，不盲目重新发起请求；UUID 过期、超过 24 小时或结果无法可靠确认时停止并提示维护者核实。GitHub 不提供 Stack 版本锁，最后一次核验与 GitHub 执行之间仍可能发生外部变更；受理后 Piper 无法撤回该请求。

已有 UUID 的请求若曾记录为结果不确定，后续状态对账在 PR 已合并时会再次只读核验；超过保留期则核验 PR 的实际 HEAD、目标和合并提交。确认成功后追加确认回执并修正原评论，保留历史记录，不重新提交合并请求。

### 自动 Stack

在默认分支的 `.piper.yml` 设置 `stack.enabled: true`，先通过 `stack.dryRun: true` 查看 Worker 日志。正式使用时，将 `stack.dryRun`、仓库 `dryRun` 和 Worker `DRY_RUN` 均设为 `false`。

Piper 从 Git 历史识别同仓库、相同最终目标的唯一线性依赖，排除 Fork 和发布 PR。例如 #74 包含 #72 的 HEAD，且两者都向 `dev` 提交时，Piper 将 #74 的 Base 调整为 #72 的源分支，再建立[GitHub 原生 Stack](https://docs.github.com/en/rest/pulls/stacks?apiVersion=2026-03-10)。Progress 显示 `#72 → #74`，建立完成前暂停集成。

每次最多核验 20 条候选 PR；超限、依赖不明确、分叉或冲突时暂停，并在 Progress 展示原因。已有手动 Stack 保持原状；Piper 只向自己管理的 Stack 顶部追加 PR。人工修改 Base 或 Stack 后暂停自动操作，关闭 `stack.enabled` 可手动接管。

Stack 按最终目标检查 `merge.allowedBases`，每次只集成没有未合并下层依赖的一条 PR。下层 Squash 后由 [GitHub 自动 Restack](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-stacked-pull-requests)；Piper 等待 HEAD、Base 和 Stack 同步，再核验新提交的 CI、人工批准及分支规则。Piper 不执行 Rebase、整组合并或管理 Merge Queue。

操作复用现有 Progress 和 Bot 回执，失败后由事件、队列重试和每小时 Cron 持续对账。写入前后重新核验，发现外部变更即暂停后续步骤。

### 审查领域与自动标签

每条变更路径按 `reviewers.domains` 的顺序取首个匹配，重命名分别检查旧路径和新路径。`unknown` 须由全局审查者覆盖。每个涉及领域都须有当前 HEAD 的有效批准。Piper 要求尽可能由不同的合格审查者分别覆盖不同领域，人数不足时才共用一位具备资格的审查者。`merge.minApprovals` 和 `/reviewers 数字` 可要求更多有效批准。负载、提醒、轮换及人工交接只影响请求安排。无合格审查者时，Progress 提示维护者处理，集成保持阻塞。

命中 `reviewers.supportingFiles` 的路径归入 `infrastructure`、`infra` 或 `unknown` 时，仍按原领域计入。高风险规则检查完整的变更路径。

批准资格随当前仓库写权限和领域授权复核。有仓库写权限的人工非作者提交的有效修改请求阻止集成，直到后续有效审查、GitHub 撤销或写权限收回。`/reviewers add 用户名` 可邀请有写权限的人工审查者提供参考意见。无对应领域资格的审查不计入 Piper 必要批准。GitHub 自身的分支规则仍独立生效。

每条 `labels` 规则须有唯一的 `name`（1–50 字符）。`files` 匹配任一变更路径，`titleTypes` 匹配合规标题中的类型，任一条件匹配即生效。`allFiles` 是独立条件，要求变更前后的所有路径都匹配，例如 `documentation`。路径支持 `*`（当前目录）、`**`（跨目录）、`?`（单字符）。

`rfr`、`ready` 和 `integrated` 互斥，`auto` 独立表示命令登记的自动集成。新增标签由 Piper 创建，人工调整会保留，`/label auto 标签名` 恢复自动管理。移除展示标签不会降低按修改范围计算的审查和风险要求。高风险规则由 `merge.highRiskFiles` 和 `merge.highRiskLabels` 单独配置。

### Backport 与发布

Backport 只用于已合并 PR。Piper 创建的 Backport PR 沿用生成的 `Backport #编号: …` 标题。启用时配置 `backport.targets`；若希望新 Backport PR 也能由 Piper 普通集成，将目标同时加入 `merge.allowedBases`。目标不能位于 `protectedBranches`，也不能等于 `release.target`。遇到补丁冲突、符号链接或不支持的文件格式时，Piper 停止自动处理并给出人工操作提示。

发布功能适用于 Worker 仓库白名单（`ALLOWED_REPOSITORIES`）内启用 `release.enabled: true` 的仓库。发布源分支、目标分支、检查和部署工作流均按该仓库的配置执行；实际写入还须满足前述 App 安装、启用、Dry-run 和停用开关要求。

维护者在默认分支 Actions → **Request production release** 发起，或使用 `/release prepare`。Piper 创建或更新正式 `dev → main` PR，两小时后复核发布请求人的权限和部署检查，满足条件后自动合并。关闭 PR 或移除 `auto-release` 可取消，`/release publish` 可提前合并。

操作、权限和 Tag 规则见 [Release 操作说明](docs/releases.md)，预约系统完整配置见 [examples/appointment.piper.yml](examples/appointment.piper.yml)。旧 `weekday`、`hour`、`version`、`initialVersion`、`timezone`、`minApprovals` 字段仅兼容解析，可删除；旧 v1 发布 PR 需维护者重新触发登记。

### 组织默认值与本地运行

组织默认配置使用与 YAML 相同的字段，以 JSON 写入 `PIPER_ORG_DEFAULTS`，例如：

```json
{"merge":{"requiredChecks":["verify"],"minApprovals":1}}
```

仓库 YAML 可以覆盖组织默认值，因此它不是不可覆盖的安全策略。仓库白名单、环境 Dry-run 和停用开关由 Worker 控制，GitHub 分支保护仍独立生效。组织配置样例见 `examples/organization-defaults.json`。

本地运行前，在 `wrangler.jsonc` 的 `production.vars`（位于 `env` 下）填写非密钥变量，将三个 Worker secrets 放入已被 Git 忽略的 `.dev.vars.production`，然后运行 `npm run dev`。本地调试保持 `DRY_RUN: "true"`；本地 Worker 仍可访问 GitHub，Dry-run 可防止修改真实仓库。不要将私钥、Webhook secret 或管理 token 写入 `.piper.yml`。

<details>
<summary>第三方许可声明</summary>

Welcome message translations: https://github.com/behaviorbot/welcome

MIT License

Copyright (c) 2017 behaviorbot

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

</details>
