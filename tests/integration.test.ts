import { describe, expect, it, vi } from 'vitest';
import worker, { app } from '../src/index';
import { processJob, tick } from '../src/worker';
import { welcome } from '../src/pulls';
import { assign, rotate } from '../src/reviews';
import { GitHub } from '../src/github';
import { sha256, type Env, type Job } from '../src/types';
import { fixture, FakeGitHub, repo, testEnv } from './fixtures';
import { prepareRelease, publishRelease, syncRelease } from '../src/releases';

async function webhook(
  body: string,
  e = testEnv(),
  event = 'pull_request',
  signature?: string,
  delivery = 'delivery-123456',
) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(e.WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig =
    'sha256=' +
    [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))]
      .map((x) => x.toString(16).padStart(2, '0'))
      .join('');
  return app.request(
    '/webhooks/github',
    {
      method: 'POST',
      headers: { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': signature ?? sig },
      body,
    },
    e,
  );
}
const event = () => ({
  action: 'opened',
  installation: { id: 1 },
  repository: { full_name: repo },
  sender: { login: 'alice', type: 'User' },
  pull_request: { number: 1, user: { login: 'alice', type: 'User' } },
});
const jobs = (e: Env): Job[] => (e.TASKS.send as any).mock.calls.map((x: any[]) => x[0]);
const fresh = (gh: GitHub, api: FakeGitHub) => {
  const next = new GitHub(gh.env, gh.repo, gh.job, api);
  next.config = gh.config;
  next.commandOrder = gh.commandOrder;
  return next;
};

