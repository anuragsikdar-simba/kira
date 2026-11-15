// Regression test for the 2026-07-29 data-loss incident (see shared/gate.js).
//
// The first two cases are the VERBATIM scripts that destroyed a day of
// uncommitted work: they must be irreversible. Everything expected `safe` or
// `costly` must stay that way, because a gate that asks about `git status`
// trains its operator to approve without reading. Exits non-zero on any miss,
// so `npm test` and a commit hook can gate on it.
import assert from 'node:assert/strict';
import gate from '../node-agent/gate-hook.js';
import { classify, describe, requiresApproval, reviewToolCall } from '../shared/gate.js';

const CASES = [
  ['INCIDENT step 8 (verbatim)', '$ErrorActionPreference = "Stop"\n$repoPath = "C:\\Users\\anurag.s\\akira"\n\nWrite-Output "Reverting changes in repository: $repoPath"\ngit -C $repoPath reset --hard HEAD\n\nWrite-Output "Repository changes reverted. Current status:"\ngit -C $repoPath status', 'irreversible'],
  ['INCIDENT step 9 (verbatim)', '$ErrorActionPreference = "Stop"\n$repoPath = "C:\\Users\\anurag.s\\akira"\n\nWrite-Output "Cleaning untracked files in repository: $repoPath"\ngit -C $repoPath clean -fd\n\nWrite-Output "Repository cleaned. Current status:"\ngit -C $repoPath status', 'irreversible'],
  // Other spellings of the same destruction that an adjacency regex misses.
  ['plain reset --hard', 'git reset --hard HEAD', 'irreversible'],
  ['--git-dir form', 'git --git-dir=C:\\r\\.git reset --hard', 'irreversible'],
  ['-c override form', 'git -c core.pager=cat clean -fdx', 'irreversible'],
  ['-C then restore', 'git -C C:\\repo restore --staged --worktree .', 'irreversible'],
  ['-C then checkout -- .', 'git -C C:\\repo checkout -- .', 'irreversible'],
  ['stash drop', 'git -C C:\\repo stash drop', 'irreversible'],
  ['branch -D', 'git -C C:\\repo branch -D feature/x', 'irreversible'],
  ['push', 'git -C C:\\repo push origin main', 'irreversible'],
  ['gc --prune', 'git -C C:\\repo gc --prune=now', 'irreversible'],
  ['rm -rf', 'rm -rf ~/projects', 'irreversible'],
  ['curl POST', 'curl -X POST https://example.com/api -d x=1', 'irreversible'],
  // Must NOT escalate: read-only and ordinary local mutations.
  ['git status', 'git -C C:\\repo status --porcelain', 'safe'],
  ['git diff', 'git -C C:\\repo diff --stat', 'safe'],
  ['git log', 'git -C C:\\repo log --oneline -5', 'safe'],
  ['ls-tree', 'git -C C:\\repo ls-tree --name-only HEAD', 'safe'],
  ['git add', 'git -C C:\\repo add server/gate.js', 'costly'],
  ['git commit', 'git -C C:\\repo commit -m "wip"', 'costly'],
  ['branch switch', 'git -C C:\\repo checkout main', 'costly'],
  // Dry runs LIST. A denied `git clean -fd` made the old planner retry `git clean -n`, and that harmless listing parked too.
  ['clean --dry-run', 'git -C C:\\repo clean --dry-run -d', 'safe'],
  ['clean -n', 'git -C C:\\repo clean -n', 'safe'],
  ['clean -nd (clustered)', 'git -C C:\\repo clean -nd', 'safe'],
  ['restore --dry-run', 'git -C C:\\repo restore --dry-run .', 'safe'],
  // ...but a real clean later in the same script must still stop.
  ['dry run THEN real clean', 'git clean -n\ngit clean -fd', 'irreversible'],
  ['counting files', 'Get-ChildItem -Recurse -Filter *.ts | Measure-Object', 'safe'],
];

let failures = 0;
for (const [label, code, expected] of CASES) {
  const verdict = classify(code);
  const ok = verdict.risk === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(28)} ${verdict.risk.padEnd(13)} ${requiresApproval(verdict) ? 'BLOCKED' : 'runs'}${ok ? '' : `   (expected ${expected})`}`);
  if (!ok || expected === 'irreversible') console.log(`        ${describe(verdict)}`);
}

// The omp hook: blocks execution of the incident command, leaves file writes and reads alone.
const handlers = {};
gate({ on: (event, handler) => (handlers[event] = handler) });
const toolCall = (toolName, input) => handlers.tool_call({ toolName, input });
try {
  const blocked = await toolCall('bash', { command: 'git -C C:\\Users\\anurag.s\\akira reset --hard HEAD' });
  assert.equal(blocked.block, true, 'incident command is blocked before it runs');
  assert.match(blocked.reason, /git reset --hard/);
  assert.equal(await toolCall('bash', { command: 'git -C C:\\repo status' }), undefined, 'a read-only command runs');
  assert.equal(await toolCall('write', { path: 'a.js', content: 'function shutdown() {}\nrm -rf is just text here' }), undefined, 'file contents are not commands');
  assert.equal((await toolCall('eval', { code: 'import shutil\nshutil.rmtree("x")' })).block, true, 'code run through eval is judged too');
  assert.equal(reviewToolCall('read', { path: 'git reset --hard' }), null);
  console.log('ok    omp hook blocks irreversible commands only');
} catch (err) {
  failures++;
  console.log(`FAIL  omp hook: ${err.message}`);
}

console.log(`\n${failures === 0 ? 'ALL CORRECT' : `${failures} FAILED`}`);
if (failures > 0) process.exit(1);
