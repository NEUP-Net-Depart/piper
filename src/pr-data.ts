import type { GitHub } from './github';
import type { PR } from './types';

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
  status?: string;
}
export const changedPaths = (files: ChangedFile[]) =>
  files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
export const filesFor = (gh: GitHub, number: number) =>
  gh.list<ChangedFile>('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', { pull_number: number });

export const getPR = async (gh: GitHub, number: number) =>
  gh.observePR(await gh.read<PR>('GET /repos/{owner}/{repo}/pulls/{pull_number}', { pull_number: number }));
export const timelineFor = (gh: GitHub, number: number) =>
  gh.list('GET /repos/{owner}/{repo}/issues/{issue_number}/timeline', { issue_number: number });
