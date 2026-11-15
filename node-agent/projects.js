// Tells the control plane about the repositories on this computer, so Kira can
// say what changed, what has gone quiet and what is worth doing next. Only
// repositories under KIRA_REPOS are reported; the task work directory is not.
import path from 'node:path';
import { findRepos, git } from './verify.js';

const attempt = (fn, fallback = null) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** What is true of one repository right now. Fields git cannot answer (an empty repository has no HEAD) are null. */
export function scanRepo(repo) {
  const last = attempt(() => git(repo, 'log', '-1', '--format=%ct%x09%s'));
  const [seconds, ...subject] = last ? last.split('\t') : [];
  return {
    path: repo,
    name: path.basename(repo),
    branch: attempt(() => git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')),
    head: attempt(() => git(repo, 'rev-parse', 'HEAD')),
    lastCommitAt: seconds ? Number(seconds) * 1000 : null,
    lastCommitSubject: subject.join('\t') || null,
    commits7d: Number(attempt(() => git(repo, 'rev-list', '--count', '--since=7.days', 'HEAD'), 0)),
    dirty: attempt(() => git(repo, 'status', '--porcelain').split('\n').filter(Boolean).length, 0),
  };
}

export const scanRepos = (roots) => findRepos(roots).map(scanRepo);
