// The static risk gate. Ported from the original Kira's kernel/gate.ts.
//
// It re-derives risk from what a command will actually DO. It is a denylist, and
// denylists leak, so the one hard rule is: when a pattern is wrong it must be
// wrong in the direction of asking (blocking), never of waving through.
//
// Why git verbs go through gitCommand(): on 2026-07-29 an unattended task ran
//   git -C C:\Users\anurag.s\akira reset --hard HEAD
//   git -C C:\Users\anurag.s\akira clean -fd
// and destroyed a day of uncommitted work. Both verbs already had patterns, but
// they required `git` to sit directly beside the subcommand, and `-C <path>`
// puts a global option in between. A command's risk lives in its SUBCOMMAND, and
// every CLI lets you spell arbitrary options before it. Anything keyed off a git
// subcommand MUST use gitCommand(). Regression cases: scripts/gate-probe.js.

export const RISK_ORDER = ['safe', 'costly', 'irreversible'];
const rank = (risk) => RISK_ORDER.indexOf(risk);

/** Options git accepts BEFORE a subcommand. */
const GIT_GLOBAL_OPTIONS = String.raw`(?:\s+(?:-[cC]\s+\S+|-[pP]\b|--(?:git-dir|work-tree|namespace|exec-path)(?:=\S+|\s+\S+)|--(?:bare|paginate|no-pager|no-replace-objects|literal-pathspecs|glob-pathspecs|icase-pathspecs|no-optional-locks)\b))*`;

const gitCommand = (verb) => new RegExp(String.raw`\bgit${GIT_GLOBAL_OPTIONS}\s+${verb}`, 'i');

/**
 * The rest of the line is NOT a dry run. `git clean -n` / `-nd` / `--dry-run` only
 * list what they would remove. Parking on a no-op trains people to approve without
 * reading, which costs the one prompt that mattered. Scoped to the line, so a later
 * command cannot launder an earlier destructive one.
 */
const NOT_DRY_RUN = String.raw`\b(?![^\n]*(?:--dry-run\b|\s-[a-zA-Z]*n[a-zA-Z]*\b))`;

const irreversible = (pattern, reason) => ({ pattern, risk: 'irreversible', reason });
const costly = (pattern, reason) => ({ pattern, risk: 'costly', reason });

