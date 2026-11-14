import { randomId } from './crypto.js';
import { audit, db, now } from './db.js';
import { notify, publish } from './events.js';
import { postStatus } from './thread.js';
import { toolByName } from './tools.js';

const view = (row) => row && { ...row, args: JSON.parse(row.args) };

export const getApproval = (id) => view(db.prepare('SELECT * FROM approvals WHERE id = ?').get(id));
export const listApprovals = (limit = 40) =>
  db.prepare("SELECT * FROM approvals ORDER BY (status = 'pending') DESC, created_at DESC LIMIT ?").all(limit).map(view);

/** Parks a gated tool call. Nothing runs until the owner approves these exact arguments. */
export function requestApproval(tool, args) {
  const id = randomId();
  const summary = tool.summarize(args);
  db.prepare("INSERT INTO approvals (id, tool, args, summary, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
    .run(id, tool.name, JSON.stringify(args), summary, now());
  audit('kira', 'approval_requested', { id, tool: tool.name });
  const approval = getApproval(id);
  publish('approval', approval);
  notify({ title: 'Kira needs your approval', body: summary.slice(0, 160), tag: `approval-${id}`, view: 'approvals' });
  return approval;
}

function settle(id, status, result) {
  db.prepare('UPDATE approvals SET status = ?, result = ? WHERE id = ?').run(status, result, id);
  const approval = getApproval(id);
  publish('approval', approval);
  return approval;
}

/** Returns the updated approval, or null if it was not pending (already decided elsewhere). */
export async function decideApproval(id, approve, deviceId) {
  // Single atomic claim: two devices tapping Approve cannot send the email twice.
  const claimed = db
    .prepare("UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'")
    .run(approve ? 'approved' : 'rejected', now(), deviceId, id);
  if (!claimed.changes) return null;
  audit(deviceId, approve ? 'approval_approved' : 'approval_rejected', { id });
  const approval = getApproval(id);
  if (!approve) {
    publish('approval', approval);
    return approval;
  }
  // What was approved, in the card's own first lines ("Send email / To: …").
  const what = approval.summary.split('\n').filter(Boolean).slice(0, 2).join(', ');
  try {
    const tool = toolByName.get(approval.tool);
    const result = await tool.run(approval.args, { approvalId: id });
    audit('kira', 'approval_executed', { id, tool: approval.tool });
    // Tasks and meetings report for themselves when they finish.
    if (!tool.reportsLater) postStatus(`Done, as you approved: ${what}`);
    return settle(id, 'executed', JSON.stringify(result));
  } catch (err) {
    audit('kira', 'approval_failed', { id, error: err.message });
    postStatus(`You approved this, but it failed: ${what}\n\n${err.message}`);
    return settle(id, 'failed', err.message);
  }
}

export async function rejectAllPending(deviceId) {
  const pending = db.prepare("SELECT id FROM approvals WHERE status = 'pending'").all();
  for (const { id } of pending) await decideApproval(id, false, deviceId);
  return pending.length;
}