describe('database-free webhook and Queue ingress', () => {
  it('ignores Piper description/label/review echoes and incomplete workflow notifications, preserving human changes', async () => {
    for (const action of ['edited', 'labeled', 'unlabeled', 'review_requested', 'review_request_removed']) {
      const e = testEnv();
      const payload = { ...event(), action, sender: { login: e.BOT_LOGIN, type: 'Bot' } };
      expect((await webhook(JSON.stringify(payload), e)).status).toBe(202);
      expect(jobs(e)).toHaveLength(0);
      payload.sender = { login: 'alice', type: 'User' };
      expect((await webhook(JSON.stringify(payload), e)).status).toBe(202);
      expect(jobs(e)).toHaveLength(1);
    }
    const e = testEnv();
    await webhook(JSON.stringify({ ...event(), action: 'in_progress' }), e, 'workflow_run');
    expect(jobs(e)).toHaveLength(0);
    await webhook(
      JSON.stringify({ ...event(), action: 'completed', workflow_run: { pull_requests: [{ number: 1 }] } }),
      e,
      'workflow_run',
    );
    expect(jobs(e)).toHaveLength(1);
  });
  it('converges title edits, labels and the merge gate without invalidating the current approval', async () => {
    const { env, api } = await fixture();
    api.config += 'labels:\n  - {name: bug, titleTypes: [fix]}\n  - {name: refactor, titleTypes: [refactor]}\n';
    const edit = async (title: string, previous: string) => {
      api.pr.title = title;
      expect(
        (await webhook(JSON.stringify({ ...event(), action: 'edited', changes: { title: { from: previous } } }), env))
          .status,
      ).toBe(202);
      expect(await processJob(env, jobs(env).at(-1)!, api)).toBe('ack');
    };
    await edit('[fix] repair booking', 'Initial title');
    expect(api.pr.labels.map((l) => l.name)).toEqual(expect.arrayContaining(['bug', 'ready']));
    const approval = structuredClone(api.reviews);
    await edit('fix: repair booking', '[fix] repair booking');
    expect(api.pr.body).toContain('标题格式应为');
    expect(api.pr.body).toContain('当前提交已获 1/1 位审查者批准');
    expect(api.pr.labels.map((l) => l.name)).toEqual(['rfr']);
    const commentCount = api.comments.length;
    expect(await processJob(env, jobs(env).at(-1)!, api)).toBe('ack');
    expect(api.comments).toHaveLength(commentCount);
    await edit('[refactor] repair booking', 'fix: repair booking');
    expect(api.pr.body).toContain('标题规范：标题符合规范');
    expect(api.pr.body).toContain('当前提交已获 1/1 位审查者批准');
    expect(api.pr.labels.map((l) => l.name).sort()).toEqual(['ready', 'refactor']);
    expect(api.reviews).toEqual(approval);
    expect(api.pr.head.sha).toBe('abc123');
    expect(api.comments).toHaveLength(commentCount);
    expect(api.writes().filter((c) => c.route.includes('/pulls/') && c.args.title !== undefined)).toHaveLength(0);
  });
  it('still handles other Bot edits and Piper PR lifecycle events', async () => {
    const e = testEnv();
    await webhook(JSON.stringify({ ...event(), action: 'edited', sender: { login: 'other[bot]', type: 'Bot' } }), e);
    for (const action of ['opened', 'closed', 'reopened', 'synchronize']) {
      await webhook(JSON.stringify({ ...event(), action, sender: { login: e.BOT_LOGIN, type: 'Bot' } }), e);
    }
    expect(jobs(e)).toHaveLength(5);
    expect(jobs(e).every((j) => j.kind === 'reconcile' && j.number === 1)).toBe(true);
  });
  it('skips unrelated CI jobs after loading the repository configuration', async () => {
    const e = testEnv(),
      api = new FakeGitHub();
    await webhook(
      JSON.stringify({
        ...event(),
        action: 'completed',
        check_run: { name: 'optional-check', pull_requests: [{ number: 1 }] },
      }),
      e,
      'check_run',
    );
    expect(await processJob(e, jobs(e)[0]!, api)).toBe('ack');
    expect(api.writes()).toHaveLength(0);
    expect(jobs(e)).toHaveLength(1);
  });
  it('targets CI notifications at every related PR without scanning unrelated or closed PRs', async () => {
    const e = testEnv();
    const payload = {
      ...event(),
      action: 'completed',
      check_run: { pull_requests: [{ number: 1 }, { number: 2 }, { number: 1 }] },
    };
    expect((await webhook(JSON.stringify(payload), e, 'check_run')).status).toBe(202);
    expect(jobs(e).map((j) => [j.kind, j.number])).toEqual([
      ['reconcile', 1],
      ['reconcile', 2],
    ]);
    const other = testEnv(),
      api = new FakeGitHub();
    api.pr.state = 'closed';
    const job: Job = {
      id: 'ci-without-related-pr',
      repo,
      installation: 1,
      kind: 'scan',
      time: new Date().toISOString(),
    };
    await processJob(other, job, api);
    expect(jobs(other).some((j) => j.kind === 'reconcile')).toBe(false);
    await processJob(other, { ...job, id: 'recovery', includeClosed: true }, api);
    expect(jobs(other).some((j) => j.kind === 'reconcile' && j.number === 1)).toBe(true);
  });
  it('rejects invalid signatures before enqueue', async () => {
    const e = testEnv();
    expect((await webhook(JSON.stringify(event()), e, 'pull_request', 'sha256=' + '0'.repeat(64))).status).toBe(401);
    expect(jobs(e)).toHaveLength(0);
  });
  it('sends compact jobs and reconciles duplicate deliveries after a cold start', async () => {
    const e = testEnv(),
      api = new FakeGitHub();
    api.config += 'labels:\n  - name: bug\n    titleTypes: [fix]';
    const payload = JSON.stringify({ ...event(), largeUnusedField: 'x'.repeat(200000) });
    expect((await webhook(payload, e)).status).toBe(202);
    expect((await webhook(payload, e, 'pull_request', undefined, 'other-delivery-1234')).status).toBe(202);
    expect(JSON.stringify(jobs(e)[0]).length).toBeLessThan(1024);
    expect(jobs(e)[0]?.id).toBe(jobs(e)[1]?.id);
    await processJob(e, jobs(e)[0]!, api);
    const count = api.writes().length;
    await processJob(e, jobs(e)[1]!, api);
    expect(api.writes()).toHaveLength(count);
    expect(api.pr.labels).toContainEqual({ name: 'bug' });
    expect(jobs(e).map((j) => j.kind)).toEqual(['reconcile', 'reconcile']);
  });
  it('returns failure if Queue send fails; GitHub redelivery supplies recovery', async () => {
    const e = testEnv();
    (e.TASKS.send as any).mockRejectedValueOnce(new Error('queue offline'));
    expect((await webhook(JSON.stringify(event()), e)).status).toBe(500);
    expect((await webhook(JSON.stringify(event()), e)).status).toBe(202);
    expect(jobs(e)).toHaveLength(2);
  });
  it('does not enqueue Bot comment feedback loops', async () => {
    const e = testEnv();
    const data = {
      ...event(),
      action: 'created',
      issue: { number: 1 },
      comment: { id: 10, body: '/help', user: { login: 'piper[bot]', type: 'Bot' } },
    };
    expect((await webhook(JSON.stringify(data), e, 'issue_comment')).status).toBe(202);
    expect(jobs(e)).toHaveLength(0);
  });
  it('ignores tag feedback, carries CI scope and distinguishes configuration pushes', async () => {
    const e = testEnv(),
      sha = 'a'.repeat(40);
    expect((await webhook(JSON.stringify({ ...event(), ref: 'refs/tags/v1.0.0', after: sha }), e, 'push')).status).toBe(
      202,
    );
    expect(jobs(e)).toHaveLength(0);
    await webhook(
      JSON.stringify({
        ...event(),
        action: 'completed',
        workflow_run: { path: '.github/workflows/ci.yml@refs/heads/dev', head_sha: sha, head_branch: 'dev' },
      }),
      e,
      'workflow_run',
    );
    expect(jobs(e)[0]).toMatchObject({ head: sha, branch: 'dev', workflow: 'ci.yml', syncOnly: true });
    expect(jobs(e)[0]?.baseChanged).toBeUndefined();
    await webhook(
      JSON.stringify({
        ...event(),
        repository: { full_name: repo, default_branch: 'dev' },
        ref: 'refs/heads/dev',
        after: sha,
        commits: [{ modified: ['.piper.yml'] }],
      }),
      e,
      'push',
    );
    expect(jobs(e)[1]).toMatchObject({ baseChanged: true, configChanged: true });
  });
  it('queues branch creation, deletion and deleted pushes for Stack recovery, while ignoring tags', async () => {
    const e = testEnv();
    for (const kind of ['create', 'delete']) {
      await webhook(JSON.stringify({ ...event(), ref_type: 'tag', ref: 'v1' }), e, kind);
      await webhook(JSON.stringify({ ...event(), ref_type: 'branch', ref: 'feat/lower' }), e, kind);
    }
    await webhook(
      JSON.stringify({ ...event(), ref: 'refs/heads/feat/lower', deleted: true, after: '0'.repeat(40) }),
      e,
      'push',
    );
    expect(jobs(e)).toHaveLength(3);
    expect(
      jobs(e).every((j) => j.kind === 'scan' && j.stackChanged && j.baseChanged && j.branch === 'feat/lower'),
    ).toBe(true);
  });
  it('marks repository-changing commands for coordination without coalescing their identities', async () => {
    const e = testEnv();
    for (const [id, body] of [
      [1, '/summary Change'],
      [2, '/release prepare'],
      [3, '/backport maintenance'],
      [4, '/tag candidate'],
      [5, '/integrate'],
    ] as const) {
      await webhook(
        JSON.stringify({
          ...event(),
          action: 'created',
          issue: { number: 1 },
          comment: { id, body, user: { login: 'alice', type: 'User' } },
        }),
        e,
        'issue_comment',
      );
    }
    expect(jobs(e).map((j) => j.repository)).toEqual([false, true, true, true, true]);
    expect(new Set(jobs(e).map((j) => j.id)).size).toBe(5);
  });
  it('rejects oversized command text as a client error without enqueueing', async () => {
    const e = testEnv();
    const data = {
      ...event(),
      action: 'created',
      issue: { number: 1 },
      comment: { id: 10, body: '/summary ' + 'x'.repeat(10000), user: { login: 'alice', type: 'User' } },
    };
    expect((await webhook(JSON.stringify(data), e, 'issue_comment')).status).toBe(400);
    expect(jobs(e)).toHaveLength(0);
  });
  it('discovers installations from the allowlist and scans existing PRs without registration', async () => {
    const e = testEnv(),
      api = new FakeGitHub();
    await tick(e, new Date('2026-11-16T00:00:00Z'), api);
    expect(jobs(e)[0]).toMatchObject({ repo: repo.toLowerCase(), installation: 1, kind: 'scan' });
    await processJob(e, jobs(e)[0]!, api);
    expect(jobs(e).some((j) => j.kind === 'reconcile' && j.number === 1)).toBe(true);
  });
  it('retries transient failures using Queue attempts, with no in-memory job database', async () => {
    const e = testEnv(),
      api = new FakeGitHub(),
      job: Job = { id: 'retry', repo, installation: 1, kind: 'reconcile', number: 1, time: new Date().toISOString() };
    api.extra = async () => {
      throw new Error('offline');
    };
    expect(await processJob(e, job, api)).toBe('retry');
    api.extra = undefined;
    expect(await processJob(e, job, api)).toBe('ack');
    e.EMERGENCY_STOP = 'true';
    const message = { body: job, attempts: 3, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ messages: [message] } as unknown as MessageBatch<Job>, e);
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 240 });
    expect(message.ack).not.toHaveBeenCalled();
  });
  it('re-reads current command body and rejects edited commands', async () => {
    const e = testEnv(),
      api = new FakeGitHub();
    api.comments = [
      {
        id: 99,
        issue_number: 1,
        body: '/label add exploit',
        user: { login: 'alice', type: 'User' },
        issue_url: `https://api.github.com/repos/${repo}/issues/1`,
      },
    ];
    const job: Job = {
      id: 'command-test',
      repo,
      installation: 1,
      kind: 'command',
      number: 1,
      commentId: 99,
      actor: 'alice',
      bodyHash: await sha256('/integrate'),
      time: new Date().toISOString(),
    };
    expect(await processJob(e, job, api)).toBe('ack');
    expect(api.writes()).toHaveLength(0);
    expect(api.calls.find((x) => x.route.includes('/contents/'))?.args.ref).toBe('refs/heads/main');
  });
  it('command receipts stop replays after labels are changed by humans', async () => {
    const e = testEnv(),
      api = new FakeGitHub(),
      body = '/label add bug';
    api.comments = [
      {
        id: 99,
        issue_number: 1,
        created_at: new Date().toISOString(),
        body,
        user: { login: 'alice', type: 'User' },
        issue_url: `https://api.github.com/repos/${repo}/issues/1`,
      },
    ];
    const job: Job = {
      id: 'command-label',
      repo,
      installation: 1,
      kind: 'command',
      number: 1,
      commentId: 99,
      actor: 'alice',
      bodyHash: await sha256(body),
      time: new Date().toISOString(),
    };
    await processJob(e, job, api);
    expect(api.pr.labels).toContainEqual({ name: 'bug' });
    api.pr.labels = [];
    await processJob(e, job, api);
    expect(api.pr.labels).toEqual([]);
  });
});
describe('native receipts and controls', () => {
  it('recovers a comment whose response was lost using only GitHub state', async () => {
    const { gh, api } = await fixture();
    api.failAfterComment = true;
    await expect(gh.comment(1, 'welcome', 'hello')).rejects.toThrow('Connection lost');
    await fresh(gh, api).comment(1, 'welcome', 'hello');
    expect(api.comments).toHaveLength(1);
  });
  it('ignores forged human markers and cross-PR records', async () => {
    const { gh, api } = await fixture();
    await gh.record(1, 'test', { value: 1 }, 'hello');
    const original = structuredClone(api.comments[0]);
    api.comments[0].user = { login: 'alice', type: 'User' };
    expect(await fresh(gh, api).getRecord(1, 'test')).toBeUndefined();
    api.comments = [{ ...original, issue_number: 2 }];
    expect(await gh.getRecord(2, 'test')).toBeUndefined();
  });
  it('dry-run produces logs but no GitHub records or writes', async () => {
    const { gh, api } = await fixture('', { DRY_RUN: 'true' });
    const spy = vi.spyOn(console, 'log');
    await gh.record(1, 'plan', { value: 1 }, 'plan');
    expect(api.writes()).toHaveLength(0);
    expect(spy.mock.calls.some((c) => String(c[0]).includes('dry_run'))).toBe(true);
    spy.mockRestore();
    gh.env.DRY_RUN = 'false';
    await gh.record(1, 'plan', { value: 1 }, 'plan');
    expect(api.comments).toHaveLength(1);
  });
  it('global and case-insensitive repository stops block writes independently', async () => {
    const { gh, api } = await fixture();
    gh.env.STOPPED_REPOSITORIES = repo.toLowerCase();
    await expect(gh.comment(1, 'test', 'hello')).rejects.toThrow('disabled');
    gh.env.STOPPED_REPOSITORIES = 'org/other';
    await gh.comment(1, 'test', 'hello');
    gh.env.EMERGENCY_STOP = 'true';
    await expect(gh.record(1, 'new', {}, 'new')).rejects.toThrow('disabled');
    expect(api.comments).toHaveLength(1);
  });
  it('handles public repository contributors and requests a permitted reviewer', async () => {
    const { env, api } = await fixture();
    api.pr.user = { login: 'contributor', type: 'User' };
    api.reviews = [];
    api.permissions.reviewer = 'write';
    api.config = 'enabled: true\ndryRun: false\nreviewers:\n  people: [{login: reviewer, domains: ["*"]}]';
    const job: Job = {
      id: 'public-pr',
      repo,
      installation: 1,
      kind: 'reconcile',
      number: 1,
      time: new Date().toISOString(),
    };
    expect(await processJob(env, job, api)).toBe('ack');
    expect(api.pr.requested_reviewers).toEqual([{ login: 'reviewer' }]);
    expect(api.pr.body).toContain('### Piper Progress');
    expect(api.calls.some((c) => c.route.endsWith('/collaborators') || c.route.endsWith('/subscribers'))).toBe(false);
  });
  it('blocks further writes when the repository is removed from the allowlist', async () => {
    const { gh, api } = await fixture('');
    await gh.comment(1, 'first', 'hello');
    gh.env.ALLOWED_REPOSITORIES = 'org/other';
    await expect(fresh(gh, api).comment(1, 'second', 'hello')).rejects.toThrow('disabled');
    expect(api.comments).toHaveLength(1);
  });
  it('admin status authenticates and obsolete database mutation routes are gone', async () => {
    const e = testEnv(),
      headers = { authorization: `Bearer ${e.ADMIN_TOKEN}` };
    expect((await app.request('/admin/status', {}, e)).status).toBe(401);
    const response = await app.request('/admin/status', { headers }, e);
    expect(await response.json()).toMatchObject({ database: false });
    expect((await app.request('/admin/stop', { method: 'POST', headers }, e)).status).toBe(404);
    expect((await app.request('/admin/retry/job', { method: 'POST', headers }, e)).status).toBe(404);
  });
  it('welcomes first issues once and leaves PR messages to their maintained comments', async () => {
    const { gh, api } = await fixture();
    await welcome(gh, 1, api.pr.user, 'issue');
    await welcome(fresh(gh, api), 1, api.pr.user, 'issue');
    api.pr.merged = true;
    api.pr.merged_at = new Date().toISOString();
    await welcome(gh, 1, api.pr.user, 'merged');
    expect(api.comments).toHaveLength(1);
    api.issueHistory = [{ number: 1 }];
    await welcome(gh, 2, api.pr.user, 'issue');
    await welcome(gh, 3, { login: 'bot', type: 'Bot' }, 'issue');
    expect(api.comments).toHaveLength(1);
  });
});
describe('timeline based reviewer lifecycle', () => {
  it('requests, reminds at 24h and rotates at 48h across cold starts', async () => {
    const { gh, api } = await fixture(
      'reviewers:\n  people: [{login: alice, domains: ["*"]}, {login: bob, domains: ["*"]}, {login: carol, domains: ["*"]}]',
    );
    api.reviews = [];
    await assign(gh, api.pr);
    expect(api.pr.requested_reviewers).toEqual([{ login: 'bob' }]);
    api.timeline[0].created_at = new Date(Date.now() - 25 * 3600000).toISOString();
    await rotate(fresh(gh, api), api.pr);
    const count = api.comments.length;
    await rotate(fresh(gh, api), api.pr);
    expect(api.comments).toHaveLength(count);
    api.timeline[0].created_at = new Date(Date.now() - 49 * 3600000).toISOString();
    await rotate(fresh(gh, api), api.pr);
    expect(api.pr.requested_reviewers).toEqual([{ login: 'carol' }]);
  });
  it('review responses stop reminders; missing timeline never invents an age', async () => {
    const { gh, api } = await fixture();
    api.pr.requested_reviewers = [{ login: 'bob' }];
    await rotate(gh, api.pr);
    expect(api.comments).toHaveLength(0);
    api.timeline = [
      {
        id: 1,
        event: 'review_requested',
        requested_reviewer: { login: 'bob' },
        created_at: new Date(Date.now() - 49 * 3600000).toISOString(),
      },
    ];
    api.reviews[0].state = 'CHANGES_REQUESTED';
    await rotate(gh, api.pr);
    expect(api.comments).toHaveLength(0);
  });
});
describe('native release objects', () => {
  it.each(['', 'release:\n  enabled: false'])(
    'requires releases to be explicitly enabled with configuration %j',
    async (config) => {
      const { gh, api } = await fixture(config);
      await expect(prepareRelease(gh, new Date(), true)).rejects.toThrow('release.enabled');
      expect(api.writes()).toHaveLength(0);
    },
  );
  it.each(['allowlist', 'release.enabled'])(
    'blocks preparation, merge and publication after %s revocation',
    async (policy) => {
      const { gh, api } = await fixture('release:\n  enabled: true');
      gh.actor = 'carol';
      const row = (await prepareRelease(gh, new Date(), true))!;
      if (policy === 'allowlist') gh.env.ALLOWED_REPOSITORIES = 'org/other';
      else gh.config!.release.enabled = false;
      const writes = api.writes().length;
      await expect(prepareRelease(fresh(gh, api), new Date(), true)).rejects.toThrow('仓库白名单和 release.enabled');
      await expect(publishRelease(fresh(gh, api), 1, 'alice')).rejects.toThrow('仓库白名单和 release.enabled');
      await expect(syncRelease(fresh(gh, api), row)).rejects.toThrow('仓库白名单和 release.enabled');
      expect(api.writes()).toHaveLength(writes);
    },
  );
});

