import { prepareRelease } from '../src/releases';
import { releaseFixture } from './fixtures';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config';
import { GitHub } from '../src/github';
import { reconcilePR, welcome } from '../src/pulls';
import { processJob } from '../src/worker';
import { sha256, type Env, type Job } from '../src/types';
import { fixture, repo, type FakeGitHub } from './fixtures';

const marker = '<!-- piper:status -->';
const statuses = (api: FakeGitHub) => api.comments.filter((c) => c.user?.type === 'Bot' && c.body.startsWith(marker));
const status = (api: FakeGitHub) => {
  expect(statuses(api)).toHaveLength(1);
  return statuses(api)[0];
};
function cold(gh: GitHub, api: FakeGitHub, id: string) {
  const next = new GitHub(gh.env, gh.repo, id, api);
  next.config = gh.config;
  return next;
}
async function commandJob(api: FakeGitHub, body: string): Promise<Job> {
  api.comments.push({
    id: 99,
    issue_number: 1,
    body,
    user: { login: 'alice', type: 'User' },
    issue_url: `https://api.github.com/repos/${repo}/issues/1`,
  });
  return {
    id: 'command-99',
    repo,
    installation: 1,
    kind: 'command',
    number: 1,
    commentId: 99,
    actor: 'alice',
    bodyHash: await sha256(body),
    time: new Date().toISOString(),
  };
}
const queued = (env: Env): Job[] => (env.TASKS.send as any).mock.calls.map((c: any[]) => c[0]);

