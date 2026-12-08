/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import appointment from '../examples/appointment.piper.yml?raw';
import { executeCommand, parseCommand } from '../src/commands';
import { parseConfig } from '../src/config';
import { GitHub } from '../src/github';
import { gate, integrate, reconcilePR } from '../src/pulls';
import { prState } from '../src/records';
import { assign, reviewDomains, rotate } from '../src/reviews';
import { fixture, pull, repo } from './fixtures';

const global = 'PeterPtroc';
const business = 'RekaYOO';
const contributor = 'alice';
const businessFile = { filename: 'frontend/src/Booking.tsx' };
const infrastructureFile = { filename: '.github/workflows/check.yml' };
const request = 'POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers';
const remove = 'DELETE /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers';
const merge = 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge-async';
const reviewList = 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews';

function review(login: string, id: number, state = 'APPROVED', commit_id = 'abc123', type = 'User') {
  return { id, user: { login, type }, state, commit_id, submitted_at: new Date().toISOString() };
}
function requested(login: string, hours: number, id = 1) {
  return {
    id,
    event: 'review_requested',
    requested_reviewer: { login },
    created_at: new Date(Date.now() - hours * 3600000).toISOString(),
  };
}
async function appointmentFixture(author = contributor, files = [businessFile, infrastructureFile]) {
  const f = await fixture('', { ORG_DEFAULTS: '{}' });
  // Exercise the shipped policy. Native Stack coordination has its own integration suite.
  f.api.config = appointment.replace('stack:\n  enabled: true', 'stack:\n  enabled: false');
  await f.gh.loadConfig();
  f.api.pr.user = { login: author, type: 'User' };
  f.api.files = files;
  f.api.permissions = { ...f.api.permissions, peterptroc: 'admin', rekayoo: 'admin' };
  f.api.reviews = [];
  f.api.runs[0].name = 'test';
  f.api.runs[0].app.id = 15368;
  return f;
}
const command = (gh: GitHub, actor: string, body: string) => executeCommand(gh, 1, actor, parseCommand(body)!, true);

const cases = [
  { author: global, change: 'business', files: [businessFile], requests: [business], ready: true },
  { author: global, change: 'infrastructure', files: [infrastructureFile], requests: [], ready: false },
  { author: global, change: 'mixed', files: [businessFile, infrastructureFile], requests: [business], ready: false },
  { author: business, change: 'business', files: [businessFile], requests: [global], ready: true },
  { author: business, change: 'infrastructure', files: [infrastructureFile], requests: [global], ready: true },
  { author: business, change: 'mixed', files: [businessFile, infrastructureFile], requests: [global], ready: true },
  { author: contributor, change: 'business', files: [businessFile], requests: [global], ready: true },
  { author: contributor, change: 'infrastructure', files: [infrastructureFile], requests: [global], ready: true },
  {
    author: contributor,
    change: 'infrastructure with supporting tests',
    files: [infrastructureFile, { filename: 'tests/booking.test.ts' }],
    requests: [global],
    ready: true,
  },
  {
    author: contributor,
    change: 'mixed',
    files: [businessFile, infrastructureFile],
    requests: [global, business],
    ready: true,
  },
];

