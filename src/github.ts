import { Octokit } from 'octokit';
import { createAppAuth } from '@octokit/auth-app';
import { allowed, parseConfig, type Config } from './config';
import { Denied, Retryable, names, sha256, statusCode, type Env, type PR } from './types';
import {
  commentBody,
  decodeRecords,
  encodeRecord,
  recordMarkers,
  STATUS_MARKER,
  visibleComment,
  type NativeRecord,
} from './records';
import { addressUser } from './mentions';

export type Requester = { request: (route: string, parameters?: any) => Promise<{ data: any; status?: number }> };
// Existing PR, Tag and release consumers use the 2022 contract (merge_commit_sha).
// Upgrade only the Stack and asynchronous merge endpoints to the new contract.
const apiVersion = (route: string) =>
  route.includes('/merge-async') || /\/stacks(?:\/|$)/.test(route) ? '2026-03-10' : '2022-11-28';
export class GitHub {
  readonly owner: string;
  readonly name: string;
  config?: Config;
  private configSource?: { ref: string; sha: string };
  actor = 'piper';
  commandOrder = 0;
  commandName?: string;
  commandResult?: string;
  commandReceiptPending = false;
  readonly ciStartupRefreshes = new Map<number, { head: string; at: number }>();
  readonly mergePolls = new Map<number, number>();
  readonly stackRefreshes = new Map<number, string>();
  private cacheEnabled = false;
  private readonly lists = new Map<string, Promise<any[]>>();
  private readonly sharedReads = new Map<string, Promise<unknown>>();
  private readonly observedPRs = new Map<number, string>();
  private readonly comparisons = new Map<string, Promise<any>>();
  readonly requests = { reads: 0, cacheHits: 0, writes: 0 };
  constructor(
    readonly env: Env,
    readonly repo: string,
    readonly job: string,
    readonly api: Requester,
  ) {
    [this.owner, this.name] = repo.split('/') as [string, string];
  }
  async read<T = any>(route: string, args: Record<string, unknown> = {}): Promise<T> {
    this.requests.reads++;
    const scope = route.includes('{owner}') && route.includes('{repo}') ? { owner: this.owner, repo: this.name } : {};
    return (
      await this.api.request(route, {
        ...scope,
        ...args,
        headers: { 'x-github-api-version': apiVersion(route) },
        request: { timeout: 20000 },
      })
    ).data as T;
  }
  // Only immutable commit IDs are accepted by callers. Base edits do not invalidate this evidence.
  compare(base: string, head: string): Promise<any> {
    const basehead = base + '...' + head;
    let pending = this.comparisons.get(basehead);
    if (!pending) {
      pending = this.read('GET /repos/{owner}/{repo}/compare/{basehead}', { basehead, per_page: 1, page: 1 });
      this.comparisons.set(basehead, pending);
      void pending.catch(() => this.comparisons.delete(basehead));
    }
    return pending;
  }
  useReadCache() {
    this.cacheEnabled = true;
  }
  clearReadCache() {
    this.lists.clear();
    this.sharedReads.clear();
  }
  sharedRead<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (!this.cacheEnabled) return run();
    let pending = this.sharedReads.get(key) as Promise<T> | undefined;
    if (pending) this.requests.cacheHits++;
    else {
      pending = run();
      this.sharedReads.set(key, pending);
      void pending.catch(() => {
        if (this.sharedReads.get(key) === pending) this.sharedReads.delete(key);
      });
    }
    return pending;
  }
  observePR(pr: PR) {
    const revision = JSON.stringify([pr.head.sha, pr.base.sha, pr.base.ref, pr.state, pr.merged]);
    if (this.observedPRs.has(pr.number) && this.observedPRs.get(pr.number) !== revision) this.clearReadCache();
    this.observedPRs.set(pr.number, revision);
    return pr;
  }
  async fresh<T>(run: () => Promise<T>): Promise<T> {
    const enabled = this.cacheEnabled;
    // Start a new observation phase, but share reads within it. Disabling the cache
    // here made integration repeatedly fetch the same recovery comments and CI.
    this.cacheEnabled = true;
    this.clearReadCache();
    try {
      return await run();
    } finally {
      this.clearReadCache();
      this.cacheEnabled = enabled;
    }
  }
  private listKey(route: string, args: Record<string, unknown>, field?: string) {
    return JSON.stringify([route, Object.entries(args).sort(([a], [b]) => a.localeCompare(b)), field ?? '']);
  }
  async list<T = any>(route: string, args: Record<string, unknown> = {}, field?: string, fresh = false): Promise<T[]> {
    if (!this.cacheEnabled || fresh) return this.readList<T>(route, args, field);
    const key = this.listKey(route, args, field);
    let pending = this.lists.get(key);
    if (pending) this.requests.cacheHits++;
    else {
      pending = this.readList(route, args, field).then((rows) => structuredClone(rows));
      this.lists.set(key, pending);
      void pending.catch(() => {
        if (this.lists.get(key) === pending) this.lists.delete(key);
      });
    }
    return structuredClone(await pending) as T[];
  }
  private async readList<T>(route: string, args: Record<string, unknown>, field?: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const data = await this.read<any>(route, { ...args, per_page: 100, page });
      const rows = field ? data[field] : data;
      if (!Array.isArray(rows)) throw new Error('Unexpected GitHub pagination response');
      out.push(...rows);
      if (rows.length < 100) return out;
    }
    throw new Denied('GitHub pagination limit reached; refusing incomplete evidence');
  }
  private async rememberComment(number: number, comment: any) {
    const key = this.listKey('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { issue_number: number });
    const cached = this.lists.get(key);
    if (!cached || !comment?.id || typeof comment.body !== 'string') return;
    const rows = structuredClone(await cached).filter((c) => c.id !== comment.id);
    rows.push(structuredClone(comment));
    this.lists.set(key, Promise.resolve(rows));
  }
  async humanAccess(login: string) {
    if (login.toLowerCase() === this.env.BOT_LOGIN.toLowerCase()) return;
    try {
      const access = await this.read('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
        username: login,
      });
      if (access.user?.type === 'User' && access.user.login?.toLowerCase() === login.toLowerCase()) return access;
    } catch (e) {
      if (statusCode(e) !== 404) throw e;
    }
  }
  async humanWriter(login: string) {
    return this.sharedRead(`human-writer:${login.toLowerCase()}`, async () => {
      const access = await this.humanAccess(login);
      return ['admin', 'maintain', 'write'].includes(access?.permission);
    });
  }
  async canManage(login: string) {
    return (
      !!this.config?.collaboration.managers.some((manager) => manager.toLowerCase() === login.toLowerCase()) &&
      (await this.humanWriter(login))
    );
  }
  private async trustedConfig() {
    const repo = await this.read('GET /repos/{owner}/{repo}');
    if (repo.full_name?.toLowerCase() !== this.repo.toLowerCase()) throw new Denied('Repository identity changed');
    if (typeof repo.default_branch !== 'string' || !repo.default_branch) throw new Denied('Missing default branch');
    // Use the full ref so a tag or pull ref cannot shadow the repository's default branch.
    const ref = 'refs/heads/' + repo.default_branch;
    return { ref, ...(await this.content('.piper.yml', ref)) };
  }
  async loadConfig() {
    const { ref, sha, text } = await this.trustedConfig();
    this.config = parseConfig(this.env.ORG_DEFAULTS, text);
    this.configSource = { ref, sha };
    return this.configSource;
  }
  async verifyConfig() {
    if (!this.configSource) return;
    const { ref, sha } = await this.trustedConfig();
    if (ref !== this.configSource.ref || sha !== this.configSource.sha)
      throw new Retryable('Trusted configuration changed during operation');
  }
  get dryRun() {
    return this.env.DRY_RUN !== 'false' || this.config?.dryRun !== false;
  }
  async guard() {
    if (!allowed(this.env, this.repo) || !this.config?.enabled || stopped(this.env, this.repo))
      throw new Denied('Writes disabled by repository policy or emergency stop');
  }
  audit(action: string, outcome: string, detail: unknown = {}) {
    console.log(
      JSON.stringify({
        service: 'piper',
        environment: this.env.ENVIRONMENT,
        repo: this.repo,
        job: this.job,
        actor: this.actor,
        action,
        outcome,
        detail,
        at: new Date().toISOString(),
      }),
    );
  }
  async write<T = any>(
    key: string,
    route: string,
    args: Record<string, unknown>,
    reconcile: () => Promise<T | undefined>,
    decode?: (data: unknown, status?: number) => T,
  ): Promise<T | null> {
    await this.guard();
    const hash = await sha256(JSON.stringify({ route, args }));
    if (this.dryRun) {
      this.audit(route, 'dry_run', {
        key,
        requestHash: hash,
        target: args.issue_number ?? args.pull_number ?? args.ref ?? args.tag_name,
      });
      return null;
    }
    this.audit(route, 'intent', { key, requestHash: hash });
    try {
      const recovered = await reconcile();
      await this.guard();
      if (recovered === undefined) this.requests.writes++;
      const response =
        recovered === undefined
          ? await this.api.request(route, {
              owner: this.owner,
              repo: this.name,
              ...args,
              headers: { 'x-github-api-version': apiVersion(route) },
              request: { timeout: 20000 },
            })
          : undefined;
      const result = recovered ?? ((decode && response ? decode(response.data, response.status) : response!.data) as T);
      if (
        route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments' ||
        route === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'
      ) {
        const number = Number(args.issue_number);
        if (Number.isSafeInteger(number)) await this.rememberComment(number, result);
      } else this.clearReadCache();
      this.audit(route, recovered === undefined ? 'applied' : 'reconciled', { key, requestHash: hash });
      return result;
    } catch (e) {
      this.clearReadCache();
      this.audit(route, 'unconfirmed', { key, requestHash: hash, status: statusCode(e) });
      throw e;
    }
  }
  async records(number: number): Promise<NativeRecord[]> {
    const comments = await this.list('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      issue_number: number,
    });
    const records = new Map<string, NativeRecord>();
    for (const c of comments.sort((a, b) => a.id - b.id)) {
      for (const r of decodeRecords(c, this.env.BOT_LOGIN, this.repo, number))
        if (!records.has(r.key)) records.set(r.key, r);
    }
    return [...records.values()];
  }
  async getRecord<T>(number: number, key: string): Promise<T | undefined> {
    return (await this.records(number)).find((r) => r.key === key)?.value as T | undefined;
  }
  async managedComment(number: number, marker: string, visible?: string, record?: { key: string; value: unknown }) {
    const comments = await this.list('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      issue_number: number,
    });
    if (record) {
      const saved = comments
        .sort((a, b) => a.id - b.id)
        .find((c) => decodeRecords(c, this.env.BOT_LOGIN, this.repo, number).some((r) => r.key === record.key));
      if (saved) return saved;
    }
    const matches = (c: any) =>
      c.user?.login === this.env.BOT_LOGIN && c.user?.type === 'Bot' && c.body?.startsWith(marker);
    const existing = comments.filter(matches).sort((a, b) => a.id - b.id)[0];
    const expectedBody = existing?.body;
    const initial =
      marker === STATUS_MARKER
        ? `[查看 PR 描述中的协作进度](https://github.com/${this.repo}/pull/${number}#piper-progress)。`
        : `Piper · \`/${this.commandName ?? 'command'}\``;
    const view = visible === undefined ? (existing ? visibleComment(existing.body) : initial) : visible;
    const body = commentBody(`${marker}\n${view.startsWith(marker) ? view.slice(marker.length).trimStart() : view}`, [
      ...recordMarkers(existing?.body ?? ''),
      ...(record ? [encodeRecord(this.repo, number, record.key, record.value)] : []),
    ]);
    if (existing?.body === body) return existing;
    const route = existing
      ? 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'
      : 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments';
    const args = existing ? { comment_id: existing.id, body } : { issue_number: number, body };
    const saved = await this.write(
      `managed-comment:${number}:${await sha256(marker)}:${await sha256(body)}`,
      route,
      args,
      async () => {
        const current = existing
          ? await this.read('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', { comment_id: existing.id })
          : (
              await this.list(
                'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
                { issue_number: number },
                undefined,
                true,
              )
            ).find(matches);
        if (current?.body === body) return current;
        if (current && (!existing || current.body !== expectedBody))
          throw new Retryable('Piper comment changed during update');
        return undefined;
      },
    );
    if (saved) await this.rememberComment(number, saved);
    return saved;
  }
  async ensureStatus(number: number) {
    return this.managedComment(number, STATUS_MARKER);
  }
  private async replyMarker(job = this.job) {
    return `<!-- piper:${await sha256('command:' + job)} -->`;
  }
  async replyFor(number: number, job: string, body: string, actor?: string) {
    const completed = actor ? undefined : await this.getRecord<{ actor?: string }>(number, 'command-done:' + job);
    const recipient = actor ?? completed?.actor;
    return this.managedComment(
      number,
      await this.replyMarker(job),
      typeof recipient === 'string' ? addressUser({ login: recipient, type: 'User' }, body) : body,
    );
  }
  async reply(number: number, body: string, actor?: string) {
    this.commandResult = body;
    return this.managedComment(
      number,
      await this.replyMarker(),
      actor ? addressUser({ login: actor, type: 'User' }, body) : body,
    );
  }
  async record<T>(number: number, key: string, value: T, result?: string, placement?: 'status'): Promise<T | null> {
    const marker =
      this.commandName && key.startsWith('command-done:') && placement !== 'status'
        ? await this.replyMarker()
        : STATUS_MARKER;
    const saved = await this.managedComment(number, marker, result, { key, value });
    return saved
      ? ((decodeRecords(saved, this.env.BOT_LOGIN, this.repo, number).find((r) => r.key === key)?.value as T) ?? value)
      : null;
  }
  async comment(number: number, key: string, body: string) {
    const marker = `<!-- piper:${await sha256(key)} -->`;
    return this.write(
      `comment:${number}:${key}`,
      'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
      { issue_number: number, body: `${body}\n\n${marker}` },
      async () => {
        const comments = await this.list(
          'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
          { issue_number: number },
          undefined,
          true,
        );
        return comments.find(
          (x) => x.user?.login === this.env.BOT_LOGIN && x.user?.type === 'Bot' && x.body?.includes(marker),
        );
      },
    );
  }
  async setLabels(number: number, labels: string[], key: string) {
    if (!labels.length) return;
    // Add only. Preserve human and other integrations' labels.
    return this.write(
      key,
      'POST /repos/{owner}/{repo}/issues/{issue_number}/labels',
      { issue_number: number, labels },
      async () => {
        const existing = await this.list('GET /repos/{owner}/{repo}/issues/{issue_number}/labels', {
          issue_number: number,
        });
        return labels.every((x) => existing.some((e) => e.name === x)) ? existing : undefined;
      },
    );
  }
  async content(path: string, ref: string) {
    try {
      const file = await this.read('GET /repos/{owner}/{repo}/contents/{path}', { path, ref });
      if (file.type !== 'file' || file.encoding !== 'base64' || file.size > 65536)
        throw new Denied('Configuration is not a small regular file');
      return {
        text: new TextDecoder().decode(Uint8Array.from(atob(file.content.replace(/\s/g, '')), (c) => c.charCodeAt(0))),
        sha: file.sha as string,
      };
    } catch (e) {
      if (statusCode(e) === 404) return { text: '', sha: 'absent' };
      throw e;
    }
  }
}
export function installationApi(env: Env, installationId: number): Requester {
  return new Octokit({
    authStrategy: createAppAuth,
    auth: { appId: env.APP_ID, privateKey: env.APP_PRIVATE_KEY, installationId },
    retry: { enabled: false },
    throttle: { enabled: false },
  });
}
export function appApi(env: Env): Requester {
  return new Octokit({
    authStrategy: createAppAuth,
    auth: { appId: env.APP_ID, privateKey: env.APP_PRIVATE_KEY },
    retry: { enabled: false },
    throttle: { enabled: false },
  });
}
export const stopped = (env: Env, repo: string) =>
  env.EMERGENCY_STOP === 'true' || names(env.STOPPED_REPOSITORIES ?? '').includes(repo.toLowerCase());
