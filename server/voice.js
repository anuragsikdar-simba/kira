import { executeTool, meetingContext, recordVoiceMessage, voiceContext } from './brain.js';
import { config, voiceConfigured } from './config.js';
import { audit } from './db.js';
import { HttpError } from './http.js';
import { TOOLS, toolByName } from './tools.js';

// Voice runs on an ElevenLabs Realtime model: it hears, thinks and speaks on
// their side. Kira's side of the bargain is everything that must not live
// there: the session grant, live context, tool execution (with the approval
// gate) and the shared transcript.

/** A short-lived URL that opens one conversation with `agentId`. The API key never leaves the server. */
async function signedUrl(agentId) {
  const res = await fetch(`${config.voice.apiBase}/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`, {
    headers: { 'xi-api-key': config.voice.apiKey },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.signed_url) throw new HttpError(502, `ElevenLabs refused a session (${res.status})`);
  return body.signed_url;
}

/** Everything the PWA needs to open one voice call with the owner. */
export async function voiceSession() {
  if (!voiceConfigured) throw new HttpError(503, 'Voice is not configured. Run `npm run voice:setup` on the server.');
  return { signedUrl: await signedUrl(config.voice.agentId), context: voiceContext(), tools: TOOLS.map((tool) => tool.name) };
}

/**
 * A voice for Kira inside a meeting. A different agent from the owner's
 * assistant: other people are talking to it, so it has no tools and is told
 * only what the owner put in the brief.
 */
export async function meetingVoiceSession(task) {
  if (!config.voice.apiKey || !config.voice.meetingAgentId) throw new Error('the meeting voice is not set up (run `npm run voice:setup` on the server)');
  return { signedUrl: await signedUrl(config.voice.meetingAgentId), context: meetingContext(task) };
}

/** A tool call relayed from the voice model by a paired device. Gated tools still only create an approval. */
export async function voiceToolCall(name, args, deviceId) {
  if (!toolByName.has(name)) throw new HttpError(404, `Unknown tool ${name}`);
  audit(deviceId, 'voice_tool_call', { tool: name });
  return executeTool(name, args);
}

export function voiceTranscript(role, text) {
  const clean = String(text || '').trim().slice(0, 8000);
  if (!['user', 'assistant'].includes(role) || !clean) throw new HttpError(400, 'Expected { role: "user" | "assistant", text }');
  recordVoiceMessage(role, clean);
}
