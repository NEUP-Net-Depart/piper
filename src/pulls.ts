import { releaseGate, releasePlan } from './release-policy';
import { matches } from './config';
import { stackFor } from './stacks';
import { manageStacks } from './stack-management';
import { mergeFeedback, submitMerge, trackMerge } from './merging';
import { commitMessage, integratedMessage } from './commits';
import { GitHub } from './github';
import { matchingRules, syncLabels } from './labels';
import { changedPaths, filesFor, getPR } from './pr-data';
import { titleProblem } from './pr-title';
import { assessReviews, assign, reviewProgress, rotate } from './reviews';
import { prState } from './records';
import { integrationNotice, summarize } from './status';
import { addressUser } from './mentions';
import { Denied, Retryable, safeText, type Gate, type PR, type PRState, type Progress } from './types';
export { commitMessage } from './commits';

const CI_STARTUP_GRACE_MS = 5 * 60 * 1000;
async function observedHeadAt(gh: GitHub, pr: PR) {
  const key = 'ci-head-seen:' + pr.head.sha;
  const saved = await gh.getRecord<{ at: number }>(pr.number, key);
  if (saved) {
    if (!Number.isFinite(saved.at) || saved.at < 0) throw new Denied('Invalid CI head observation record');
    return saved.at;
  }
  const at = Date.now();
  if (pr.state === 'open') return (await gh.record(pr.number, key, { at }))?.at ?? at;
  return at;
}
async function checkProgress(gh: GitHub, sha: string, required: string[], observedAt?: number) {
  const appIds = gh.config!.merge.trustedCheckAppIds;
  if (!appIds.length)
    return {
      reasons: ['未配置可信 CI 应用'],
      missing: false,
      progress: [
        {
          name: 'CI 来源',
          ready: false,
          detail: '尚未配置可信检查来源',
          owner: '维护者' as const,
          action:
            '在 .piper.yml 的 merge.trustedCheckAppIds 中配置实际 CI 应用的 app.id；仅检查名称相同不足以确认来源。',
        },
      ],
    };
  const awaitingStartup = observedAt !== undefined && Date.now() < observedAt + CI_STARTUP_GRACE_MS;
  const runs = await gh.list(
    'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
    { ref: sha, filter: 'latest' },
    'check_runs',
  );
  const reasons: string[] = [],
    progress: Progress[] = [];
  let anyMissing = false;
  for (const name of required) {
    const relevant = runs.filter((r) => r.name === name && r.name !== 'Piper' && appIds.includes(r.app?.id));
    const latest = new Map<number, any>();
    for (const run of relevant) if ((latest.get(run.app?.id)?.id ?? 0) < run.id) latest.set(run.app?.id, run);
    const current = [...latest.values()];
    const missing = !latest.size;
    anyMissing ||= missing;
    const failed = current.some((r) => r.head_sha !== sha || (r.status === 'completed' && r.conclusion !== 'success'));
    const pending = current.some((r) => r.status !== 'completed');
    if (missing) reasons.push(`CI 缺失：${name}`);
    else if (failed || pending) reasons.push(`CI 未成功：${name}`);
    progress.push({
      name: `CI · ${name}`,
      ready: !missing && !failed && !pending,
      detail: missing
        ? awaitingStartup
          ? '等待 CI 启动（首次观察到当前提交后 5 分钟内）'
          : '尚未收到当前提交的必需检查'
        : failed
          ? '检查未通过'
          : pending
            ? '检查正在排队或运行'
            : '当前提交检查通过',
      owner: missing ? (awaitingStartup ? '等待' : '维护者') : failed ? '作者' : '等待',
      action: missing
        ? awaitingStartup
          ? undefined
          : `在 Checks 中确认 ${name} 已启动；没有运行记录时检查工作流配置和运行权限。`
        : failed
          ? `打开 Checks 中的 ${name} 查看日志，修复后推送到当前分支；同一 PR 会自动更新。`
          : pending
            ? `等待 ${name} 运行结束。`
            : undefined,
    });
  }
  return { reasons, progress, missing: anyMissing };
}
export async function checks(gh: GitHub, sha: string, required: string[]): Promise<string[]> {
  return (await checkProgress(gh, sha, required)).reasons;
}
export async function gate(
  gh: GitHub,
  pr: PR,
  release = false,
  changedFiles?: Awaited<ReturnType<typeof filesFor>>,
  displayCI = true,
): Promise<Gate> {
  if (release && (await releasePlan(gh, pr))) return releaseGate(gh, pr);
  const cfg = gh.config!;
  const headSeenAt = displayCI ? await observedHeadAt(gh, pr) : undefined;
  const state = await prState(gh, pr);
  const autoRequestValid =
    !(state.integrate_mode === 'auto' && state.integrate_head === pr.head.sha) ||
    (!!state.integrate_actor && (await gh.canManage(state.integrate_actor)));
  const reasons: string[] = [],
    progress: Progress[] = [];
  if (pr.state !== 'open' || pr.merged) reasons.push('PR 已关闭或合并');
  if (pr.draft) {
    reasons.push('PR 仍为草稿');
    progress.push({
      name: '准备审查',
      ready: false,
      detail: '仍为草稿',
      owner: '作者',
      action: '代码准备好后，点击 PR 页面上的 Ready for review，开始正式审查。',
    });
  }
  const invalidTitle = titleProblem(gh, pr);
  if (invalidTitle) reasons.push(invalidTitle);
  progress.push({
    name: '标题规范',
    ready: !invalidTitle,
    detail: invalidTitle ?? '标题符合规范',
    owner: '作者',
  });
  if (pr.mergeable !== true) reasons.push(pr.mergeable === null ? 'GitHub 尚未完成冲突检查' : '存在合并冲突');
  const branchAllowed = ['clean', 'unstable', 'has_hooks'].includes(pr.mergeable_state);
  if (!branchAllowed) reasons.push(`GitHub 合并状态：${pr.mergeable_state}`);
  const github: Progress = {
    name: 'GitHub 合并条件',
    ready: pr.mergeable === true && branchAllowed,
    detail: 'GitHub 允许继续核验 CI 和审查',
  };
  progress.push(github);
  let stack: Awaited<ReturnType<typeof stackFor>> | undefined;
  {
    try {
      stack = await stackFor(gh, pr);
      if (stack.detail) {
        if (stack.blocked) reasons.push(stack.blocked);
        if (stack.waiting.length) reasons.push(`请先合并下层 PR：${stack.waiting.map((n) => '#' + n).join('、')}。`);
        progress.push({
          name: 'Stack 依赖',
          ready: !stack.waiting.length && !stack.blocked,
          detail: [
            stack.detail,
            stack.blocked,
            stack.waiting.length
              ? `等待下层 ${stack.waiting.map((n) => '#' + n).join('、')}`
              : !stack.blocked
                ? '可独立集成'
                : undefined,
          ]
            .filter((text): text is string => !!text)
            .map((text) => text.replace(/[。；]+$/, ''))
            .join('；'),
          owner: stack.owner ?? '等待',
          action: stack.owner === '维护者' ? stack.blocked : undefined,
        });
      }
    } catch (e) {
      if (!(e instanceof Denied)) throw e;
      reasons.push(e.message);
      progress.push({ name: 'Stack 依赖', ready: false, detail: e.message, owner: '等待' });
    }
  }
  const target = stack?.target ?? pr.stack?.base?.ref ?? pr.base.ref;
  const targetStart = reasons.length;
  if (!cfg.merge.allowedBases.includes(target) || cfg.merge.protectedBranches.includes(target))
    reasons.push(
      `目标分支 ${target} 不允许普通集成。普通贡献可使用：${cfg.merge.allowedBases.filter((b) => !cfg.merge.protectedBranches.includes(b) && b !== cfg.release.target).join('、') || '暂无可用分支'}。`,
    );
  if (target === cfg.release.target) reasons.push('发布目标分支必须使用发布流程');
  if (reasons.length > targetStart)
    progress.push({
      name: '目标分支',
      ready: false,
      detail: reasons.slice(targetStart).join('；').replace(/。$/, ''),
      owner: '维护者',
    });
  const files = changedFiles ?? (await filesFor(gh, pr.number));
  // GitHub caps PR files at 3,000. Never treat a capped response as complete.
  if (files.length >= 3000) {
    reasons.push('文件数量达到 GitHub 上限，需要人工处理');
    progress.push({
      name: '变更范围',
      ready: false,
      detail: '文件数量达到 GitHub 上限',
      owner: '维护者',
      action: '拆分变更或人工处理文件清单。',
    });
  }
  const highRisk = isHighRisk(gh, pr, files);
  const assessment = await assessReviews(gh, pr, files, state.metadata.requiredReviews);
  const review = reviewProgress(pr, assessment);
  reasons.push(...review.reasons);
  const ci = await checkProgress(gh, pr.head.sha, cfg.merge.requiredChecks, headSeenAt);
  reasons.push(...ci.reasons);
  progress.push(...ci.progress, review.progress);
  if (ci.missing && headSeenAt !== undefined && Date.now() < headSeenAt + CI_STARTUP_GRACE_MS && pr.state === 'open') {
    gh.ciStartupRefreshes.set(pr.number, { head: pr.head.sha, at: headSeenAt + CI_STARTUP_GRACE_MS });
  } else gh.ciStartupRefreshes.delete(pr.number);
  {
    const commits = await gh.list('GET /repos/{owner}/{repo}/pulls/{pull_number}/commits', { pull_number: pr.number });
    if (commits.length >= 250) {
      reasons.push('提交数量达到 GitHub 的 250 条读取上限');
      progress.push({
        name: '提交信息',
        ready: false,
        detail: '提交数量达到 GitHub 的 250 条读取上限，无法确认完整预览和署名',
        owner: '维护者',
        action: '拆分 PR，或人工核对完整提交清单后处理合并。Piper 不会执行本次集成。',
      });
    }
  }
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    github.detail = '存在合并冲突';
    github.owner = '作者';
    github.action = '将目标分支的最新代码合入当前分支，解决冲突后推送到同一 PR。';
  } else if (pr.mergeable_state === 'behind') {
    github.detail = '当前分支落后于目标分支，需要同步后重新检查';
    github.owner = '作者';
    github.action = '将目标分支的最新代码同步到当前分支并推送，等待新提交的检查和审查。';
  } else if (pr.mergeable === null) {
    github.detail = '等待 GitHub 完成冲突检查后重新核对分支规则';
    github.owner = '等待';
  } else if (!branchAllowed) {
    if (pr.mergeable_state === 'blocked' && (ci.reasons.length || !review.progress.ready))
      github.detail = '已知检查或审查尚未完成，完成后重新核对 GitHub 分支规则';
    else {
      github.detail = `等待满足 GitHub 要求（${pr.mergeable_state}）`;
      github.owner = '维护者';
      github.action = '查看 PR 页面底部的合并区域，按提示补齐分支保护要求。';
    }
  }
  return {
    stack,
    ready: !reasons.length,
    reasons,
    reviewers: assessment.reviewers,
    autoRequestValid,
    highRisk,
    progress,
    review: review.detail,
  };
}
function isHighRisk(gh: GitHub, pr: PR, files: Awaited<ReturnType<typeof filesFor>>) {
  const config = gh.config!;
  const riskLabels = new Set(config.merge.highRiskLabels.map((name) => name.toLowerCase()));
  return (
    changedPaths(files).some((path) => config.merge.highRiskFiles.some((p) => matches(p, path))) ||
    [...pr.labels, ...matchingRules(config, pr, files)].some((label) => riskLabels.has(label.name.toLowerCase()))
  );
}
function stackHint(pr: PR) {
  const hint = pr.stack;
  return hint ? JSON.stringify([hint.id, hint.number, hint.base.ref, hint.base.sha, hint.size, hint.position]) : '';
}
export async function integrate(gh: GitHub, number: number, manualActor: string | null, expected: string) {
  return gh.fresh(async () => {
    await manageStacks(gh);
    return integrateCurrent(gh, number, manualActor, expected);
  });
}
async function integrateCurrent(gh: GitHub, number: number, manualActor: string | null, expected: string) {
  const pr = await getPR(gh, number);
  const automatic = manualActor === null;
  if (automatic && (pr.state !== 'open' || pr.draft || pr.head.sha !== expected)) return false;
  if (pr.merged) {
    const previous = await prState(gh, pr);
    await applyPendingTag(gh, pr, previous);
    gh.commandResult =
      previous.integrate_job === gh.job
        ? integratedMessage(gh, pr)
        : `此 PR 已合并。[查看提交](https://github.com/${gh.repo}/commit/${pr.merge_commit_sha})。`;
    return true;
  }
  if (pr.head.sha !== expected)
    throw new Denied('PR 已更新，旧的集成请求已失效。请完成新提交的检查与审查，再发送 /integrate。');
  const state = await prState(gh, pr);
  const request = automatic ? await automaticIntegration(gh, pr, state) : undefined;
  const actor = request?.actor ?? manualActor;
  if (!actor) return false;
  const policyAuto = request?.policy === true;
  const author = actor.toLowerCase() === pr.user.login.toLowerCase();
  if (!author && !(await gh.canManage(actor)))
    throw new Denied('集成需要 PR 作者或仓库维护者执行。维护者须具有 Piper 协作管理权限和仓库写权限。');
  if (author && state.integrate_mode === 'auto' && !(await gh.canManage(actor)))
    throw new Denied('自动集成需要当前仍有 Piper 协作管理权限和仓库写权限。');
  if (state.merge && (!state.merge.result || ['unknown', 'enqueued'].includes(state.merge.result.status))) {
    await trackMerge(gh, number);
    gh.commandResult ??= mergeFeedback(state.merge);
    return false;
  }
  const key = policyAuto ? `policy:${pr.head.sha}` : (state.integrate_job ?? gh.job);
  if (state.merge?.intent.key === key) {
    gh.commandResult = mergeFeedback(state.merge);
    return false;
  }
  const files = await filesFor(gh, number);
  const result = await gate(gh, pr, false, files, false);
  if (policyAuto && result.highRisk) return false;
  if (!result.ready) {
    if (!automatic)
      gh.commandResult =
        (state.integrate_mode === 'auto' ? '此 PR 将在以下条件满足后自动集成：' : '无法执行 `/integrate`：') +
        '\n' +
        result.reasons.map((x) => `- ${safeText(x)}`).join('\n') +
        (state.integrate_mode === 'auto'
          ? '\n\n新提交会使本次请求失效；可用 `/integrate manual` 或 `/integrate cancel` 取消。'
          : '\n\n条件满足后请重新发送 `/integrate`；如需等待当前提交自动集成，可由有 Piper 协作管理权限及仓库写权限的维护者使用 `/integrate auto`。');
    return false;
  }
  const commits = await gh.list('GET /repos/{owner}/{repo}/pulls/{pull_number}/commits', { pull_number: number });
  if (commits.length >= 250)
    throw new Denied(
      '提交数量达到 GitHub 的 250 条读取上限，无法确认完整署名。请维护者拆分 PR 或人工核对完整提交清单后处理合并。',
    );
  const authors = commits.filter((c) => c.commit.author).map((c) => ({ ...c.commit.author, login: c.author?.login }));
  const metadata = state.metadata;
  const message = commitMessage(pr, metadata, result.reviewers, authors);
  const snapshot = result.stack ?? (await stackFor(gh, pr));
  const merged = await submitMerge(
    gh,
    number,
    {
      key,
      actor,
      replyJob: policyAuto ? null : (state.integrate_job ?? gh.job),
      at: Date.now(),
      target: snapshot.target,
      snapshot: snapshot.fingerprint,
      options: { sha: expected, merge_method: 'squash', merge_action: 'direct_merge', bypass_rules: false, ...message },
    },
    async () => {
      const current = await getPR(gh, number);
      if (current.head.sha !== expected)
        throw new Denied('Head changed during integration；请完成新提交的 CI 和审查后重新发送 /integrate。');
      if (current.base.ref !== pr.base.ref)
        throw new Denied('Target branch changed during integration；请重新核实目标分支。');
      if (current.title !== pr.title || titleProblem(gh, current))
        throw new Retryable('PR title changed during integration');
      const latest = await stackFor(gh, current);
      if (latest.fingerprint !== snapshot.fingerprint || latest.waiting.length || latest.blocked)
        throw new Denied('Stack暂停：HEAD、Base 或依赖已变化');
      await gh.verifyConfig();
      const latestState = await prState(gh, current);
      if (latestState.integrate_job !== state.integrate_job || latestState.integration !== state.integration)
        throw new Retryable('Integration request changed during integration');
      const review = await assessReviews(gh, current, files, latestState.metadata.requiredReviews);
      if (
        reviewProgress(current, review).reasons.length ||
        JSON.stringify(review.reviewers) !== JSON.stringify(result.reviewers)
      )
        throw new Retryable('Review requirements changed during integration');
      if ((automatic || state.integrate_mode === 'auto' || !author) && !(await gh.canManage(actor)))
        throw new Denied('集成需要 PR 作者或仓库维护者执行。维护者须具有 Piper 协作管理权限和仓库写权限。');
      const final = await getPR(gh, number);
      if (stackHint(final) !== stackHint(current)) throw new Retryable('Stack changed during integration');
      if (
        final.head.sha !== expected ||
        final.base.ref !== pr.base.ref ||
        final.base.sha !== pr.base.sha ||
        final.state !== 'open' ||
        final.draft ||
        final.merged ||
        final.mergeable !== true ||
        !['clean', 'unstable', 'has_hooks'].includes(final.mergeable_state)
      )
        throw new Retryable('PR changed during integration');
      if (final.title !== pr.title || titleProblem(gh, final))
        throw new Retryable('PR title changed during integration');
      if (policyAuto && isHighRisk(gh, final, files)) throw new Retryable('PR risk changed during integration');
    },
  );
  if (merged && metadata.tag) await applyPendingTag(gh, await getPR(gh, number), state);
  return merged;
}
async function applyPendingTag(gh: GitHub, pr: PR, { metadata }: PRState) {
  const { tag, tagActor } = metadata;
  if (!tag || !tagActor) return;
  await gh.fresh(async () => {
    await gh.verifyConfig();
    if (await gh.canManage(tagActor)) await tagPR(gh, pr, tag);
  });
}
export async function tagPR(gh: GitHub, pr: PR, tag: string) {
  if (!pr.merged || !pr.merge_commit_sha) throw new Denied('只能给已合并 PR 创建 Tag');
  // Production version tags belong exclusively to the production deployment workflow.
  if (
    /^(?:v\d|release-)/.test(tag) ||
    !/^[a-zA-Z][\w.-]{0,79}$/.test(tag) ||
    tag.endsWith('.lock') ||
    tag.includes('..')
  )
    throw new Denied('普通 Tag 不得使用版本号，且必须是安全的单段名称');
  return gh.write(
    `tag:${tag}:${pr.merge_commit_sha}`,
    'POST /repos/{owner}/{repo}/git/refs',
    { ref: `refs/tags/${tag}`, sha: pr.merge_commit_sha },
    async () => {
      try {
        const ref = await gh.read('GET /repos/{owner}/{repo}/git/ref/{ref}', { ref: `tags/${tag}` });
        if (ref.object.sha !== pr.merge_commit_sha)
          throw new Denied(`Tag ${tag} 已指向其他提交，拒绝覆盖。请使用其他普通 Tag 名称，或由维护者核对现有标签。`);
        return ref;
      } catch (e) {
        if (typeof e === 'object' && e && 'status' in e && e.status === 404) return undefined;
        throw e;
      }
    },
  );
}
export async function welcome(
  gh: GitHub,
  number: number,
  user: { login: string; type: string },
  kind: 'issue' | 'pr' | 'merged',
) {
  if (kind !== 'issue' || user.type === 'Bot' || !gh.config!.welcome.issue) return;
  const login = user.login.toLowerCase();
  const history = await gh.list('GET /repos/{owner}/{repo}/issues', {
    creator: user.login,
    state: 'all',
    sort: 'created',
    direction: 'asc',
  });
  const previous = history.filter((i) => i.number !== number && !i.pull_request);
  if (previous.some((i) => i.number < number)) return;
  const message = safeText(gh.config!.welcome[kind]);
  await gh.comment(
    number,
    `welcome:${kind}:${login}`,
    addressUser(user, `${message}\n\n[参与指南](${gh.config!.welcome.guide})`),
  );
}
async function finishPR(gh: GitHub, pr: PR, state: PRState) {
  if (pr.merged) await applyPendingTag(gh, pr, state);
  await summarize(gh, pr, await prState(gh, pr));
}
export async function refreshPRStatus(gh: GitHub, number: number) {
  const pr = await getPR(gh, number),
    state = await prState(gh, pr);
  if (pr.state !== 'open') {
    await finishPR(gh, pr, state);
    return;
  }
  await summarize(
    gh,
    pr,
    state,
    await gate(gh, pr, gh.config!.release.enabled && pr.base.ref === gh.config!.release.target),
  );
}
export async function notifyPR(gh: GitHub, number: number) {
  const pr = await getPR(gh, number),
    state = await prState(gh, pr);
  const releasePR = gh.config!.release.enabled && pr.base.ref === gh.config!.release.target;
  await integrationNotice(gh, pr, state, pr.state === 'open' ? await gate(gh, pr, releasePR) : undefined);
}
async function renderPR(
  gh: GitHub,
  pr: PR,
  state: PRState,
  result?: Gate,
  files?: Awaited<ReturnType<typeof filesFor>>,
) {
  const more = await syncLabels(gh, pr, state, files ?? (await filesFor(gh, pr.number)), result);
  const current = await getPR(gh, pr.number);
  if (
    current.head.sha !== pr.head.sha ||
    current.base.sha !== pr.base.sha ||
    current.base.ref !== pr.base.ref ||
    current.title !== pr.title ||
    current.draft !== pr.draft ||
    current.state !== pr.state ||
    current.merged !== pr.merged
  )
    throw new Retryable('PR changed during status refresh');
  await summarize(gh, current, state, result);
  await integrationNotice(gh, current, state, result);
  return more;
}
export async function refreshPR(gh: GitHub, number: number, track = true) {
  if (track) await trackMerge(gh, number);
  const pr = await getPR(gh, number),
    state = await prState(gh, pr),
    files = await filesFor(gh, number);
  if (pr.merged) await applyPendingTag(gh, pr, state);
  const result =
    pr.state === 'open'
      ? await gate(gh, pr, gh.config!.release.enabled && pr.base.ref === gh.config!.release.target, files)
      : undefined;
  return renderPR(gh, pr, state, result, files);
}
async function automaticIntegration(gh: GitHub, pr: PR, state: PRState) {
  if (
    state.integrate_mode === 'auto' &&
    state.integrate_head === pr.head.sha &&
    state.integrate_actor &&
    (await gh.canManage(state.integrate_actor))
  )
    return { actor: state.integrate_actor, policy: false };
  if (gh.config!.merge.auto && (await gh.canManage(pr.user.login))) return { actor: pr.user.login, policy: true };
}

