import { z } from 'zod';
import { matches, type Config } from './config';
import type { GitHub } from './github';
import { addressUser } from './mentions';
import { changedPaths, filesFor, getPR, timelineFor, type ChangedFile } from './pr-data';
import { prState } from './records';
import { CODE_REVIEW, Denied, Retryable, epoch, sha256, type Gate, type PR, type Progress, type Review } from './types';

const lower = (login: string) => login.toLowerCase();
const reviewOpen = (pr: PR) => pr.state === 'open' && !pr.draft && !pr.merged;

export function reviewDomains(config: Config, files: ChangedFile[]) {
  const { domains: rules, supportingFiles } = config.reviewers;
  const matched = new Set<string>();
  const required = new Set<string>();
  for (const path of changedPaths(files)) {
    const domain = rules.find((r) => r.files.some((p) => matches(p, path)))?.name ?? 'unknown';
    matched.add(domain);
    if (
      domain === 'infrastructure' ||
      domain === 'infra' ||
      domain === 'unknown' ||
      !supportingFiles.some((p) => matches(p, path))
    )
      required.add(domain);
  }
  if (!matched.size) return ['unknown'];
  const active = required.size ? required : matched;
  return [...rules.map((r) => r.name), 'unknown'].filter((name) => active.has(name));
}

const reviewsFor = (gh: GitHub, number: number) =>
  gh.list<Review>('GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', { pull_number: number });

