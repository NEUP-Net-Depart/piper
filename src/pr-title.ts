import type { Config } from './config';
import type { GitHub } from './github';
import type { PR } from './types';

export function titleType(config: Config, title: string) {
  if (/[\r\n\u2028\u2029]/.test(title)) return;
  const match = /^\[([a-z][a-z0-9-]*)\] +\S/.exec(title);
  return match && config.title.types.includes(match[1]!) ? match[1] : undefined;
}

export function titleProblem(gh: GitHub, pr: PR) {
  // Piper's Backport PR keeps its generated title. A contributor's branch name cannot exempt a PR.
  const source = /^piper\/backport-(\d+)-[0-9a-f]{12}$/.exec(pr.head.ref);
  if (
    source &&
    pr.user.type === 'Bot' &&
    pr.user.login.toLowerCase() === gh.env.BOT_LOGIN.toLowerCase() &&
    pr.head.repo?.full_name.toLowerCase() === gh.repo.toLowerCase() &&
    pr.title.startsWith(`Backport #${source[1]}: `)
  )
    return;
  if (!titleType(gh.config!, pr.title)) return `标题格式应为 [type] 描述（type：${gh.config!.title.types.join('、')}）`;
}
