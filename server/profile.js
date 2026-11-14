// The owner's professional profile (a resume, in plain text). Kira uses it when
// she represents the owner: it is shared with a meeting only when the owner
// says so for that meeting. Encrypted at rest like the other personal data.
import { seal, unseal } from './crypto.js';
import { audit, kvDel, kvGet, kvSet } from './db.js';

const KEY = 'profile';
const MAX = 20_000;

export function getProfile() {
  const stored = kvGet(KEY);
  return stored ? unseal(stored) : null;
}

export function saveProfile(text, actor) {
  const clean = String(text || '').trim();
  if (clean.length < 40) throw new Error('That is too short to be a profile; give the full text');
  if (clean.length > MAX) throw new Error(`A profile can be at most ${MAX} characters; this is ${clean.length}`);
  kvSet(KEY, seal(clean));
  audit(actor, 'profile_saved', { characters: clean.length });
  return { saved: true, characters: clean.length };
}

export function deleteProfile(actor) {
  kvDel(KEY);
  audit(actor, 'profile_deleted');
}
