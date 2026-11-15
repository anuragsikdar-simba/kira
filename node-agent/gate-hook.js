// omp extension, loaded into every task with `--hook`. omp runs `tool_call`
// handlers before a tool executes, and a `{ block: true }` return stops it, so
// this is prevention, not a tripwire. The task itself was approved by the owner;
// this stops the unrecoverable actions inside it that the owner never saw.
import { reviewToolCall } from '../shared/gate.js';

export default function gate(pi) {
  pi.on('tool_call', async (event) => {
    const reason = reviewToolCall(event.toolName, event.input ?? {});
    return reason ? { block: true, reason } : undefined;
  });
}