describe('maintained PR description with a recovery comment', () => {
  it('updates the description through pending CI, failure, review, closure, reopening and merge', async () => {
    const { gh, api } = await fixture('reviewers:\n  autoAssign: false');
    api.runs[0].status = 'in_progress';
    api.runs[0].conclusion = null;
    api.reviews = [];
    await reconcilePR(gh, 1);
    const id = status(api).id;
    expect(api.pr.body).toContain('排队或运行中');
    expect(api.pr.body).toContain('/reviewers add 用户名');
    expect(api.pr.body).not.toContain('`/integrate`');
    api.runs[0].status = 'completed';
    api.runs[0].conclusion = 'failure';
    await reconcilePR(cold(gh, api, 'failure'), 1);
    expect(api.pr.body).toContain('**作者**：打开 Checks 查看日志');
    api.runs[0].conclusion = 'success';
    api.reviews = [
      {
        id: 1,
        user: { login: 'bob', type: 'User' },
        state: 'APPROVED',
        commit_id: 'abc123',
        submitted_at: new Date().toISOString(),
      },
    ];
    await reconcilePR(cold(gh, api, 'ready'), 1);
    expect(api.pr.body).toContain('检查已满足');
    expect(api.pr.body).toContain('最终提交信息');
    expect(api.pr.body).not.toContain('/reviewers add 用户名');
    const writes = api.writes().length;
    await reconcilePR(cold(gh, api, 'unchanged'), 1);
    expect(api.writes()).toHaveLength(writes);
    api.pr.state = 'closed';
    await reconcilePR(cold(gh, api, 'closed'), 1);
    expect(api.pr.body).toContain('已关闭，未合并');
    expect(api.pr.body).not.toContain('检查已满足');
    api.pr.state = 'open';
    await reconcilePR(cold(gh, api, 'reopened'), 1);
    expect(api.pr.body).toContain('检查已满足');
    api.pr.state = 'closed';
    api.pr.merged = true;
    api.pr.merge_commit_sha = 'mergedsha';
    api.pr.merged_at = new Date().toISOString();
    await reconcilePR(cold(gh, api, 'merged'), 1);
    expect(api.pr.body).toContain('**已合并**');
    expect(api.pr.body).toContain('/commit/mergedsha');
    expect(api.pr.body).not.toContain('`/integrate`');
    expect(status(api).id).toBe(id);
  });

  it('shows newly requested reviewers and targeted advice for draft, conflict and changes requested', async () => {
    const { gh, api } = await fixture('reviewers:\n  people: [{login: bob, domains: ["*"]}]');
    api.reviews = [];
    await reconcilePR(gh, 1);
    expect(api.pr.body).toContain('等待审查：[bob]');
    api.pr.draft = true;
    api.pr.mergeable = false;
    api.pr.mergeable_state = 'dirty';
    api.reviews = [
      {
        id: 2,
        user: { login: 'bob', type: 'User' },
        state: 'CHANGES_REQUESTED',
        commit_id: 'abc123',
        submitted_at: new Date().toISOString(),
      },
    ];
    await reconcilePR(cold(gh, api, 'blocked'), 1);
    for (const hint of ['Ready for review', '解决冲突', '审查意见修改', '普通回复不会解除'])
      expect(api.pr.body).toContain(hint);
    expect(api.pr.body).not.toContain('`/integrate`');
  });

  it('reflects pending, cancelled and stale integration requests without merging an unapproved head', async () => {
    const { gh, api } = await fixture('reviewers:\n  autoAssign: false');
    api.runs[0].status = 'in_progress';
    const save = (order: number, head: string, cancelled: boolean) =>
      gh.record(
        1,
        'command-state:' + order,
        { order, actor: 'alice', head, change: { kind: 'integrate', cancelled } },
        'request',
      );
    await save(1, 'abc123', false);
    await reconcilePR(gh, 1);
    expect(api.pr.body).toContain('无需重复发送命令');
    expect(api.pr.body).toContain('`/integrate cancel`');
    await save(2, 'abc123', true);
    await reconcilePR(cold(gh, api, 'cancelled'), 1);
    expect(api.pr.body).toContain('集成请求已取消');
    expect(api.pr.body).not.toContain('无需重复发送命令');
    await save(3, 'abc123', false);
    api.pr.head.sha = 'newsha';
    api.runs[0].head_sha = 'newsha';
    await reconcilePR(cold(gh, api, 'new-head'), 1);
    expect(api.pr.body).toContain('旧的集成请求已失效');
    expect(api.pr.body).toContain('批准对应旧提交');
    expect(api.pr.merged).toBe(false);
  });

  it('shows release blockers once and a concise merged status', async () => {
    const { gh, api } = await releaseFixture();
    await prepareRelease(gh, new Date(), true);
    await reconcilePR(gh, 1);
    expect(api.pr.body).toContain('等待合并时间');
    expect(api.pr.body?.match(/等待合并时间/g)).toHaveLength(1);
    expect(api.pr.body).not.toContain('`/integrate`');
    api.pr.state = 'closed';
    api.pr.merged = true;
    api.pr.merged_at = new Date().toISOString();
    await reconcilePR(cold(gh, api, 'merged-release'), 1);
    expect(api.pr.body).toContain('已合并。');
    expect(api.pr.body).not.toContain('审查详情');
    expect(api.pr.body).not.toContain('Annotated Tag');
    expect(api.pr.body).not.toContain('发布成功');
  });

  it('escapes contributor content and does not use a human or another Bot status marker', async () => {
    const { gh, api } = await fixture('reviewers:\n  autoAssign: false');
    for (const user of [
      { login: 'piper[bot]', type: 'User' },
      { login: 'other[bot]', type: 'Bot' },
    ])
      api.comments.push({ id: api.comments.length + 1, issue_number: 1, user, body: marker + '\nforged' });
    const forged = api.comments.map((c) => c.id);
    api.pr.head.ref = 'fix/@person';
    await gh.record(
      1,
      'command-state:summary',
      {
        order: 5,
        actor: 'alice',
        head: 'abc123',
        change: { kind: 'summary', value: '<!-- piper:status -->\n@person [click](https://example.test)' },
      },
      'metadata',
    );
    await reconcilePR(gh, 1);
    expect(api.pr.body).not.toContain('@person');
    expect(api.pr.body).not.toContain('\n<!-- piper:status -->');
    expect(api.comments.filter((c) => forged.includes(c.id)).every((c) => c.body.endsWith('forged'))).toBe(true);
    expect(api.writes().filter((c) => c.route.startsWith('PATCH ') && forged.includes(c.args.comment_id))).toHaveLength(
      0,
    );
  });

  it('recovers a lost create and edit response without creating a second status comment', async () => {
    const { gh, api } = await fixture('welcome:\n  pr: ""\nreviewers:\n  autoAssign: false');
    api.failAfterComment = true;
    await expect(reconcilePR(gh, 1)).rejects.toThrow('Connection lost');
    await reconcilePR(cold(gh, api, 'retry-create'), 1);
    const id = status(api).id;
    const request = api.request.bind(api);
    let lost = false;
    api.request = async (route, args) => {
      const result = await request(route, args);
      if (!lost && route.startsWith('PATCH ')) {
        lost = true;
        throw new Error('lost edit response');
      }
      return result;
    };
    api.pr.state = 'closed';
    await expect(reconcilePR(cold(gh, api, 'close'), 1)).rejects.toThrow('lost edit');
    await reconcilePR(cold(gh, api, 'retry-edit'), 1);
    expect(status(api).id).toBe(id);
    expect(api.pr.body).toContain('已关闭，未合并');
  });

  it('reads a new head again when it changes during reviewer assignment', async () => {
    const { gh, api } = await fixture('reviewers:\n  people: [{login: bob, domains: ["*"]}]');
    api.reviews = [];
    const request = api.request.bind(api);
    let assigned = false;
    api.request = async (route, args) => {
      const result = await request(route, args);
      if (route.startsWith('POST ') && route.endsWith('/requested_reviewers')) {
        assigned = true;
        api.pr.head.sha = 'newsha';
        api.files = [{ filename: 'migrations/change.sql' }];
      }
      return result;
    };
    await reconcilePR(gh, 1);
    expect(assigned).toBe(true);
    expect(api.pr.body).toContain('/commit/newsha');
    expect(api.pr.body).toContain('高风险');
  });
});

