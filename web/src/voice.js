// Loaded on demand: pulls in the ElevenLabs SDK only when the owner starts talking.
import { Conversation, stripAudioTags } from '@elevenlabs/client';

/**
 * Opens a live voice call with the ElevenLabs Realtime model. Audio flows
 * browser ↔ ElevenLabs. Two things are relayed to the Kira server so it stays
 * in charge: every tool call the model makes (the server runs it, or parks it
 * for approval) and every spoken line (the shared transcript).
 *
 * `post(path, body)` is the app's authenticated JSON POST.
 */
export async function startVoice({ session, post, onStatus, onMode, onEnd, onError }) {
  // Ask for the microphone up front so a denial is a clear error, not a silent call.
  const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
  probe.getTracks().forEach((track) => track.stop());

  const relayed = new Set();
  const clientTools = Object.fromEntries(
    session.tools.map((name) => [
      name,
      async (parameters) => {
        try {
          return (await post('/api/voice/tool', { name, arguments: parameters ?? {} })).result;
        } catch (err) {
          // The model must hear about failures, or it will claim success.
          return JSON.stringify({ error: err.message });
        }
      },
    ]),
  );

  return Conversation.startSession({
    signedUrl: session.signedUrl,
    connectionType: 'websocket',
    dynamicVariables: { kira_context: session.context },
    clientTools,
    onMessage: ({ message, role, response_id: responseId, event_id: eventId }) => {
      // The SDK can resend a line; record each one once.
      const key = `${role}:${responseId ?? eventId}`;
      if (!message || relayed.has(key)) return;
      relayed.add(key);
      // Keep only real speech: no stage directions, no "..." placeholders for silence.
      const text = stripAudioTags(message).trim();
      if (!/[\p{L}\p{N}]/u.test(text)) return;
      post('/api/voice/transcript', { role: role === 'user' ? 'user' : 'assistant', text }).catch(() => {});
    },
    onStatusChange: ({ status }) => onStatus(status),
    onModeChange: ({ mode }) => onMode(mode),
    onDisconnect: () => onEnd(),
    onError: (message) => onError(String(message)),
  });
}
