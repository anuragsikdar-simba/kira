// Creates (or updates) Kira's two ElevenLabs voice agents, both on a Realtime
// speech-to-speech model:
//   - the assistant you talk to in the app, with one client tool per Kira tool
//     (the PWA relays those tool calls to this control plane, which executes them);
//   - the meeting voice, which speaks in video calls, with no tools at all.
// Re-run after changing tools, the prompts, the voice or the model.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { meetingAgentPrompt, voiceAgentPrompt } from '../server/brain.js';
import { config, ROOT } from '../server/config.js';
import { TOOLS } from '../server/tools.js';

const { apiBase, apiKey, voiceId, agentId, meetingAgentId, realtimeModel } = config.voice;
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (!apiKey) fail('Set ELEVENLABS_API_KEY in .env first.');

async function call(method, pathname, body) {
  const res = await fetch(`${apiBase}${pathname}`, {
    method,
    headers: { 'xi-api-key': apiKey, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ElevenLabs ${method} ${pathname} failed (${res.status}): ${JSON.stringify(data.detail ?? data)}`);
  return data;
}

/** Kira's JSON Schema → the ElevenLabs tool schema, where every node carries a description. */
function toElevenLabsSchema(schema, inherited) {
  const description = schema.description ?? inherited;
  if (schema.type === 'object') {
    return {
      type: 'object',
      description,
      required: schema.required ?? [],
      properties: Object.fromEntries(Object.entries(schema.properties).map(([key, prop]) => [key, toElevenLabsSchema(prop)])),
    };
  }
  if (schema.type === 'array') return { type: 'array', description, items: toElevenLabsSchema(schema.items, description) };
  return { type: schema.type, description };
}

const toolParameters = (parameters) => (Object.keys(parameters.properties).length ? toElevenLabsSchema(parameters) : undefined);

try {
  const previousToolIds = agentId ? ((await call('GET', `/v1/convai/agents/${agentId}`)).conversation_config?.agent?.prompt?.tool_ids ?? []) : [];

  const toolIds = [];
  for (const tool of TOOLS) {
    const created = await call('POST', '/v1/convai/tools', {
      tool_config: {
        type: 'client',
        name: tool.name,
        description: tool.description,
        // The model waits for Kira's result (or the "waiting for approval" notice) before speaking.
        expects_response: true,
        response_timeout_secs: 30,
        // No "I will now…" before the call: Kira speaks once, after she knows the outcome.
        pre_tool_speech: 'off',
        parameters: toolParameters(tool.parameters),
      },
    });
    toolIds.push(created.id);
  }

  const speech = {
    conversation: { max_duration_seconds: 3600 },
    tts: {
      ...(voiceId && { voice_id: voiceId }),
      // 24 kHz instead of the telephone-grade 16 kHz default.
      agent_output_audio_format: 'pcm_24000',
      // Off: the model otherwise writes stage directions like [friendly] into what it says.
      expressive_mode: false,
    },
  };

  /** Updates the agent if `id` is set; otherwise creates it and records its id in .env under `envKey`. */
  async function upsertAgent(envKey, id, name, conversationConfig) {
    if (id) {
      await call('PATCH', `/v1/convai/agents/${id}`, { conversation_config: conversationConfig });
      return `Updated ${name} (${id})`;
    }
    const agent = await call('POST', '/v1/convai/agents/create', {
      name,
      conversation_config: conversationConfig,
      // Calls only start from a signed URL minted by the control plane.
      platform_settings: { auth: { enable_auth: true } },
    });
    const envFile = path.join(ROOT, '.env');
    const env = readFileSync(envFile, 'utf8');
    const line = new RegExp(`^${envKey}=.*$`, 'm');
    writeFileSync(envFile, line.test(env) ? env.replace(line, `${envKey}=${agent.agent_id}`) : `${env.trimEnd()}\n${envKey}=${agent.agent_id}\n`);
    return `Created ${name} (${agent.agent_id}), saved to .env as ${envKey}; restart the server`;
  }

  console.log(
    await upsertAgent('ELEVENLABS_AGENT_ID', agentId, 'Kira', {
      ...speech,
      realtime_model: realtimeModel,
      agent: { first_message: '', language: 'en', prompt: { prompt: voiceAgentPrompt(), tool_ids: toolIds, timezone: config.timezone } },
      // Never nudge the owner after a silence ("are you still there?"): wait for them to speak.
      turn: { turn_timeout: -1 },
    }),
    `- ${realtimeModel}, ${toolIds.length} tools.`,
  );
  // The assistant now points at the new tools; the old copies are orphans.
  for (const id of previousToolIds) {
    await call('DELETE', `/v1/convai/tools/${id}`).catch((err) => console.warn(`Could not delete old tool ${id}: ${err.message}`));
  }

  console.log(
    await upsertAgent('ELEVENLABS_MEETING_AGENT_ID', meetingAgentId, 'Kira (meetings)', {
      ...speech,
      realtime_model: realtimeModel,
      agent: { first_message: '', language: 'en', prompt: { prompt: meetingAgentPrompt(), tool_ids: [], timezone: config.timezone } },
      // In a group, wait for people to finish; never fill a silence.
      turn: { turn_timeout: -1, turn_eagerness: 'patient' },
    }),
    `- ${realtimeModel}, no tools.`,
  );
} catch (err) {
  fail(err.message);
}