const PATTERNS = [
  // Deletion
  irreversible(/\bRemove-Item\b/i, 'deletes files (Remove-Item)'),
  irreversible(/\brm\s+-{1,2}[a-z]*[rf]/i, 'deletes files (rm -r/-f)'),
  irreversible(/\bdel\s+\S/i, 'deletes files (del)'),
  irreversible(/\brmdir\s+\/s/i, 'deletes a directory tree (rmdir /s)'),
  irreversible(/\bClear-Content\b/i, 'truncates a file (Clear-Content)'),
  irreversible(/\bFormat-Volume\b/i, 'formats a volume (Format-Volume)'),
  irreversible(/\bos\.(?:remove|unlink|rmdir)\s*\(/i, 'deletes files (os.remove)'),
  irreversible(/\bshutil\.rmtree\s*\(/i, 'deletes a directory tree (shutil.rmtree)'),
  irreversible(/\bfs\.(?:unlink|rm|rmdir)(?:Sync)?\b/i, 'deletes files (fs.unlink/rm)'),
  // Mail
  irreversible(/\bSend-MailMessage\b/i, 'sends mail (Send-MailMessage)'),
  irreversible(/\.Send\s*\(/i, 'sends mail (Outlook COM .Send())'),
  irreversible(/\bsmtplib\b/i, 'sends mail (smtplib)'),
  irreversible(/\bMailItem\b/i, 'composes an Outlook MailItem'),
  // Version control: discarding uncommitted work leaves no copy anywhere
  irreversible(gitCommand('push'), 'publishes commits (git push)'),
  irreversible(gitCommand(String.raw`reset\s+--hard`), 'discards all uncommitted work (git reset --hard)'),
  irreversible(gitCommand(`clean${NOT_DRY_RUN}`), 'permanently deletes untracked files (git clean)'),
  // `git checkout -- .` and `git checkout <path>` overwrite working-tree changes; branch switching stays costly.
  irreversible(gitCommand(String.raw`checkout\s+(?:--\s|\.|\S+\s+--\s)`), 'discards uncommitted changes to files (git checkout -- <path>)'),
  irreversible(gitCommand(`restore${NOT_DRY_RUN}`), 'discards uncommitted changes to files (git restore)'),
  irreversible(gitCommand(String.raw`stash\s+(?:drop|clear)`), 'destroys stashed work (git stash drop/clear)'),
  irreversible(gitCommand(String.raw`branch\s+-[dD]`), 'deletes a branch (git branch -d/-D)'),
  irreversible(gitCommand(String.raw`tag\s+-d`), 'deletes a tag (git tag -d)'),
  irreversible(gitCommand('filter-branch'), 'rewrites history (git filter-branch)'),
  irreversible(gitCommand(String.raw`gc\s+[\s\S]*--prune`), 'destroys unreachable objects, defeating reflog recovery (git gc --prune)'),
  irreversible(/\bgh\s+pr\s+merge\b/i, 'merges a pull request (gh pr merge)'),
  // Package and infrastructure publishing
  irreversible(/\bnpm\s+publish\b/i, 'publishes a package (npm publish)'),
  irreversible(/\bdocker\s+push\b/i, 'publishes an image (docker push)'),
  irreversible(/\bterraform\s+apply\b/i, 'mutates infrastructure (terraform apply)'),
  irreversible(/\bkubectl\s+(?:delete|apply)\b/i, 'mutates a cluster (kubectl delete/apply)'),
  // Mutating HTTP
  irreversible(/(?=[\s\S]*\bInvoke-(?:RestMethod|WebRequest)\b)(?=[\s\S]*-Method\s+["']?(?:POST|PUT|PATCH|DELETE)\b)/i, 'mutating HTTP request (Invoke-RestMethod -Method POST/PUT/PATCH/DELETE)'),
  irreversible(/\bcurl\b[\s\S]{0,400}?(?:-X\s+["']?(?:POST|PUT|PATCH|DELETE)\b|--data(?:-raw|-binary|-urlencode)?\b|-d\s)/i, 'mutating HTTP request (curl -X POST/PUT/PATCH/DELETE or --data)'),
  irreversible(/\brequests\.(?:post|put|patch|delete)\s*\(/i, 'mutating HTTP request (requests.post/put/patch/delete)'),
  irreversible(/\bfetch\s*\([\s\S]{0,400}?\bmethod\s*:\s*["'`]?(?!GET\b)[A-Za-z]/i, 'mutating HTTP request (fetch with a non-GET method)'),
  // System state
  irreversible(/\bStop-Computer\b/i, 'powers off the machine (Stop-Computer)'),
  irreversible(/\bRestart-Computer\b/i, 'reboots the machine (Restart-Computer)'),
  irreversible(/\bshutdown\b/i, 'shuts the machine down (shutdown)'),
  irreversible(/\bSet-ItemProperty\b[\s\S]{0,300}?(?:\bHK(?:LM|CU)\b|HKEY_(?:LOCAL_MACHINE|CURRENT_USER)|\bRegistry::)/i, 'writes the registry (Set-ItemProperty on HKLM/HKCU)'),
  irreversible(/\bNew-ItemProperty\b[\s\S]{0,300}?(?:\bHK(?:LM|CU)\b|HKEY_(?:LOCAL_MACHINE|CURRENT_USER)|\bRegistry::)/i, 'creates a registry value (New-ItemProperty on a registry path)'),
  irreversible(/\bStop-Process\b/i, 'kills a process (Stop-Process)'),
  irreversible(/\btaskkill\b/i, 'kills a process (taskkill)'),
  irreversible(/\bDisable-[A-Za-z]/i, 'disables a system feature (Disable-*)'),
  irreversible(/\bUninstall-[A-Za-z]/i, 'uninstalls software (Uninstall-*)'),
  // Money and messaging endpoints, by hostname
  irreversible(/api\.stripe\.com/i, 'moves money (api.stripe.com)'),
  irreversible(/api\.razorpay\.com/i, 'moves money (api.razorpay.com)'),
  irreversible(/api\.twilio\.com/i, 'sends SMS or places calls (api.twilio.com)'),
  irreversible(/slack\.com\/api\/chat\.postMessage/i, 'posts to Slack (chat.postMessage)'),
  irreversible(/graph\.microsoft\.com\/v1\.0\/me\/sendMail/i, 'sends mail (Microsoft Graph sendMail)'),
  // Costly: undoable, but expensive, slow or noisy
  costly(/(?:\bInvoke-WebRequest\b|\bcurl\b|\brequests\.get\b)[\s\S]{0,400}?(?:-OutFile\b|-o\s)/i, 'bulk download to disk (-OutFile/-o)'),
  costly(/\bwget\b/i, 'bulk download to disk (wget)'),
  costly(/\bnpm\s+(?:install|i)\b/i, 'mutates the machine (npm install)'),
  costly(/\bpip3?\s+install\b/i, 'mutates the machine (pip install)'),
  costly(/\bwinget\s+install\b/i, 'mutates the machine (winget install)'),
  costly(/\bchoco\s+install\b/i, 'mutates the machine (choco install)'),
  costly(gitCommand('commit'), 'local VCS mutation (git commit)'),
  costly(gitCommand('checkout'), 'local VCS mutation (git checkout)'),
  costly(gitCommand('switch'), 'local VCS mutation (git switch)'),
  costly(gitCommand('stash'), 'local VCS mutation (git stash)'),
  costly(gitCommand('rebase'), 'rewrites local history (git rebase)'),
  costly(gitCommand('add'), 'stages changes (git add)'),
  costly(/\bStart-Process\b/i, 'spawns an unobserved process (Start-Process)'),
  costly(/\bsubprocess\b/i, 'spawns an unobserved process (subprocess)'),
  costly(/\bspawn(?:Sync)?\s*\(/i, 'spawns an unobserved process (spawn)'),
  costly(/\bexec(?:Sync|File|FileSync)?\s*\(/i, 'spawns an unobserved process (exec)'),
];

/**
 * Classifies a command or script. Returns { risk, reasons } where reasons are
 * "irreversible: deletes files (rm -r/-f)" style lines, one per matched rule.
 */
export function classify(text) {
  const subject = String(text ?? '');
  const reasons = [];
  let risk = 'safe';
  for (const entry of PATTERNS) {
    if (!entry.pattern.test(subject)) continue;
    reasons.push(`${entry.risk}: ${entry.reason}`);
    if (rank(entry.risk) > rank(risk)) risk = entry.risk;
  }
  return { risk, reasons };
}

/** Only the unrecoverable class stops work for a human. */
export const requiresApproval = (verdict) => verdict.risk === 'irreversible';

/** One-line label for logs and approval cards. */
export function describe(verdict) {
  if (!verdict.reasons.length) return verdict.risk;
  const redundant = `${verdict.risk}: `;
  const parts = verdict.reasons.map((reason) => (reason.startsWith(redundant) ? reason.slice(redundant.length) : reason));
  return `${verdict.risk} — ${parts.join('; ')}`;
}

/** Tools whose input is executable text. File writes are NOT scanned: source code that mentions `shutdown` is not an action. */
const EXECUTING_TOOLS = new Set(['bash', 'eval', 'ssh']);

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => strings(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => strings(item, out));
  return out;
}

/** What an omp tool call is about to execute, or null when the tool does not execute anything. */
export function executableText(toolName, input) {
  return EXECUTING_TOOLS.has(toolName) ? strings(input).join('\n') : null;
}

/**
 * Judges one omp tool call. Returns a block reason for an irreversible action,
 * or null to let it run. Costly actions run: the owner already approved the task.
 */
export function reviewToolCall(toolName, input) {
  const text = executableText(toolName, input);
  if (text === null) return null;
  const verdict = classify(text);
  if (!requiresApproval(verdict)) return null;
  return `Blocked by Kira's safety gate (${describe(verdict)}). Do not retry this or find another way to do it. Finish the rest of the task, then say in your final report exactly what was blocked so the owner can decide.`;
}