describe('the appointment repository policy', () => {
  it.each(cases)('assigns and gates $author on $change changes', async ({ author, files, requests, ready }) => {
    const { gh, api } = await appointmentFixture(author, files);
    expect(await gate(gh, api.pr, false, files, false)).toMatchObject({ ready: false });
    expect((await assign(gh, api.pr)).sort()).toEqual([...requests].sort());
    expect(await assign(gh, api.pr)).toEqual([]);
    api.reviews = [review(author, 1), review('carol', 2)];
    expect((await gate(gh, api.pr, false, files, false)).reviewers).toEqual([]);
    for (const [i, login] of requests.entries()) {
      api.reviews.push(review(login, 3 + i));
      if (i < requests.length - 1) expect((await gate(gh, api.pr, false, files, false)).ready).toBe(false);
    }
    const result = await gate(gh, api.pr, false, files, false);
    expect(result.ready, JSON.stringify(result.reasons)).toBe(ready);
    expect(result.reviewers).toEqual([...requests].sort());
    if (!ready) expect(result.reasons).toContain('infra：无合格审查者，需要人工处理');
    if (files.includes(infrastructureFile)) expect(result.highRisk).toBe(true);
  });

  it('classifies engineering exceptions first and checks both sides of renames', () => {
    const config = parseConfig('{}', appointment);
    for (const filename of ['src/db/index.ts', 'tests/booking.test.ts', 'README.md', 'docs/booking.md'])
      expect(reviewDomains(config, [{ filename }]), filename).toEqual(['business']);
    for (const filename of [
      '.piper.yml',
      'docs/operations.md',
      'docs/observability/alerts.md',
      'tests/tools/verify.ts',
      'database/staff-migrations/01.sql',
      'warranty-verifier/_headers',
      'wrangler.toml',
    ])
      expect(reviewDomains(config, [{ filename }]), filename).toEqual(['infrastructure']);
    expect(
      reviewDomains(config, [{ filename: 'src/new.ts', previous_filename: 'tests/tools/old.ts', status: 'renamed' }]),
    ).toEqual(['infrastructure', 'business']);
    expect(
      reviewDomains(config, [{ filename: 'src/new.ts', previous_filename: 'unclassified.data', status: 'renamed' }]),
    ).toEqual(['business', 'unknown']);
  });

  it('keeps unknown rename paths and the infra domain when both match supportingFiles', () => {
    const config = parseConfig(
      '{}',
      `reviewers:
  domains:
    - {name: infra, files: ['tests/tools/**']}
    - {name: business, files: ['tests/*.test.ts']}
  supportingFiles: ['tests/**']`,
    );
    expect(
      reviewDomains(config, [
        { filename: 'tests/booking.test.ts', previous_filename: 'tests/unclassified.data', status: 'renamed' },
        { filename: 'tests/tools/verify.ts' },
      ]),
    ).toEqual(['infra', 'unknown']);
  });

  it('requires a global reviewer for an unclassified change', async () => {
    const { gh, api } = await appointmentFixture(global, [{ filename: 'unclassified.data' }]);
    api.reviews = [review(business, 1)];
    expect(await assign(gh, api.pr)).toEqual([]);
    expect((await gate(gh, api.pr, false, api.files, false)).review).toMatchObject({
      domains: [{ label: 'unknown', approved: [], eligible: false }],
    });
  });

  it('balances interchangeable reviewers but never reduces independent coverage due to cooldown', async () => {
    const f = await appointmentFixture(contributor, [businessFile]);
    f.api.prs = [pull({ number: 2, requested_reviewers: [{ login: global }] })];
    expect(await assign(f.gh, f.api.pr)).toEqual([business]);
    const { gh, api } = await appointmentFixture();
    api.timeline = [requested(business, 2)];
    api.reviews = [review(global, 1)];
    expect(await assign(gh, api.pr)).toEqual([]);
    expect((await gate(gh, api.pr, false, api.files, false)).reasons).toContain('部分领域仍需分别批准');
    await expect(command(gh, business, '/reviewers 1')).rejects.toThrow('2–10');
    await command(gh, business, '/reviewers 3');
    api.reviews.push(review(business, 2));
    expect((await gate(gh, api.pr, false, api.files, false)).reasons).toContain('合格审查者人数不足，需要人工处理');
    const replacement = new GitHub(gh.env, gh.repo, 'read-adjustment', api);
    replacement.config = gh.config;
    replacement.commandOrder = 2;
    await command(replacement, business, '/reviewers 2');
    expect((await gate(replacement, api.pr, false, api.files, false)).ready).toBe(true);
  });
});

