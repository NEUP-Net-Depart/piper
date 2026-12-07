import { z } from 'zod';
import { matches, phaseLabels, workflowLabels, type Config } from './config';
import type { GitHub } from './github';
import { changedPaths, type ChangedFile } from './pr-data';
import { titleType } from './pr-title';
import { Denied, sha256, type Gate, type PR, type PRState } from './types';

export function matchingRules(config: Config, pr: PR, files: ChangedFile[]) {
  const type = titleType(config, pr.title);
  const paths = changedPaths(files);
  return config.labels.filter((rule) => {
    if (rule.allFiles.length)
      return (
        files.length > 0 && files.length < 3000 && paths.every((path) => rule.allFiles.some((p) => matches(p, path)))
      );
    return (type && rule.titleTypes.includes(type)) || paths.some((path) => rule.files.some((p) => matches(p, path)));
  });
}

// Bound label mutations while allowing the usual phase transition in one refresh.
export async function syncLabels(
  gh: GitHub,
  pr: PR,
  state: PRState,
  files: ChangedFile[],
  gate?: Gate,
): Promise<boolean> {
  const records = await gh.records(pr.number);
  const previous = records.filter((r) => r.key.startsWith('labels-owned:')).at(-1);
  const managed = new Set(previous ? z.array(z.string().min(1).max(50)).max(1000).parse(previous.value) : []);
  const timeline = await gh.list('GET /repos/{owner}/{repo}/issues/{issue_number}/timeline', {
    issue_number: pr.number,
  });
  const overrides = new Map(Object.entries(state.metadata.labels ?? {}));
  for (const event of timeline) {
    if (
      !['labeled', 'unlabeled'].includes(event.event) ||
      !event.label?.name ||
      !event.actor?.login ||
      event.actor.type === 'Bot' ||
      event.actor.login.toLowerCase() === gh.env.BOT_LOGIN.toLowerCase()
    )
      continue;
    const name = event.label.name as string,
      key = name.toLowerCase(),
      old = overrides.get(key);
    if (!old || Date.parse(event.created_at) >= Date.parse(old.at))
      overrides.set(key, { name, mode: event.event === 'labeled' ? 'add' : 'remove', at: event.created_at });
  }
  // Leave the content labels of closed history alone, except for explicit command overrides.
  const current = new Map(pr.labels.map((l) => [l.name.toLowerCase(), l.name]));
  const automatic = new Set(matchingRules(gh.config!, pr, files).map((r) => r.name));
  const desired = new Set(
    pr.state === 'open'
      ? automatic
      : [...current].filter(([key]) => !workflowLabels.includes(key)).map(([, name]) => name),
  );
  for (const [key, decision] of overrides) {
    if (workflowLabels.includes(key)) continue;
    if (pr.state !== 'open' && state.metadata.labels?.[key]?.mode !== 'auto') continue;
    for (const name of desired) if (name.toLowerCase() === key) desired.delete(name);
    if (decision.mode === 'add') desired.add(decision.name);
    if (decision.mode === 'auto') {
      const name = [...automatic].find((label) => label.toLowerCase() === key);
      if (name) desired.add(name);
    }
  }
  const phase = pr.merged
    ? 'integrated'
    : pr.state === 'open' && !pr.draft
      ? gate?.ready
        ? 'ready'
        : 'rfr'
      : undefined;
  if (phase) desired.add(phase);
  if (pr.state === 'open' && state.integration === 'requested' && gate?.autoRequestValid !== false) desired.add('auto');
  const wanted = new Set([...desired].map((n) => n.toLowerCase()));
  const additions = [...desired].filter((n) => !current.has(n.toLowerCase()));
  let budget = 4;
  const remove = (name: string) =>
    gh.write(
      'label-cleanup:' + gh.job + ':' + name,
      'DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}',
      { issue_number: pr.number, name },
      async () => {
        const labels = await gh.list('GET /repos/{owner}/{repo}/issues/{issue_number}/labels', {
          issue_number: pr.number,
        });
        return labels.some((l) => l.name.toLowerCase() === name.toLowerCase()) ? undefined : labels;
      },
    );
  // Clear the previous phase before adding its replacement, including when a write is retried.
  for (const [key, name] of current) {
    if (phaseLabels.includes(key) && !wanted.has(key)) {
      await remove(name);
      current.delete(key);
      budget--;
    }
  }
  if (additions.length) {
    const definitions = await gh.list('GET /repos/{owner}/{repo}/labels');
    const missing = additions.filter((n) => !definitions.some((d) => d.name.toLowerCase() === n.toLowerCase()));
    for (const name of missing.slice(0, budget)) {
      await gh.write(
        'label-definition:' + name,
        'POST /repos/{owner}/{repo}/labels',
        {
          name,
          color: (await sha256(name)).slice(0, 6),
          description:
            name === 'auto' ? 'Piper 自动集成' : phaseLabels.includes(name) ? 'Piper 协作阶段' : 'Piper 仓库配置标签',
        },
        async () =>
          (await gh.list('GET /repos/{owner}/{repo}/labels')).find((d) => d.name.toLowerCase() === name.toLowerCase()),
      );
    }
    if (missing.length > budget) return !gh.dryRun;
    budget -= missing.length;
  }
  const returnedToAuto = [...overrides]
    .filter(([key, decision]) => decision.mode === 'auto' && current.has(key))
    .map(([key]) => key);
  const owned = new Set([...managed, ...additions.map((n) => n.toLowerCase()), ...returnedToAuto, ...workflowLabels]);
  if (owned.size > managed.size) {
    const labels = [...owned].sort();
    await gh.record(pr.number, 'labels-owned:' + (await sha256(JSON.stringify([gh.job, labels]))), labels);
  }
  await gh.setLabels(pr.number, additions, 'label-sync:' + gh.job);
  const removals = [...current].filter(([key]) => owned.has(key) && !wanted.has(key)).map(([, name]) => name);
  for (const name of removals.slice(0, budget)) await remove(name);
  return removals.length > budget && !gh.dryRun;
}

export function assertManualLabel(name: string) {
  if (workflowLabels.includes(name.toLowerCase()))
    throw new Denied(
      'rfr、ready 和 integrated 是 Piper 维护的协作阶段标签，auto 表示自动集成。所有这些标签均根据实际状态计算，不能通过 /label 手动修改。',
    );
}
