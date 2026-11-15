// What a task changed is read from git, not taken from the agent's report.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changesSince, snapshot } from '../node-agent/verify.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'kira-verify-'));
const repo = path.join(root, 'proj');
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
try {
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  writeFileSync(path.join(repo, 'dirty.txt'), 'was already uncommitted\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'start');

  const before = snapshot([root]);
  assert.equal(changesSince(before, snapshot([root])), '', 'a task that changed nothing reports nothing, and pre-existing uncommitted work is not blamed on it');

  writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
  writeFileSync(path.join(repo, 'new.txt'), 'x\n');
  git('add', 'new.txt');
  git('commit', '-qm', 'agent commit');
  const report = changesSince(before, snapshot([root]));
  assert.match(report, /agent commit/, 'commits made during the task are listed');
  assert.match(report, /M a\.txt/, 'edited files are listed');
  assert.doesNotMatch(report, /dirty\.txt/, 'files that were already dirty are not reported');

  writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  git('add', 'b.txt');
  git('commit', '-qm', 'work worth keeping');
  const beforeReset = snapshot([root]);
  git('reset', '-q', '--hard', 'HEAD~1');
  assert.match(changesSince(beforeReset, snapshot([root])), /history was rewritten/, 'a reset that drops commits is called out');
  console.log('ok    task changes are verified from git');
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
