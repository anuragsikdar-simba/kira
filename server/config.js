import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const port = Number(env.PORT || 8787);

if (!env.KIRA_SECRET || env.KIRA_SECRET.length < 32) {
  console.error('KIRA_SECRET is missing or shorter than 32 characters. Run `npm run setup` first.');
  process.exit(1);
}

export const config = {
  port,
  publicUrl: (env.KIRA_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  dataDir: path.resolve(ROOT, env.KIRA_DATA_DIR || 'data'),
  secret: env.KIRA_SECRET,
  ownerName: env.KIRA_OWNER_NAME || 'the owner',
  timezone: env.KIRA_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
  // Background learning from the owner's own words. `off` stops it entirely.
  learn: env.KIRA_LEARN !== 'off',
  llm: {
    baseUrl: (env.KIRA_LLM_BASE_URL || '').replace(/\/+$/, ''),
    apiKey: env.KIRA_LLM_API_KEY || '',
    model: env.KIRA_LLM_MODEL || '',
  },
  voice: {
    apiBase: (env.ELEVENLABS_API_BASE || 'https://api.elevenlabs.io').replace(/\/+$/, ''),
    apiKey: env.ELEVENLABS_API_KEY || '',
    agentId: env.ELEVENLABS_AGENT_ID || '',
    meetingAgentId: env.ELEVENLABS_MEETING_AGENT_ID || '',
    voiceId: env.ELEVENLABS_VOICE_ID || '',
    realtimeModel: env.ELEVENLABS_REALTIME_MODEL || 'eleven_realtime_v1_max',
  },
  google: {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
  },
};

export const llmConfigured = Boolean(config.llm.baseUrl && config.llm.model);
export const voiceConfigured = Boolean(config.voice.apiKey && config.voice.agentId);
export const googleConfigured = Boolean(config.google.clientId && config.google.clientSecret);
