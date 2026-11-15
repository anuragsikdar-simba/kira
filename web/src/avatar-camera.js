// Bundled to node-agent/assets/avatar-camera.js and injected into a Google Meet
// page (see meeting.js). It turns the avatar into a camera: the voice bridge
// calls __kiraAvatarCamera() when Meet asks for a video device, and gets a live
// video stream of the avatar whose mouth follows Kira's voice.
import { mountAvatar } from './avatar.js';

window.__kiraAvatarCamera = (isSpeaking, level) => {
  // Laid out at full size but transparent: display:none would stop it rendering.
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:360px;opacity:0;pointer-events:none;z-index:-1';
  document.documentElement.append(host);
  const avatar = mountAvatar({ getOutputVolume: level, getInputVolume: () => 0, pixelRatio: 1 });
  avatar.el.style.cssText = 'width:640px;height:360px';
  host.append(avatar.el);
  setInterval(() => avatar.setMode(isSpeaking() ? 'speaking' : 'listening'), 100);
  return avatar.canvas.captureStream(30);
};