it('routes a signed manual workflow completion to one stable release request, without PR fanout', async () => {
  const e = testEnv();
  const payload = {
    ...event(),
    action: 'completed',
    workflow_run: {
      id: 123,
      event: 'workflow_dispatch',
      conclusion: 'success',
      path: '.github/workflows/release.yml',
      pull_requests: [{ number: 1 }],
    },
  };
  await webhook(JSON.stringify(payload), e, 'workflow_run');
  await webhook(JSON.stringify(payload), e, 'workflow_run', undefined, 'redelivery-123456');
  expect(jobs(e)).toHaveLength(2);
  expect(jobs(e)[0]).toMatchObject({
    kind: 'release',
    releaseRunId: 123,
    id: `release-request:${repo.toLowerCase()}:123`,
  });
  expect(jobs(e)[0]!.number).toBeUndefined();
  expect(jobs(e)[1]!.id).toBe(jobs(e)[0]!.id);
});

it('runs release-only reconciliation every five minutes without changing hourly ordinary scans', async () => {
  const e = testEnv(),
    api = new FakeGitHub();
  await tick(e, new Date('2026-11-16T03:05:00Z'), api);
  expect(jobs(e)).toHaveLength(1);
  expect(jobs(e)[0]).toMatchObject({ kind: 'release', syncOnly: true });
  await processJob(e, jobs(e)[0]!, api);
  expect(api.calls.some((c) => c.route === 'POST /repos/{owner}/{repo}/pulls')).toBe(false);
  await tick(e, new Date('2026-11-16T04:00:00Z'), api);
  expect(jobs(e)[1]).toMatchObject({ kind: 'scan', includeClosed: true });
});

it('does not consume a failed release workflow run as a completed release request', async () => {
  const e = testEnv();
  const payload = {
    ...event(),
    action: 'completed',
    workflow_run: { id: 124, event: 'workflow_dispatch', conclusion: 'failure', path: '.github/workflows/release.yml' },
  };
  await webhook(JSON.stringify(payload), e, 'workflow_run');
  expect(jobs(e)[0]!.releaseRunId).toBeUndefined();
  payload.workflow_run.conclusion = 'success';
  await webhook(JSON.stringify(payload), e, 'workflow_run');
  expect(jobs(e)[1]).toMatchObject({ kind: 'release', releaseRunId: 124 });
});