function latestDecisions(reviews: Review[]) {
  const latest = new Map<string, Review>();
  for (const review of reviews) {
    if (!review.user || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    const login = lower(review.user.login);
    if ((latest.get(login)?.id ?? -1) < review.id) latest.set(login, review);
  }
  return latest;
}

// Maximum bipartite matching. Each matched domain has a different reviewer; any remaining
// domains still need coverage, even when they must share a reviewer with a matched domain.
function distinct(domains: string[], people: Map<string, { domains: string[] }>, pool: Set<string>) {
  const owners = new Map<string, string>();
  const match = (domain: string, seen: Set<string>): boolean => {
    for (const login of pool) {
      if (seen.has(login) || !people.get(login)?.domains.includes(domain)) continue;
      seen.add(login);
      const previous = owners.get(login);
      if (!previous || match(previous, seen)) {
        owners.set(login, domain);
        return true;
      }
    }
    return false;
  };
  for (const domain of domains) match(domain, new Set());
  return owners.size;
}

export async function assessReviews(gh: GitHub, pr: PR, files: ChangedFile[], requiredReviews = 0) {
  const config = gh.config!;
  const domains = reviewDomains(config, files);
  const minimum = Math.max(config.merge.minApprovals, requiredReviews);
  const reviews = await reviewsFor(gh, pr.number);
  const latest = latestDecisions(reviews);
  const people = new Map<string, { login: string; domains: string[] }>();
  for (const person of config.reviewers.people) {
    const login = lower(person.login);
    const scope = domains.filter((d) => person.domains.includes('*') || person.domains.includes(d));
    if (
      scope.length &&
      login !== lower(pr.user.login) &&
      (!latest.has(login) || latest.get(login)!.user?.type === 'User') &&
      (await gh.humanWriter(person.login))
    )
      people.set(login, { login: person.login, domains: scope });
  }
  const approved = new Set<string>(),
    changes = new Set<string>(),
    outdated: string[] = [],
    dismissed: string[] = [];
  for (const [login, review] of latest) {
    if (review.state === 'CHANGES_REQUESTED') {
      // Formal authorization grants approval credit. It never removes an existing writer's veto.
      if (
        login !== lower(pr.user.login) &&
        review.user?.type === 'User' &&
        (people.has(login) || (await gh.humanWriter(review.user.login)))
      )
        changes.add(login);
    } else if (people.has(login)) {
      if (review.state === 'DISMISSED') dismissed.push(review.user!.login);
      else if (review.commit_id === pr.head.sha) approved.add(login);
      else outdated.push(review.user!.login);
    }
  }
  const reviewers = [...approved].map((login) => latest.get(login)!.user!.login).sort();
  const pending = new Set(
    pr.requested_reviewers
      .map((r) => lower(r.login))
      .filter((l) => people.has(l) && !changes.has(l) && !approved.has(l)),
  );
  const maximum = distinct(domains, people, new Set(people.keys()));
  const separate = distinct(domains, people, approved);
  const coverage = domains.map((name) => ({
    name,
    approved: reviewers.filter((login) => people.get(lower(login))!.domains.includes(name)),
    eligible: [...people.values()].some((p) => p.domains.includes(name)),
  }));
  return {
    domains,
    minimum,
    people,
    reviews,
    latest,
    approved,
    changes,
    outdated,
    dismissed,
    reviewers,
    pending,
    maximum,
    separate,
    coverage,
  };
}
type ReviewAssessment = Awaited<ReturnType<typeof assessReviews>>;

export function reviewProgress(pr: PR, review: ReviewAssessment) {
  const { people, reviewers, minimum, separate, maximum, outdated, dismissed } = review;
  const hasInfra = review.domains.includes('infra');
  const coverage = review.coverage.map(({ name, approved, eligible }) => ({
    label: name === 'infrastructure' && !hasInfra ? 'infra' : name,
    approved,
    eligible,
  }));
  const requestedChanges = [...review.changes].map((login) => review.latest.get(login)!.user!.login);
  const needed = Math.max(minimum, maximum);
  const approvalSummary = `当前提交已获 ${reviewers.length} 位审查者批准，共需 ${needed} 位审查者批准`;
  const needsIndependentApproval = maximum > 1 && separate < maximum;
  const independentApprovalMessage = '部分领域仍需分别批准';
  const reasons = requestedChanges.map((login) => `${login} 要求修改`);
  if (reviewers.length < needed) reasons.push(approvalSummary);
  if (needsIndependentApproval) reasons.push(independentApprovalMessage);
  const missing = coverage.filter((d) => !d.approved.length);
  for (const domain of missing)
    reasons.push(`${domain.label}：${domain.eligible ? '尚无有效批准' : '无合格审查者，需要人工处理'}`);
  const noQualified = missing.some((d) => !d.eligible) || people.size < minimum;
  const insufficient = people.size < minimum && !missing.some((d) => !d.eligible);
  const insufficientMessage = '合格审查者人数不足，需要人工处理';
  if (insufficient) reasons.push(insufficientMessage);
  const pending = pr.requested_reviewers
    .filter((r) => review.pending.has(lower(r.login)))
    .map((r) => r.login)
    .sort();
  const ready = !reasons.length;
  const progress: Progress = {
    name: CODE_REVIEW,
    ready,
    detail: [
      approvalSummary,
      needsIndependentApproval && reviewers.length >= needed && !missing.length && independentApprovalMessage,
      requestedChanges.length && `${requestedChanges.join('、')} 要求修改`,
      outdated.length && `${outdated.join('、')} 的批准对应旧提交`,
      dismissed.length && `${dismissed.join('、')} 的审查已撤销`,
      insufficient && insufficientMessage,
    ]
      .filter(Boolean)
      .join('；'),
    owner: requestedChanges.length ? '作者' : noQualified ? '维护者' : pending.length ? '审查者' : '维护者',
    action: ready
      ? undefined
      : requestedChanges.length
        ? '按 Files changed 中的审查意见修改并推送，再请审查者重新审查。普通回复不会解除“要求修改”。'
        : pr.draft
          ? undefined
          : noQualified
            ? '核对 .piper.yml 的审查授权和仓库写权限。'
            : pending.length
              ? '在 Files changed → Review changes 中提交批准或修改意见。'
              : '用 /reviewers add 用户名 或 GitHub 的 Reviewers 邀请审查者。',
  };
  const detail: Gate['review'] = {
    domains: coverage,
    pending,
    advisory: pr.requested_reviewers
      .filter((r) => !people.has(lower(r.login)))
      .map((r) => r.login)
      .sort(),
  };
  return { reasons, progress, detail };
}

function evidence(review: ReviewAssessment, voters: Set<string>) {
  return {
    covers: new Set([...voters].flatMap((login) => review.people.get(login)?.domains ?? [])),
    distinct: distinct(review.domains, review.people, voters),
    count: Math.min(review.minimum, voters.size),
  };
}
function preserves(before: ReturnType<typeof evidence>, after: ReturnType<typeof evidence>) {
  return (
    after.count >= before.count &&
    after.distinct >= before.distinct &&
    [...before.covers].every((d) => after.covers.has(d))
  );
}
function additionalRequests(review: ReviewAssessment, pending: Set<string>, ranked: string[]) {
  const selected = new Set(ranked);
  const fixed = [...review.approved, ...pending];
  const achievable = evidence(review, new Set([...fixed, ...selected]));
  // Retain every attainable requirement, preferring existing requests and the highest ranked candidates.
  for (const login of [...ranked].reverse()) {
    selected.delete(login);
    if (!preserves(achievable, evidence(review, new Set([...fixed, ...selected])))) selected.add(login);
  }
  return ranked.filter((login) => selected.has(login));
}
function canTransfer(review: ReviewAssessment, from: string, to?: string, alreadyInvited = false) {
  const before = new Set([...review.approved, ...review.pending]);
  const after = new Set(before);
  if (!review.approved.has(from)) after.delete(from);
  if (to && alreadyInvited) before.delete(to);
  if (to && !alreadyInvited && review.people.has(to) && !review.changes.has(to)) after.add(to);
  return preserves(evidence(review, before), evidence(review, after));
}

const planSchema = z.object({
  selected: z.array(z.string()),
  at: z.iso.datetime(),
  head: z.string().optional(),
  base: z.string().optional(),
});
async function issuedRequests(gh: GitHub, pr: PR, key: string, timeline: Awaited<ReturnType<typeof timelineFor>>) {
  const prefix = 'review-plan:' + key;
  const issued = new Set<string>();
  for (const record of await gh.records(pr.number)) {
    if (record.key !== prefix && !record.key.startsWith(prefix + '#')) continue;
    const parsed = planSchema.safeParse(record.value);
    if (!parsed.success) continue;
    const { selected, at, head, base } = parsed.data;
    if ((head && head !== pr.head.sha) || (base && base !== pr.base.sha)) continue;
    for (const login of selected.map(lower))
      if (
        timeline.some(
          (e) =>
            e.event === 'review_requested' &&
            e.requested_reviewer?.login?.toLowerCase() === login &&
            Date.parse(e.created_at) >= Date.parse(at) - 1000,
        )
      )
        issued.add(login);
  }
  return issued;
}

function requestHistory(
  gh: GitHub,
  pr: PR,
  review: ReviewAssessment,
  timeline: Awaited<ReturnType<typeof timelineFor>>,
) {
  const contact = new Map<string, number>();
  for (const event of timeline) {
    const login = event.requested_reviewer?.login?.toLowerCase();
    if (login && ['review_requested', 'review_request_removed'].includes(event.event))
      contact.set(login, Math.max(contact.get(login) ?? 0, Date.parse(event.created_at) || Date.now()));
  }
  for (const r of review.reviews) {
    if (!r.user) continue;
    const login = lower(r.user.login),
      at = Date.parse(r.submitted_at);
    if (Number.isFinite(at)) contact.set(login, Math.max(contact.get(login) ?? 0, at));
  }
  const available = [...review.people.keys()].filter((login) => {
    if (review.pending.has(login) || review.approved.has(login) || review.changes.has(login)) return false;
    const last = contact.get(login) ?? 0,
      latest = review.latest.get(login);
    // A previous approval becomes a new task after a push, unless a newer handoff/removal is on record.
    return (
      Date.now() - last >= gh.config!.reviewers.rotateHours * 3600000 ||
      (latest?.state === 'APPROVED' && latest.commit_id !== pr.head.sha && last <= Date.parse(latest.submitted_at))
    );
  });
  return { available, contact };
}

function sameReviewSnapshot(before: PR, after: PR) {
  return (
    reviewOpen(after) &&
    before.head.sha === after.head.sha &&
    before.base.sha === after.base.sha &&
    before.base.ref === after.base.ref &&
    before.title === after.title
  );
}
function sameRequests(before: PR, after: PR) {
  const previous = new Set(before.requested_reviewers.map((r) => lower(r.login)));
  return (
    after.requested_reviewers.length === previous.size &&
    after.requested_reviewers.every((r) => previous.has(lower(r.login)))
  );
}

async function requestReviews(
  gh: GitHub,
  pr: PR,
  selected: string[],
  key: string,
  verify: (current: PR) => Promise<void>,
) {
  if (!selected.length) return [];
  const head = pr.head.sha,
    base = pr.base.sha;
  const plan = { selected, head, base, at: new Date().toISOString() };
  const fingerprint = await sha256(JSON.stringify([head, base, selected.map(lower)]));
  await gh.record(pr.number, `review-plan:${key}#${fingerprint}`, plan);
  const result = await gh.write(
    'reviewers:' + pr.number + ':' + key,
    'POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers',
    { pull_number: pr.number, reviewers: selected },
    () =>
      gh.fresh(async () => {
        const current = await getPR(gh, pr.number);
        if (!sameReviewSnapshot(pr, current)) throw new Retryable('PR changed during review assignment');
        if (selected.every((login) => current.requested_reviewers.some((r) => lower(r.login) === lower(login))))
          return current;
        if (!sameRequests(pr, current)) throw new Retryable('Review requests changed during assignment');
        await gh.verifyConfig();
        await verify(current);
        return undefined;
      }),
  );
  return result ? selected : [];
}

export async function assign(gh: GitHub, pr: PR, files?: ChangedFile[]) {
  if (!reviewOpen(pr) || !gh.config!.reviewers.autoAssign) return [];
  const changed = files ?? (await filesFor(gh, pr.number));
  if (changed.length >= 3000) return [];
  const { metadata } = await prState(gh, pr);
  const review = await assessReviews(gh, pr, changed, metadata.requiredReviews);
  if (!additionalRequests(review, review.pending, [...review.people.keys()]).length) return [];
  const timeline = await timelineFor(gh, pr.number);
  // Existing plans are evidence of an issued request only. Never replay a stored selection.
  const issued = await issuedRequests(gh, pr, gh.job, timeline);
  const pending = new Set([
    ...review.pending,
    ...[...issued].filter((l) => review.people.has(l) && !review.changes.has(l)),
  ]);
  const { available, contact } = requestHistory(gh, pr, review, timeline);
  const candidates = available.filter((login) => !issued.has(login));
  if (!candidates.length) return [];
  const open = await gh.list<PR>('GET /repos/{owner}/{repo}/pulls', { state: 'open' });
  const load = new Map<string, number>();
  for (const item of open)
    for (const reviewer of item.requested_reviewers) {
      const login = lower(reviewer.login);
      load.set(login, (load.get(login) ?? 0) + 1);
    }
  candidates.sort(
    (a, b) =>
      Number(contact.has(a)) - Number(contact.has(b)) ||
      (load.get(a) ?? 0) - (load.get(b) ?? 0) ||
      (contact.get(a) ?? 0) - (contact.get(b) ?? 0) ||
      a.localeCompare(b),
  );
  const wanted = additionalRequests(review, pending, candidates);
  return requestReviews(
    gh,
    pr,
    wanted.map((l) => review.people.get(l)!.login),
    gh.job,
    async (current) => {
      const latest = await assessReviews(gh, current, changed, metadata.requiredReviews);
      const stillNeeded = additionalRequests(
        latest,
        new Set([...latest.pending, ...[...issued].filter((l) => latest.people.has(l) && !latest.changes.has(l))]),
        wanted.filter((l) => latest.people.has(l) && !latest.approved.has(l) && !latest.changes.has(l)),
      );
      if (stillNeeded.length !== wanted.length) throw new Retryable('Review requirements changed during assignment');
    },
  );
}

async function validateInvite(gh: GitHub, pr: PR, person: string) {
  if (lower(person) === lower(pr.user.login))
    throw new Denied('不能请求作者审查自己的 PR。请邀请其他有仓库写权限的人工审查者。');
  if (!(await gh.humanWriter(person)))
    throw new Denied('审查者必须使用有效的 GitHub 登录名，并具有仓库 write、maintain 或 admin 权限。');
}
export async function inviteReviewers(gh: GitHub, pr: PR, people: string[]) {
  const unique = [...new Map(people.map((p) => [lower(p), p])).values()];
  for (const person of unique) await validateInvite(gh, pr, person);
  const issued = await issuedRequests(gh, pr, gh.job, await timelineFor(gh, pr.number));
  const latest = latestDecisions(await reviewsFor(gh, pr.number));
  const currentApproval = (person: string, decisions: Map<string, Review>) => {
    const r = decisions.get(lower(person));
    return r?.state === 'APPROVED' && r.commit_id === pr.head.sha;
  };
  const selected = unique.filter(
    (person) =>
      !issued.has(lower(person)) &&
      !pr.requested_reviewers.some((r) => lower(r.login) === lower(person)) &&
      !currentApproval(person, latest),
  );
  const result = await requestReviews(gh, pr, selected, gh.job, async (current) => {
    if (!(await gh.canManage(gh.actor))) throw new Retryable('Collaboration permission changed during invitation');
    const decisions = latestDecisions(await reviewsFor(gh, current.number));
    for (const person of selected) {
      await validateInvite(gh, current, person);
      if (currentApproval(person, decisions)) throw new Retryable('Review requirements changed during invitation');
    }
  });
  return [...unique.filter((person) => issued.has(lower(person))), ...result];
}

async function removeReviewer(gh: GitHub, pr: PR, login: string, key: string, verify: (current: PR) => Promise<void>) {
  return gh.write(
    'remove-reviewer:' + pr.number + ':' + login + ':' + key,
    'DELETE /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers',
    { pull_number: pr.number, reviewers: [login] },
    () =>
      gh.fresh(async () => {
        const current = await getPR(gh, pr.number);
        if (!current.requested_reviewers.some((x) => lower(x.login) === lower(login))) return current;
        if (!sameReviewSnapshot(pr, current)) throw new Retryable('PR changed during review handoff');
        await gh.verifyConfig();
        await verify(current);
        return undefined;
      }),
  );
}

export async function handoffReviewer(gh: GitHub, pr: PR, from: string, to: string) {
  if (!(await gh.humanWriter(to))) throw new Denied('新审查者需要仓库写权限');
  await validateInvite(gh, pr, to);
  const files = await filesFor(gh, pr.number);
  if (files.length >= 3000) throw new Denied('文件数量达到 GitHub 上限，需要人工处理');
  const { metadata } = await prState(gh, pr);
  const review = await assessReviews(gh, pr, files, metadata.requiredReviews);
  const invalidHandoff = '新审查者无法接替原审查者的必要审查任务。可用 /reviewers add 邀请其提供参考意见。';
  const fromKey = lower(from),
    toKey = lower(to);
  const issued = (await issuedRequests(gh, pr, gh.job, await timelineFor(gh, pr.number))).has(toKey);
  if (!canTransfer(review, fromKey, toKey, issued)) throw new Denied(invalidHandoff);
  const selected = await inviteReviewers(gh, pr, [to]);
  if (!selected.length && !review.approved.has(toKey) && !pr.requested_reviewers.some((r) => lower(r.login) === toKey))
    return false;
  return !!(await removeReviewer(gh, pr, from, gh.job, async (snapshot) => {
    if (!(await gh.canManage(gh.actor))) throw new Retryable('Collaboration permission changed during handoff');
    const latest = await assessReviews(gh, snapshot, files, metadata.requiredReviews);
    const replacement =
      snapshot.requested_reviewers.some((r) => lower(r.login) === toKey) || latest.approved.has(toKey);
    const replaces = canTransfer(latest, fromKey, toKey, issued || selected.length > 0);
    if (!replaces || !replacement || !(await gh.humanWriter(to))) throw new Denied(invalidHandoff);
  }));
}

export async function rotate(gh: GitHub, pr: PR, changed?: ChangedFile[]) {
  if (!reviewOpen(pr) || !pr.requested_reviewers.length) return;
  const files = changed ?? (await filesFor(gh, pr.number));
  if (files.length >= 3000) return;
  const { metadata } = await prState(gh, pr);
  const timeline = await timelineFor(gh, pr.number);
  for (const reviewer of [...pr.requested_reviewers]) {
    const from = lower(reviewer.login);
    const request = timeline
      .filter((e) => e.event === 'review_requested' && e.requested_reviewer?.login?.toLowerCase() === from)
      .sort((a, b) => b.id - a.id)[0];
    if (!request || !Number.isFinite(Date.parse(request.created_at))) continue;
    const requestedAt = Date.parse(request.created_at) / 1000;
    const age = epoch() - requestedAt;
    if (age < gh.config!.reviewers.remindHours * 3600) continue;
    const review = await assessReviews(gh, pr, files, metadata.requiredReviews);
    if (
      !review.pending.has(from) ||
      review.reviews.some(
        (r) => r.user && lower(r.user.login) === from && Date.parse(r.submitted_at) / 1000 >= requestedAt,
      )
    )
      continue;
    if (age >= gh.config!.reviewers.rotateHours * 3600) {
      const key = 'rotation:' + request.id;
      const issued = await issuedRequests(gh, pr, key, timeline);
      // A retry can finish an already requested replacement, but only if it still covers the work.
      let replacement = [...issued].find(
        (login) =>
          login !== from &&
          (review.pending.has(login) || review.approved.has(login)) &&
          canTransfer(review, from, login, true),
      );
      if (!replacement && !canTransfer(review, from)) {
        const { available, contact } = requestHistory(gh, pr, review, timeline);
        const to = available
          .filter((login) => canTransfer(review, from, login))
          .sort((a, b) => (contact.get(a) ?? 0) - (contact.get(b) ?? 0) || a.localeCompare(b))[0];
        if (to) {
          const selected = await requestReviews(gh, pr, [review.people.get(to)!.login], key, async (current) => {
            const latest = await assessReviews(gh, current, files, metadata.requiredReviews);
            if (
              !latest.people.has(to) ||
              latest.approved.has(to) ||
              latest.changes.has(to) ||
              canTransfer(latest, from) ||
              !canTransfer(latest, from, to)
            )
              throw new Retryable('Review requirements changed during rotation');
          });
          if (selected.length) replacement = to;
        } else {
          await gh.comment(
            pr.number,
            'pool-empty:' + request.id,
            addressUser(
              { login: reviewer.login, type: 'User' },
              `审查等待超时，目前没有可用替补。请继续审查；如无法处理，请维护者在新评论中发送 \`/reviewers handoff ${reviewer.login} 新审查者用户名\`（替换最后一个参数，不带 @）安排交接。`,
            ),
          );
        }
      }
      if (replacement) {
        const to = replacement;
        await removeReviewer(gh, pr, reviewer.login, key, async (current) => {
          const latest = await assessReviews(gh, current, files, metadata.requiredReviews);
          if (!canTransfer(latest, from, to, true) || (!latest.pending.has(to) && !latest.approved.has(to)))
            throw new Retryable('Review requirements changed during rotation');
        });
      }
      const current = await getPR(gh, pr.number);
      if (!sameReviewSnapshot(pr, current)) return;
      pr = current;
    } else if (!canTransfer(review, from)) {
      await gh.comment(
        pr.number,
        'remind:' + request.id,
        addressUser(
          { login: reviewer.login, type: 'User' },
          `审查请求已等待 ${gh.config!.reviewers.remindHours} 小时。请在 Files changed → Review changes 中提交 Approve（批准）或 Request changes（要求修改）。如无法处理，请维护者用 /reviewers handoff ${reviewer.login} 新审查者用户名 安排交接；发送 /help reviewers 查看用法。`,
        ),
      );
    }
  }
}
