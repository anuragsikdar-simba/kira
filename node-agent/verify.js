// Asks git what a task actually changed, so the owner reads a verified account
// beside the agent's own. Models routinely describe edits they did not land.
// Ported from the original Kira's delegate: a git snapshot before and after.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The repositories to watch: each root that is one, plus any repository directly inside a root. */
export function findRepos(roots) {
  const repos = new Set();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    if (existsSync(path.join(root, '.git'))) repos.add(root);
    for (const name of readdirSync(root)) {
      const child = path.join(root, name);
      if (name !== 'node_modules' && !name.startsWith('.') && statSync(child).isDirectory() && existsSync(path.join(child, '.git'))) repos.add(child);
    }
  }
  return [...repos];
}

function read(repo) {
  try {
    return {
      head: (() => { try { return git(repo, 'rev-parse', 'HEAD'); } catch { return ''; } })(),
      status: git(repo, 'status', '--porcelain').split('\n').filter(Boolean),
      stat: (() => { try { return git(repo, 'diff', '--shortstat', 'HEAD'); } catch { return ''; } })(),
    };
  } catch {
    return null; // not readable as a repository: nothing can be verified there
  }
}

/** Records every watched repository's state. Call before the agent starts. */
export function snapshot(roots) {
  return new Map(findRepos(roots).map((repo) => [repo, read(repo)]).filter(([, state]) => state));
}

/**
 * Compares a fresh snapshot with an earlier one. Returns a short report of what
 * changed, or '' when nothing did. Only differences are reported, so work that
 * was already uncommitted before the task does not get blamed on it.
 */
export function changesSince(before, after) {
  const lines = [];
  for (const [repo, now] of after) {
    const was = before.get(repo) ?? { head: now.head, status: [], stat: '' };
    const parts = [];
    if (now.head && was.head && now.head !== was.head) {
      let commits = '';
      try { commits = git(repo, 'log', '--oneline', `${was.head}..${now.head}`); } catch { /* history rewritten: say so below */ }
      parts.push(commits ? `new commits:\n${commits.split('\n').map((line) => `    ${line}`).join('\n')}` : 'history was rewritten (HEAD moved without descendants)');
    }
    const changed = now.status.filter((line) => !was.status.includes(line));
    const gone = was.status.filter((line) => !now.status.includes(line));
    if (changed.length) parts.push(`files:\n${changed.slice(0, 20).map((line) => `    ${line}`).join('\n')}${changed.length > 20 ? `\n    …and ${changed.length - 20} more` : ''}`);
    if (gone.length) parts.push(`${gone.length} previously uncommitted ${gone.length === 1 ? 'change is' : 'changes are'} gone`);
    if (now.stat && now.stat !== was.stat) parts.push(`diff vs HEAD:${now.stat}`);
    if (parts.length) lines.push(`${path.basename(repo)} (${repo})\n  ${parts.join('\n  ')}`);
  }
  return lines.length ? `Verified from git, not from the agent's own account:\n${lines.join('\n')}` : '';
}
