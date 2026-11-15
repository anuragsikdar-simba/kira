// Runs INSIDE the Google Meet page (injected before the page's own scripts).
// It gives Kira a mouth and ears in the call:
//
//   mouth  Meet asks the browser for a microphone and is handed a virtual one.
//          Whatever the ElevenLabs voice says is played into it.
//   ears   The audio of the other participants is tapped, resampled to 16 kHz
//          and streamed to ElevenLabs.
//
// Two ways of taking part:
//   when named (default)  She listens only for a short while after someone says
//          her name. The voice session opens when she is first addressed and
//          closes after a minute of not being spoken to, so the rest of the
//          meeting never leaves this computer as audio and an hour-long meeting
//          does not cost an hour of voice time.
//   always (`__kira.always`)  She is in the conversation throughout, for a
//          one-to-one rehearsal where every question is for her.
//
// Must stay self-contained: it is serialised and evaluated in the page.
export function voiceBridge() {
  const LISTEN_AFTER_NAME_MS = 15_000; // how long Kira keeps listening after her name
  const LISTEN_AFTER_REPLY_MS = 12_000; // …and after she finishes answering, for a follow-up
  const HANG_UP_AFTER_MS = 60_000;
  const CHUNK = 4096; // samples per chunk at 16 kHz ≈ a quarter of a second
  const PREROLL_CHUNKS = 24; // ≈ 6 s: the question usually starts before the name is recognised
  const SILENCE = btoa(String.fromCharCode(...new Uint8Array(CHUNK * 2)));

  const K = (window.__kira = { always: false, ws: null, ready: false, listenUntil: 0, preroll: [], tapped: new WeakSet(), playing: [], playHead: 0, outRate: 16000 });
  const media = navigator.mediaDevices;

  // --- mouth: a virtual microphone ---------------------------------------
  let out;
  let mic;
  let meter;
  const mouth = () => {
    if (!out) {
      out = new AudioContext({ sampleRate: 48000 });
      mic = out.createMediaStreamDestination();
      // Measures her speech without playing it on this computer: the analyser ends in a muted gain.
      meter = out.createAnalyser();
      meter.fftSize = 512;
      const mute = out.createGain();
      mute.gain.value = 0;
      meter.connect(mute).connect(out.destination);
    }
    return mic;
  };
  /** 0..1, how loud her voice is right now. */
  K.level = () => {
    if (!meter) return 0;
    const samples = new Uint8Array(meter.fftSize);
    meter.getByteTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) sum += ((s - 128) / 128) ** 2;
    return Math.min(1, Math.sqrt(sum / samples.length) * 3);
  };
  // --- face: a virtual camera, when the avatar script was injected --------
  const hasAvatar = () => typeof window.__kiraAvatarCamera === 'function';
  const face = () => {
    K.cam ??= window.__kiraAvatarCamera(() => K.playing.length > 0, () => K.level());
    // A clone per request: Meet stops the tracks it is given when the camera is switched off.
    return K.cam.clone().getVideoTracks();
  };
  const realEnumerate = media.enumerateDevices.bind(media);
  media.enumerateDevices = async () => [
    ...(await realEnumerate()).filter((device) => device.kind !== 'audioinput' && !(hasAvatar() && device.kind === 'videoinput')),
    { deviceId: 'kira-voice', groupId: 'kira', kind: 'audioinput', label: 'Kira voice', toJSON() { return this; } },
    ...(hasAvatar() ? [{ deviceId: 'kira-face', groupId: 'kira', kind: 'videoinput', label: 'Kira', toJSON() { return this; } }] : []),
  ];
  const realGetUserMedia = media.getUserMedia.bind(media);
  media.getUserMedia = async (constraints) => {
    const video = constraints?.video && hasAvatar() ? face() : [];
    if (constraints?.audio) return video.length ? new MediaStream([...mouth().stream.getAudioTracks(), ...video]) : mouth().stream;
    return video.length ? new MediaStream(video) : realGetUserMedia(constraints);
  };

  function speak(base64) {
    mouth();
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    const buffer = out.createBuffer(1, pcm.length, K.outRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const source = out.createBufferSource();
    source.buffer = buffer;
    source.connect(mic);
    source.connect(meter);
    const at = Math.max(out.currentTime + 0.05, K.playHead);
    source.start(at);
    K.playHead = at + buffer.duration;
    K.playing.push(source);
    source.onended = () => K.playing.splice(K.playing.indexOf(source), 1);
    // Stay attentive until a little after she stops talking.
    K.listenUntil = Math.max(K.listenUntil, Date.now() + (K.playHead - out.currentTime) * 1000 + LISTEN_AFTER_REPLY_MS);
  }

  function stopSpeaking() {
    for (const source of K.playing) {
      try {
        source.stop();
      } catch {}
    }
    K.playing = [];
    K.playHead = 0;
  }

  // --- ears: the other participants' audio --------------------------------
  let ears;
  let tap;
  function listenTo(stream) {
    if (!ears) {
      ears = new AudioContext({ sampleRate: 16000 });
      tap = ears.createScriptProcessor(CHUNK, 1, 1);
      const mute = ears.createGain();
      mute.gain.value = 0;
      tap.connect(mute).connect(ears.destination);
      tap.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) pcm[i] = Math.max(-1, Math.min(1, input[i])) * 0x7fff;
        const bytes = new Uint8Array(pcm.buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
        const chunk = btoa(binary);
        K.preroll.push(chunk);
        if (K.preroll.length > PREROLL_CHUNKS) K.preroll.shift();
        if (K.ready) K.ws.send(JSON.stringify({ user_audio_chunk: K.always || Date.now() < K.listenUntil ? chunk : SILENCE }));
      };
    }
    ears.createMediaStreamSource(stream).connect(tap);
  }
  K.listenTo = listenTo; // also lets a test feed in a recording
  K.speak = speak; // …and play one back

  // Meet plays the other participants through <audio> elements.
  setInterval(() => {
    for (const element of document.querySelectorAll('audio')) {
      const stream = element.srcObject;
      if (stream instanceof MediaStream && stream.getAudioTracks().length && !K.tapped.has(stream)) {
        K.tapped.add(stream);
        listenTo(stream);
      }
    }
    if (K.ready && !K.always && Date.now() > K.listenUntil + HANG_UP_AFTER_MS) K.ws.close();
  }, 1000);

  // --- the voice session ---------------------------------------------------
  /** Someone said Kira's name. `recent` is the last few caption lines, for context. */
  K.wake = async (recent) => {
    await out?.resume();
    await ears?.resume();
    K.listenUntil = Math.max(K.listenUntil, Date.now() + LISTEN_AFTER_NAME_MS);
    if (K.ws && K.ws.readyState <= 1) {
      if (K.ready && recent) K.ws.send(JSON.stringify({ type: 'contextual_update', text: `Just said in the meeting:\n${recent}` }));
      return 'listening';
    }
    const session = await window.__kiraVoiceSession();
    if (session.error) return `no voice: ${session.error}`;
    const ws = (K.ws = new WebSocket(session.signedUrl));
    ws.onopen = () =>
      ws.send(JSON.stringify({ type: 'conversation_initiation_client_data', dynamic_variables: { kira_context: `${session.context}\n\n# Said just before you were addressed\n${recent || '(nothing yet)'}` } }));
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'conversation_initiation_metadata') {
        const formats = message.conversation_initiation_metadata_event;
        K.outRate = Number(/(\d+)$/.exec(formats.agent_output_audio_format)?.[1]) || 16000;
        if (formats.user_input_audio_format !== 'pcm_16000') window.__kiraLog(`unexpected input format ${formats.user_input_audio_format}`);
        K.ready = true;
        // What was said in the seconds before her name was recognised, then live audio.
        for (const chunk of K.preroll) ws.send(JSON.stringify({ user_audio_chunk: chunk }));
      } else if (message.type === 'audio') {
        speak(message.audio_event.audio_base_64);
      } else if (message.type === 'interruption') {
        stopSpeaking();
      } else if (message.type === 'ping') {
        setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'pong', event_id: message.ping_event.event_id })), message.ping_event.ping_ms || 0);
      } else if (message.type === 'client_tool_call') {
        ws.send(JSON.stringify({ type: 'client_tool_result', tool_call_id: message.client_tool_call.tool_call_id, result: 'Tools are not available inside a meeting.', is_error: true }));
      }
    };
    ws.onclose = (event) => {
      K.ready = false;
      if (event.code !== 1000 && event.code !== 1005) window.__kiraLog(`voice session closed (${event.code} ${event.reason})`);
    };
    ws.onerror = () => window.__kiraLog('voice session connection error');
    return 'connecting';
  };
}
