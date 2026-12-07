import { allowed } from './config';
import { commandResult, executeCommand, parseCommand } from './commands';
import { GitHub, appApi, installationApi, stopped, type Requester } from './github';
import { getPR } from './pr-data';
import { integrate, reconcilePR, refreshPR, welcome } from './pulls';
import { listReleases, requestRelease, syncRelease } from './releases';
import { Denied, names, sha256, type Env, type Job, type PR } from './types';
import { addressUser } from './mentions';
import { releasePlan } from './release-policy';
import { trackMerge } from './merging';

export async function installationFor(env: Env, repo: string, api = appApi(env)): Promise<number> {
  if (!allowed(env, repo)) throw new Denied('Repository outside allowlist');
  const [owner, name] = repo.split('/');
  const response = await api.request('GET /repos/{owner}/{repo}/installation', {
    owner,
    repo: name,
    request: { timeout: 20000 },
  });
  if (!Number.isSafeInteger(response.data.id) || response.data.id <= 0) throw new Denied('Invalid installation ID');
  return response.data.id;
}
function affectedPR(pr: PR, job: Job, repo: string, stackEnabled = false) {
  if (job.configChanged) return true;
  if (job.stackChanged && stackEnabled) return true;
  if (job.head && !job.baseChanged) return pr.head.sha === job.head;
  if (job.branch) {
    if (job.baseChanged && pr.base.ref === job.branch) return true;
    return (
      pr.head.sha === job.head ||
      (pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase() && pr.head.ref === job.branch)
    );
  }
  return !job.head || pr.head.sha === job.head;
}
async function dispatch(gh: GitHub, job: Job) {
  const refresh = () =>
    gh.env.TASKS.send({
      id: job.id + ':status',
      repo: gh.repo,
      installation: job.installation,
      kind: 'status',
      number: job.number,
      time: new Date().toISOString(),
    } satisfies Job);
  if (job.kind === 'command') {
    const current = await gh.read('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', {
      comment_id: job.commentId,
    });
    if (
      current.user?.type !== 'User' ||
      current.user.login !== job.actor ||
      (await sha256(current.body)) !== job.bodyHash ||
      current.issue_url.toLowerCase() !==
        ('https://api.github.com/repos/' + gh.repo + '/issues/' + job.number).toLowerCase()
    )
      throw new Denied('命令评论身份、正文或归属已改变');
    gh.actor = current.user.login;
    gh.commandOrder = current.id;
    const completed = await gh.getRecord(job.number!, 'command-done:' + job.id);
    const command = parseCommand(current.body);
    if (!command) return;
    gh.commandName = command.name;
    // Only a verified PR command can enqueue this phase. executeCommand still reads the live PR.
    const isPR =
      job.phase === 'integrate' ||
      !!(await gh.read('GET /repos/{owner}/{repo}/issues/{issue_number}', { issue_number: job.number })).pull_request;
    if (!completed) {
      if (isPR) await gh.ensureStatus(job.number!);
      const deferIntegration =
        !gh.dryRun &&
        gh.config!.stack.enabled &&
        command.name === 'integrate' &&
        ['', 'auto'].includes(command.args) &&
        job.phase !== 'integrate';
      gh.commandReceiptPending = true;
      await executeCommand(
        gh,
        job.number!,
        current.user.login,
        command,
        isPR,
        deferIntegration,
        job.phase === 'integrate',
      );
      if (deferIntegration) {
        // Registration and Stack validation need separate invocation budgets. Keep
        // the verified command identity so redelivery and the continuation dedupe.
        await gh.env.TASKS.send({ ...job, phase: 'integrate' } satisfies Job);
        return;
      }
      await gh.record(
        job.number!,
        'command-done:' + job.id,
        { commentId: current.id, bodyHash: job.bodyHash, actor: current.user.login },
        addressUser(current.user, gh.commandResult ?? commandResult(command)),
      );
    }
    // Enqueue after the receipt, including on retry after a lost Queue acknowledgement.
    if (
      !gh.dryRun &&
      isPR &&
      command.name !== 'help' &&
      !(command.name === 'release' && command.args === 'status') &&
      !(command.name === 'reviewers' && !command.args)
    )
      await refresh();
  } else if (job.kind === 'merge-poll') {
    await trackMerge(gh, job.number!, job.failures ?? 0);
    await refreshPR(gh, job.number!, false);
  } else if (job.kind === 'welcome') {
    const issue = await gh.read('GET /repos/{owner}/{repo}/issues/{issue_number}', { issue_number: job.number });
    if (!issue.pull_request) await welcome(gh, job.number!, issue.user, 'issue');
  } else if (job.kind === 'reconcile' && job.phase === 'integrate') {
    // Re-read the request and gates without repeating reviewer assignment and rendering.
    if (job.head) await integrate(gh, job.number!, null, job.head);
    if (!gh.dryRun) await refresh();
  } else if (['reconcile', 'status', 'labels', 'notice'].includes(job.kind)) {
    const deferIntegration =
      !gh.dryRun && gh.config!.stack.enabled
        ? async (head: string) => {
            await gh.env.TASKS.send({ ...job, head, phase: 'integrate', checkName: undefined } satisfies Job);
          }
        : undefined;
    const more =
      job.kind === 'reconcile'
        ? await reconcilePR(gh, job.number!, true, deferIntegration)
        : await refreshPR(gh, job.number!);
    if (more && !gh.dryRun) await refresh();
    if (gh.config!.release.enabled) {
      const pr = await getPR(gh, job.number!);
      if (pr.user.login === gh.env.BOT_LOGIN && pr.user.type === 'Bot' && (await releasePlan(gh, pr))) {
        await gh.env.TASKS.send({
          id: job.id + ':release',
          repo: gh.repo,
          installation: job.installation,
          kind: 'release',
          time: job.time,
          syncOnly: true,
        });
      }
    }
    if (job.stackChanged && gh.config!.stack.enabled)
      await gh.env.TASKS.send({
        id: job.id + ':stack-scan',
        repo: gh.repo,
        installation: job.installation,
        kind: 'scan',
        time: job.time,
        syncOnly: true,
        stackChanged: true,
      } satisfies Job);
  } else if (job.kind === 'release') {
    if (!gh.config!.release.enabled) return;
    if (job.releaseRunId) await requestRelease(gh, job.releaseRunId);
    for (const release of await listReleases(gh, true)) if (release.state === 'waiting') await syncRelease(gh, release);
  } else if (job.kind === 'scan') {
    const open = await gh.list<PR>('GET /repos/{owner}/{repo}/pulls', { state: 'open' });
    // Poll recent closed PRs as a fallback for a lost merged webhook (tags/welcome).
    const closed: PR[] = [];
    const cutoff = job.closedSince ? Date.parse(job.closedSince) : Date.parse(job.time) - 30 * 86400000;
    for (let page = 1; job.includeClosed && page <= 100; page++) {
      const batch = await gh.read<any[]>('GET /repos/{owner}/{repo}/pulls', {
        state: 'closed',
        sort: 'updated',
        direction: 'desc',
        per_page: 100,
        page,
      });
      closed.push(...batch.filter((p) => Date.parse(p.updated_at) >= cutoff));
      if (batch.length < 100 || batch.some((p) => Date.parse(p.updated_at) < cutoff)) break;
      if (page === 100) throw new Denied('Recent PR scan limit exceeded');
    }
    const affected = [...open, ...closed].filter((pr) => affectedPR(pr, job, gh.repo, gh.config!.stack.enabled));
    for (const pr of affected)
      await gh.env.TASKS.send({
        id: job.id + ':pr:' + pr.number,
        repo: gh.repo,
        installation: job.installation,
        kind: 'reconcile',
        number: pr.number,
        time: job.time,
      });
    const release = gh.config!.release;
    const deployment =
      (!job.workflow || job.workflow === release.deploymentWorkflow) &&
      (!job.branch || job.branch === release.target || job.branch === release.source);
    if (release.enabled && (!job.syncOnly || deployment))
      await gh.env.TASKS.send({
        id: job.id + ':release',
        repo: gh.repo,
        installation: job.installation,
        kind: 'release',
        time: job.time,
        syncOnly: true,
      });
  }
}
export async function processJob(env: Env, job: Job, api?: Requester): Promise<'ack' | 'retry'> {
  let gh: GitHub | undefined;
  try {
    if (!allowed(env, job.repo) || !Number.isSafeInteger(job.installation) || job.installation <= 0)
      throw new Denied('Invalid repository or installation');
    if (stopped(env, job.repo)) return 'retry';
    // Cron allowlists are lowercased; render the same links for webhook jobs.
    gh = new GitHub(env, job.repo.toLowerCase(), job.id, api ?? installationApi(env, job.installation));
    gh.useReadCache();
    const configSource = await gh.loadConfig();
    if (!gh.config!.enabled) {
      gh.audit('job', 'disabled');
      return 'ack';
    }
    if (
      job.checkName &&
      !gh.config!.merge.requiredChecks.includes(job.checkName) &&
      !gh.config!.release.requiredChecks.includes(job.checkName)
    ) {
      gh.audit('job', 'irrelevant-check');
      return 'ack';
    }
    gh.audit('configuration', 'loaded', {
      ...configSource,
      defaultsHash: await sha256(env.ORG_DEFAULTS),
    });
    await dispatch(gh, job);
    if (!gh.dryRun)
      for (const [number, phase] of gh.stackRefreshes)
        await env.TASKS.send(
          {
            id: 'stack-sync:' + phase,
            repo: gh.repo,
            installation: job.installation,
            kind: 'reconcile',
            number,
            time: new Date(Date.now() + 5000).toISOString(),
          },
          { delaySeconds: 5 },
        );
    if (!gh.dryRun)
      for (const [number, failures] of gh.mergePolls) {
        const delaySeconds = Math.min(900, 30 * 2 ** failures);
        await env.TASKS.send(
          {
            id: 'merge-poll:' + crypto.randomUUID(),
            repo: gh.repo,
            installation: job.installation,
            kind: 'merge-poll',
            number,
            failures,
            time: new Date(Date.now() + delaySeconds * 1000).toISOString(),
          },
          { delaySeconds },
        );
      }
    if (!gh.dryRun)
      for (const [number, retry] of gh.ciStartupRefreshes) {
        const key = 'ci-startup-queued:' + retry.head;
        if (await gh.getRecord(number, key)) continue;
        // Send before recording the receipt: a lost acknowledgement may duplicate a harmless refresh,
        // but a failed send must never leave a receipt that suppresses the retry.
        await env.TASKS.send(
          {
            id: `ci-startup:${gh.repo}:${number}:${retry.head}`,
            repo: gh.repo,
            installation: job.installation,
            kind: 'status',
            number,
            head: retry.head,
            time: new Date(retry.at).toISOString(),
          },
          { delaySeconds: Math.max(0, Math.ceil((retry.at - Date.now()) / 1000)) },
        );
        await gh.record(number, key, { at: retry.at });
      }
    gh.audit('job', 'completed', { requests: gh.requests });
    return 'ack';
  } catch (e) {
    const denied = e instanceof Denied;
    const message = e instanceof Error ? e.message.slice(0, 1000) : 'Unknown failure';
    gh?.audit('job', denied ? 'denied' : 'retry', { message });
    if (denied && gh?.config?.enabled && job.kind === 'command' && gh.actor !== 'piper') {
      try {
        await gh.reply(
          job.number!,
          `无法执行${gh.commandName ? ` \`/${gh.commandName}\`` : '命令'}：` + message.replace(/@/g, '@\u200b'),
          gh.actor,
        );
      } catch {
        return 'retry';
      }
    }
    return denied ? 'ack' : 'retry';
  }
}
export async function tick(env: Env, date: Date, api?: Requester) {
  if (env.EMERGENCY_STOP === 'true') return;
  const failures: unknown[] = [];
  for (const repo of names(env.ALLOWED_REPOSITORIES)) {
    if (!allowed(env, repo) || stopped(env, repo)) continue;
    try {
      const installation = await installationFor(env, repo, api);
      if (date.getUTCMinutes() !== 0) {
        await env.TASKS.send({
          id: 'release-tick:' + repo + ':' + Math.floor(date.getTime() / 300000),
          repo,
          installation,
          kind: 'release',
          time: date.toISOString(),
          syncOnly: true,
        });
        continue;
      }
      const full = date.getUTCHours() === 0;
      await env.TASKS.send({
        id: 'cron:' + repo + ':' + Math.floor(date.getTime() / 3600000),
        repo,
        installation,
        kind: 'scan',
        time: date.toISOString(),
        includeClosed: true,
        ...(full ? {} : { closedSince: new Date(date.getTime() - 3600000).toISOString() }),
      });
    } catch (e) {
      failures.push(e);
      console.error(JSON.stringify({ service: 'piper', event: 'cron-repo-failed', repo }));
    }
  }
  if (failures.length) throw new Error('Some repositories could not be scanned; see cron-repo-failed logs');
}