export async function reconcilePR(
  gh: GitHub,
  number: number,
  renderAll = false,
  deferIntegration?: (head: string) => Promise<void>,
): Promise<boolean> {
  await trackMerge(gh, number);
  await manageStacks(gh);
  let pr = await getPR(gh, number);
  await gh.ensureStatus(number);
  if (pr.state !== 'open') {
    if (renderAll) return refreshPR(gh, number);
    await finishPR(gh, pr, await prState(gh, pr));
    return false;
  }
  const filesHead = pr.head.sha,
    filesBase = pr.base.sha;
  const files = await filesFor(gh, number);
  if (!(await releasePlan(gh, pr))) {
    await rotate(gh, pr, files);
    pr = await getPR(gh, number);
    if (pr.head.sha !== filesHead || pr.base.sha !== filesBase)
      throw new Retryable('PR changed during review reconciliation');
    await assign(gh, pr, files);
  }
  pr = await getPR(gh, number);
  const state = await prState(gh, pr);
  if (pr.state !== 'open') {
    if (renderAll) return refreshPR(gh, number);
    await finishPR(gh, pr, state);
    return false;
  }
  const releasePR = gh.config!.release.enabled && pr.base.ref === gh.config!.release.target;
  const result = await gate(
    gh,
    pr,
    releasePR,
    pr.head.sha === filesHead && pr.base.sha === filesBase ? files : undefined,
  );
  const request = !releasePR && result.ready ? await automaticIntegration(gh, pr, state) : undefined;
  if (request && (!request.policy || !result.highRisk)) {
    if (deferIntegration) {
      await deferIntegration(pr.head.sha);
      return false;
    }
    if (!renderAll) await summarize(gh, pr, state, result);
    const merged = await integrate(gh, number, null, pr.head.sha);
    return renderAll ? refreshPR(gh, number) : merged;
  }
  if (renderAll)
    return renderPR(gh, pr, state, result, pr.head.sha === filesHead && pr.base.sha === filesBase ? files : undefined);
  await summarize(gh, pr, state, result);
  return false;
}

export async function refreshLabels(gh: GitHub, number: number) {
  const pr = await getPR(gh, number),
    state = await prState(gh, pr),
    files = await filesFor(gh, number);
  const result =
    pr.state === 'open'
      ? await gate(gh, pr, gh.config!.release.enabled && pr.base.ref === gh.config!.release.target, files)
      : undefined;
  return syncLabels(gh, pr, state, files, result);
}