describe('review and collaboration authorization', () => {
  it('uses the same concise approval summary in Progress and /reviewers', async () => {
    const { gh, api } = await appointmentFixture();
    api.reviews = [review(business, 1)];
    api.pr.requested_reviewers = [{ login: global }];
    await reconcilePR(gh, 1);
    const summary = '当前提交已获 1 位审查者批准，共需 2 位审查者批准';
    const coverage = [
      '- infra：尚无有效批准',
      `- business：[${business}](https://github.com/${business})`,
      `- 等待审查：[${global}](https://github.com/${global})。`,
    ];
    expect(api.pr.body).toContain(
      [
        `- [ ] code review：${summary}`,
        ...coverage.map((line) => '  ' + line),
        '  - **审查者**：在 Files changed → Review changes 中提交批准或修改意见。',
      ].join('\n'),
    );
    await command(gh, contributor, '/reviewers');
    expect(api.comments.at(-1).body).toContain([summary + '。', '', ...coverage].join('\n'));
    api.pr.draft = true;
    await expect(command(gh, business, '/reviewers add carol')).rejects.toThrow('Ready for review');
    expect(api.pr.requested_reviewers).toEqual([{ login: global }]);
  });

  it('accepts a writer’s objection, but counts only current, authorized approvals', async () => {
    const { gh, api } = await appointmentFixture(contributor, [businessFile]);
    api.reviews = [
      review(global, 1, 'APPROVED', 'old'),
      review(business, 2),
      review('carol', 3, 'CHANGES_REQUESTED', 'old'),
    ];
    api.pr.requested_reviewers = [{ login: 'carol' }];
    let result = await gate(gh, api.pr, false, api.files, false);
    expect(result.reviewers).toEqual([business]);
    expect(result.review?.advisory).toEqual(['carol']);
    expect(result.reasons).toEqual(['carol 要求修改']);
    api.reviews.push(review('carol', 4, 'COMMENTED'));
    expect((await gate(gh, api.pr, false, api.files, false)).ready).toBe(false);
    api.reviews.push(review('carol', 5));
    expect((await gate(gh, api.pr, false, api.files, false)).ready).toBe(true);
    api.reviews.push(review(business, 6, 'DISMISSED'));
    result = await gate(gh, api.pr, false, api.files, false);
    expect(result.reviewers).toEqual([]);
    expect(result.progress.find((p) => p.name === 'code review')?.detail).toContain('的审查已撤销');
    api.reviews.push(review(global, 7));
    api.permissions.peterptroc = 'read';
    api.accountTypes.rekayoo = 'Bot';
    api.reviews.push(review(business, 8, 'APPROVED', 'abc123', 'Bot'));
    api.reviews.push(review('mallory', 9, 'CHANGES_REQUESTED'), review(contributor, 10, 'CHANGES_REQUESTED'));
    result = await gate(gh, api.pr, false, api.files, false);
    expect(result.reasons).toContain('business：无合格审查者，需要人工处理');
    expect(result.reasons.join(' ')).not.toContain('要求修改');
  });

  it('allows an author to request manual integration and separates manager, developer and reviewer', async () => {
    const { gh, api } = await appointmentFixture(contributor, [businessFile]);
    api.config = api.config.replace('managers: [PeterPtroc, RekaYOO]', 'managers: [bob]');
    await gh.loadConfig();
    api.permissions.alice = 'none';
    api.permissions.rekayoo = 'write';
    expect(await gh.canManage(global)).toBe(false); // GitHub admin is not a Piper manager.
    await expect(command(gh, business, '/reviewers add carol')).rejects.toThrow('协作管理权限');
    await expect(command(gh, 'carol', '/integrate')).rejects.toThrow('PR 作者');
    await expect(command(gh, contributor, '/integrate auto')).rejects.toThrow('协作管理权限');
    await command(gh, 'bob', '/reviewers add carol');
    expect(gh.commandResult).toContain('仅供参考');
    api.reviews = [review('bob', 1), review(business, 2)];
    expect((await gate(gh, api.pr, false, api.files, false)).reviewers).toEqual([business]);
    const authorJob = new GitHub(gh.env, gh.repo, 'author-integrate', api);
    await authorJob.loadConfig();
    authorJob.commandOrder = 2;
    await command(authorJob, contributor, '/integrate');
    expect(api.mergeOptions).toMatchObject({ sha: 'abc123', bypass_rules: false, merge_method: 'squash' });
  });

  it('recomputes a legacy unexecuted plan and stops a request if the trusted config changes mid-plan', async () => {
    const { gh, api } = await appointmentFixture();
    await gh.record(1, 'review-plan:' + gh.job, { selected: ['carol'], at: new Date().toISOString() });
    let reads = 0;
    api.extra = async (route) => {
      if (route.endsWith('/pulls/{pull_number}') && ++reads === 1)
        api.config = api.config.replace("    - login: PeterPtroc\n      domains: ['*']\n", '');
      return undefined;
    };
    await expect(assign(gh, api.pr)).rejects.toThrow('Trusted configuration changed');
    expect(api.calls.filter((c) => c.route === request)).toHaveLength(0);
    await gh.loadConfig();
    expect(await assign(gh, api.pr)).toEqual([business]);
    expect(api.pr.requested_reviewers).toEqual([{ login: business }]);
    expect(api.calls.filter((c) => c.route.includes('/contents/')).every((c) => c.args.ref === 'refs/heads/main')).toBe(
      true,
    );
  });

  it.each(['title', 'permission', 'config', 'objection', 'blocked'])(
    'rechecks %s before submitting the merge',
    async (change) => {
      const { gh, api } = await appointmentFixture();
      api.reviews = [review(global, 1), review(business, 2)];
      let reviewReads = 0;
      let repoReads = 0;
      api.extra = async (route) => {
        if (route === 'GET /repos/{owner}/{repo}' && ++repoReads === 1 && change === 'config')
          api.config = api.config.replace('domains: [business]', 'domains: [infrastructure]');
        if (route === reviewList && ++reviewReads === 2) {
          if (change === 'title') api.pr.title = 'fix: no longer valid';
          if (change === 'permission') api.permissions.rekayoo = 'read';
          if (change === 'objection') api.reviews.push(review('carol', 3, 'CHANGES_REQUESTED'));
          if (change === 'blocked') api.pr.mergeable_state = 'blocked';
        }
        return undefined;
      };
      await expect(integrate(gh, 1, contributor, api.pr.head.sha)).rejects.toThrow(
        change === 'config' ? 'Trusted configuration changed' : 'changed during integration',
      );
      expect(api.calls.filter((c) => c.route === merge)).toHaveLength(0);
      expect((await prState(gh, api.pr)).merge).toBeUndefined();
    },
  );

  it.each(['manager grant', 'write access'])('blocks automatic integration after losing %s', async (loss) => {
    const { gh, api } = await appointmentFixture(contributor, [businessFile]);
    await command(gh, business, '/integrate auto');
    api.reviews = [review(global, 1)];
    if (loss === 'manager grant') {
      api.config = api.config.replace('managers: [PeterPtroc, RekaYOO]', 'managers: [PeterPtroc]');
      await gh.loadConfig();
    } else api.permissions.rekayoo = 'read';
    await reconcilePR(gh, 1, true);
    expect(api.pr.body).toContain('请求人已无 Piper 协作管理权限或仓库写权限');
    expect(api.pr.labels.map((l) => l.name)).not.toContain('auto');
    expect(api.calls.filter((c) => c.route === merge)).toHaveLength(0);
  });

  it('keeps mixed-domain work intact during reminder, rotation and manual handoff', async () => {
    const { gh, api } = await appointmentFixture();
    api.pr.requested_reviewers = [{ login: global }, { login: business }];
    api.timeline = [requested(global, 25), requested(business, 1, 2)];
    await rotate(gh, api.pr);
    await rotate(gh, api.pr);
    expect(api.comments.filter((c) => c.body.includes('已等待 24 小时'))).toHaveLength(1);
    api.timeline[0] = requested(global, 49);
    await rotate(gh, api.pr);
    expect(api.comments.some((c) => c.body.includes('没有可用替补'))).toBe(true);
    await expect(command(gh, business, `/reviewers handoff ${global} carol`)).rejects.toThrow('无法接替');
    api.config = api.config.replace(
      '      domains: [business]',
      '      domains: [business]\n    - login: carol\n      domains: [infrastructure]',
    );
    await gh.loadConfig();
    await rotate(gh, api.pr);
    expect(api.pr.requested_reviewers).toEqual([{ login: business }, { login: 'carol' }]);
    expect(api.calls.findIndex((c) => c.route === request)).toBeLessThan(
      api.calls.findIndex((c) => c.route === remove),
    );
    expect((await gate(gh, api.pr, false, api.files, false)).reasons).toContain('部分领域仍需分别批准');
  });

  it('rotates an infrastructure review while retaining risk from a renamed supporting file', async () => {
    const files = [
      { filename: 'scripts/verify.ts' },
      { filename: 'tests/booking.test.ts', previous_filename: 'tests/auth.test.ts', status: 'renamed' },
    ];
    const { gh, api } = await appointmentFixture(contributor, files);
    api.config = api.config.replace(
      '      domains: [business]',
      '      domains: [business]\n    - login: carol\n      domains: [infrastructure]',
    );
    await gh.loadConfig();
    api.pr.requested_reviewers = [{ login: global }];
    api.timeline = [requested(global, 49)];
    await rotate(gh, api.pr);
    expect(api.pr.requested_reviewers).toEqual([{ login: 'carol' }]);
    api.reviews = [review('carol', 1)];
    expect(await gate(gh, api.pr, false, files, false)).toMatchObject({ ready: true, highRisk: true });
  });

  it('keeps the existing Backport title for Piper PRs only, while still applying review and CI', async () => {
    const { gh, api } = await appointmentFixture(contributor, [businessFile]);
    api.pr.head.ref = 'piper/backport-7-abcdefabcdef';
    api.pr.title = 'Backport #7: [fix] repair booking';
    api.runs[0].conclusion = 'failure';
    expect((await gate(gh, api.pr)).reasons).toEqual(
      expect.arrayContaining([expect.stringContaining('标题格式'), 'CI 未成功：test']),
    );
    api.pr.user = { login: gh.env.BOT_LOGIN, type: 'Bot' };
    expect(api.pr.head.repo?.full_name).toBe(repo);
    expect((await gate(gh, api.pr)).reasons.join(' ')).not.toContain('标题格式');
    expect((await gate(gh, api.pr)).reasons.join(' ')).toContain('当前提交已获 0 位审查者批准');
    api.reviews = [review(business, 1)];
    expect((await gate(gh, api.pr)).reasons).toEqual(['CI 未成功：test']);
    api.runs[0].conclusion = 'success';
    expect((await gate(gh, api.pr)).ready).toBe(true);
  });
});