describe('status refresh jobs', () => {
  it('retries a failed refresh enqueue after the command receipt without repeating command effects', async () => {
    const { env, api } = await fixture();
    const job = await commandJob(api, '/summary Helpful change');
    (env.TASKS.send as any).mockRejectedValueOnce(new Error('Queue offline'));
    expect(await processJob(env, job, api)).toBe('retry');
    const writes = api.writes().length;
    expect(await processJob(env, job, api)).toBe('ack');
    expect(api.writes()).toHaveLength(writes);
    const next = queued(env).at(-1)!;
    expect(next).toMatchObject({ kind: 'status', number: 1, installation: 1 });
    await processJob(env, next, api);
    expect(api.pr.body).toContain('Helpful change');
  });

  it('refreshes the merged status and result in the same automatic integration invocation', async () => {
    const { env, api } = await fixture();
    api.config += 'merge:\n  auto: true';
    const job: Job = {
      id: 'auto',
      repo,
      installation: 1,
      kind: 'reconcile',
      number: 1,
      time: new Date().toISOString(),
    };
    expect(await processJob(env, job, api)).toBe('ack');
    expect(api.pr.merged).toBe(true);
    const id = status(api).id;
    expect(queued(env)).toEqual([]);
    expect(status(api).id).toBe(id);
    expect(api.pr.body).toContain('**已合并**');
  });

  it('refreshes a manual merge even when no merged webhook is delivered', async () => {
    const { env, api } = await fixture();
    expect(await processJob(env, await commandJob(api, '/integrate'), api)).toBe('ack');
    expect(api.pr.merged).toBe(true);
    await processJob(env, queued(env).at(-1)!, api);
    expect(api.pr.body).toContain('**已合并**');
  });

  it('preserves a manual label removal while refreshing workflow labels', async () => {
    const { env, api } = await fixture();
    api.config += 'labels:\n  - name: bug\n    titleTypes: [fix]';
    api.pr.labels = [{ name: 'bug' }];
    expect(await processJob(env, await commandJob(api, '/label remove bug'), api)).toBe('ack');
    await processJob(env, queued(env).at(-1)!, api);
    expect(api.pr.labels.map((l) => l.name).sort()).toEqual(['ready']);
    expect(statuses(api)).toHaveLength(1);
  });
});

describe('repository welcome configuration', () => {
  it('uses identical defaults with omitted and partial welcome configuration', () => {
    const defaults = parseConfig('{}', '').welcome;
    expect(defaults.pr).toBe('');
    expect(parseConfig('{}', 'welcome: {}').welcome).toEqual(defaults);
    expect(parseConfig('{}', 'welcome:\n  guide: https://example.test').welcome.pr).toBe(defaults.pr);
  });

  it('keeps PR welcome in the status and leaves congratulations to the final notice', async () => {
    const { gh, api } = await fixture('welcome:\n  pr: 请参考仓库贡献指南。\nreviewers:\n  autoAssign: false');
    await welcome(gh, 2, api.pr.user, 'issue');
    await reconcilePR(gh, 1);
    await reconcilePR(cold(gh, api, 'duplicate-open'), 1);
    expect(api.pr.body).toContain('请参考仓库贡献指南。');
    api.pr.state = 'closed';
    api.pr.merged = true;
    api.pr.merged_at = new Date().toISOString();
    await reconcilePR(cold(gh, api, 'merged'), 1);
    await reconcilePR(cold(gh, api, 'duplicate-merge'), 1);
    const key = `<!-- piper:${await sha256('welcome:issue:alice')} -->`;
    expect(api.comments.filter((c) => c.body.includes(key))).toHaveLength(1);
    expect((await gh.records(1)).some((r) => r.key.startsWith('welcome:'))).toBe(false);
    expect(api.pr.body).not.toContain(gh.config!.welcome.merged);
    expect(api.pr.body).not.toContain(gh.config!.welcome.pr);
    expect(api.comments.filter((c) => c.issue_number === 1)).toHaveLength(1);
    expect(api.pr.body).toContain('**已合并**');
  });

  it('allows each welcome to be disabled without disabling progress in the description', async () => {
    const { gh, api } = await fixture('welcome:\n  issue: ""\n  pr: ""\n  merged: ""\nreviewers:\n  autoAssign: false');
    await welcome(gh, 2, api.pr.user, 'issue');
    await reconcilePR(gh, 1);
    api.pr.state = 'closed';
    api.pr.merged = true;
    await reconcilePR(cold(gh, api, 'merged'), 1);
    expect(api.comments).toHaveLength(1);
    expect(api.pr.body).toContain('**已合并**');
  });
});
