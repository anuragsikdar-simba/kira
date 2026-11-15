// Attends a Google Meet call in the task browser, as the account signed in
// there, with captions on and the camera off. Everything said is read from
// Meet's own live captions and streamed back line by line. With a voice session
// available, Kira also answers aloud when someone says her name (see
// meeting-voice.js); without one she is a silent note-taker.
//
// Meet's page is not an API. Controls are found by their accessible names and
// visible text, never by CSS class names, which change without notice.
import puppeteer from 'puppeteer-core';
import { voiceBridge } from './meeting-voice.js';

const NOTICE_SILENT = 'Kira (AI assistant) is taking notes on this call for the account owner.';
const NOTICE_SPEAKING = 'Kira (AI assistant) is on this call for the account owner: taking notes, and answering if you say "Kira".';
const NOTICE_STAND_IN = 'This is Kira, an AI assistant, standing in for the account owner on this call as a rehearsal. She answers as they would, and takes notes.';
// Captions spell her name several ways.
const NAME = /\b(kira|kiera|keira|kyra|keera|kiara)\b/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Clicks the first visible control whose accessible name or text matches; returns whether one was found. */
const clickControl = (page, pattern) =>
  page.evaluate((source) => {
    const re = new RegExp(source, 'i');
    const el = [...document.querySelectorAll('button, [role=button]')].find(
      (x) => x.getBoundingClientRect().width && (re.test(x.getAttribute('aria-label') || '') || re.test(x.innerText.trim())),
    );
    el?.click();
    return Boolean(el);
  }, pattern.source);

const inCall = (page) => page.evaluate(() => [...document.querySelectorAll('button')].some((b) => /leave call/i.test(b.getAttribute('aria-label') || '')));
const pageText = (page) => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 400));
const hasCaptions = (page) => page.evaluate(() => [...document.querySelectorAll('[role=region]')].some((r) => r.getAttribute('aria-label') === 'Captions'));

async function join(page, link, say) {
  await page.goto(link, { waitUntil: 'domcontentloaded' });
  let asked = false;
  // Up to 10 minutes: a host may take a while to let a waiting participant in.
  for (let waited = 0; waited < 600; waited += 2) {
    if (await inCall(page)) return;
    if (page.url().includes('accounts.google.com')) throw new Error('The task browser is not signed in to Google. Run `npm run browser:login` on this computer.');
    const text = await pageText(page);
    if (/you can't join this video call|check your meeting code|invalid video call name/i.test(text)) throw new Error(`Google Meet refused the link: ${text.slice(0, 140)}`);
    if (/denied your request|no one responded/i.test(text)) throw new Error('Nobody admitted Kira to the meeting.');
    if (!asked && (await clickControl(page, /^(join now|ask to join|switch here)/))) {
      asked = true;
      say('Joining the meeting.');
    } else if (asked && waited % 30 === 0 && /asking to (be let in|join)/i.test(text)) {
      say('Waiting to be let in by the host.');
    }
    await sleep(2000);
  }
  throw new Error('Could not get into the meeting within 10 minutes.');
}

async function turnOnCaptions(page) {
  if (await hasCaptions(page)) return;
  // Current Meet: a "Captions and translation" control opens a tray with the switch. Older Meet: a direct button.
  await clickControl(page, /^captions and translation$/);
  await sleep(1000);
  await page.evaluate(() => {
    const matches = [...document.querySelectorAll('button, [role=button], [role=menuitem], li, span')].filter(
      (x) => x.getBoundingClientRect().width && /^turn on captions$/i.test(x.innerText.trim()),
    );
    // The innermost match is the real control; its ancestors only contain it.
    (matches.at(-1) ?? [...document.querySelectorAll('button')].find((b) => /turn on captions/i.test(b.getAttribute('aria-label') || '')))?.click();
  });
  for (let i = 0; i < 10; i++) {
    if (await hasCaptions(page)) return;
    await sleep(500);
  }
  throw new Error('Could not turn on live captions, so there is nothing to take notes from.');
}

/** Best effort: tell the other participants that Kira is present and what she does. */
async function postNotice(page, notice) {
  try {
    if (!(await clickControl(page, /^chat with everyone$/))) return false;
    // The message box is a textarea in Meet's own page, or a textbox inside an
    // embedded Google Chat frame when the organisation links meeting chat to Chat.
    let box = null;
    for (let attempt = 0; attempt < 16 && !box; attempt++) {
      for (const frame of page.frames()) {
        const candidate = await frame.$('textarea, [role=textbox]').catch(() => null);
        if (candidate && (await candidate.boundingBox())) {
          box = candidate;
          break;
        }
      }
      if (!box) await sleep(500);
    }
    if (!box) return false;
    await box.click();
    await box.type(notice);
    await page.keyboard.press('Enter');
    await sleep(800);
    await clickControl(page, /^(close|chat with everyone)$/);
    return true;
  } catch {
    return false;
  }
}

/** Caption blocks currently on screen, oldest first: [{ id, speaker, text }]. */
const readCaptions = (page) =>
  page.evaluate(() => {
    const region = [...document.querySelectorAll('[role=region]')].find((r) => r.getAttribute('aria-label') === 'Captions');
    if (!region) return null;
    window.__kiraCaptionId ??= 0;
    // A caption block is a child that carries the speaker's avatar.
    return [...region.children]
      .filter((child) => child.querySelector('img'))
      .map((block) => {
        block.dataset.kira ??= String(++window.__kiraCaptionId);
        const [speaker, ...rest] = block.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
        return { id: block.dataset.kira, speaker: speaker || 'Someone', text: rest.join(' ') };
      });
  });

/**
 * Lets in one person who is asking to join, if any; returns who, or null.
 * A lone knock shows an "Admit" button; several collapse into a "guests
 * waiting" control that opens the list, where each has their own.
 */
const admitOne = (page) =>
  page.evaluate(() => {
    const label = (el) => (el.getAttribute('aria-label') || el.innerText).replace(/\s+/g, ' ').trim();
    const controls = [...document.querySelectorAll('button, [role=button]')].filter((el) => el.getBoundingClientRect().width);
    const admit = controls.find((el) => /^admit\b(?! all)/i.test(label(el)));
    if (admit) {
      admit.click();
      return label(admit).replace(/^admit\s*/i, '') || 'someone';
    }
    controls.find((el) => /guests? waiting|waiting to be admitted/i.test(label(el)))?.click();
    return null;
  });

const participantCount = (page) =>
  page.evaluate(() => {
    const badge = [...document.querySelectorAll('button, [role=button]')].find((e) => e.getBoundingClientRect().width && /^\d+$/.test(e.innerText.trim()));
    return badge ? Number(badge.innerText.trim()) : null;
  });

/**
 * Joins `link`, stays until the call ends, everyone else leaves, `maxMinutes`
 * pass or `signal` aborts, and reports through the callbacks:
 *   say(text)        progress for the owner
 *   line(text)       one finished transcript line, "[HH:MM] Speaker: words"
 *   screenshot(b64)  a JPEG of the call, every 20 seconds
 * `voiceSession`, when given, is an async function returning { signedUrl, context }
 * (or { error }); it is called each time Kira needs to start talking.
 * Resolves with { minutes, lines, ended }.
 */
export async function attendMeeting({ link, browserUrl, say, line, screenshot, signal, voiceSession, avatarScript, continuous = false, admitGuests = false, maxMinutes = 180 }) {
  const browser = await puppeteer.connect({ browserURL: browserUrl, defaultViewport: { width: 1280, height: 800 } });
  // This computer's own camera and microphone are never used. The "microphone" Meet gets is Kira's voice, and the
  // "camera" (only when avatarScript is given) is her avatar.
  await browser.defaultBrowserContext().overridePermissions(new URL(link).origin, voiceSession ? (avatarScript ? ['microphone', 'camera'] : ['microphone']) : []);
  const page = await browser.newPage();
  if (voiceSession) {
    // Meet's content policy would block the connection to the voice service.
    await page.setBypassCSP(true);
    await page.exposeFunction('__kiraVoiceSession', () => voiceSession().catch((err) => ({ error: err.message })));
    await page.exposeFunction('__kiraLog', (text) => say(`Voice: ${text}`));
    if (avatarScript) await page.evaluateOnNewDocument(avatarScript);
    await page.evaluateOnNewDocument(voiceBridge);
  }
  const started = Date.now();
  let lines = 0;
  try {
    await join(page, link, say);
    await turnOnCaptions(page);
    const told = await postNotice(page, !voiceSession ? NOTICE_SILENT : continuous ? NOTICE_STAND_IN : NOTICE_SPEAKING);
    const manner = !voiceSession ? '' : continuous ? ', and I am in the conversation' : ', and I will answer when someone says my name';
    say(`In the meeting, captions on${manner}. ${told ? 'Told the participants in the meeting chat.' : '(Could not post a notice in the meeting chat.)'}`);
    const recent = []; // the last few finished lines, as context when Kira is addressed
    if (continuous) await page.evaluate(() => (window.__kira.always = true));
    let voiceProblem = null;

    // A speaker's caption block keeps growing and being corrected while they talk.
    // Text is released once it has stopped changing, so each line is said once.
    const blocks = new Map(); // id -> { speaker, text, released, changedAt }
    const release = (block, force) => {
      if (block.text === block.released || (!force && Date.now() - block.changedAt < 4000)) return;
      const fresh = block.text.startsWith(block.released) ? block.text.slice(block.released.length).trim() : block.text;
      block.released = block.text;
      if (!fresh) return;
      lines++;
      line(`[${clock()}] ${block.speaker}: ${fresh}`);
      recent.push(`${block.speaker}: ${fresh}`);
      if (recent.length > 12) recent.shift();
    };

    let ended = 'the call ended';
    let othersSeen = false;
    let aloneSince = Date.now();
    for (let tick = 0; ; tick++) {
      if (signal.aborted) {
        ended = 'you asked me to leave';
        break;
      }
      if (!(await inCall(page))) break;
      if ((Date.now() - started) / 60_000 > maxMinutes) {
        ended = `the ${maxMinutes}-minute limit was reached`;
        break;
      }
      const count = await participantCount(page);
      if (count !== null && count > 1) {
        othersSeen = true;
        aloneSince = Date.now();
      }
      // Alone: wait 15 minutes for the others to arrive, 2 minutes after they have all gone.
      if (Date.now() - aloneSince > (othersSeen ? 2 : 15) * 60_000) {
        ended = othersSeen ? 'everyone else left' : 'nobody else joined';
        break;
      }

      if (admitGuests && tick % 2 === 0) {
        const who = await admitOne(page);
        if (who) say(`Let ${who} into the call.`);
      }

      // Standing in: the voice session stays up for the whole call, and is reopened if it drops.
      if (continuous && tick % 5 === 0 && (await page.evaluate(() => (window.__kira.ws?.readyState ?? 3) > 1))) {
        const state = await page.evaluate((context) => window.__kira.wake(context), recent.join('\n'));
        const problem = state === 'connecting' || state === 'listening' ? null : state;
        if (problem && problem !== voiceProblem) say(`I cannot speak right now (${problem}); still taking notes.`);
        voiceProblem = problem;
      }

      const current = (await readCaptions(page)) ?? [];
      for (const [index, { id, speaker: shown, text }] of current.entries()) {
        // Meet labels this browser's own speech "You"; in this call that is Kira talking.
        const speaker = shown === 'You' ? 'Kira' : shown;
        const block = blocks.get(id) ?? { speaker, text: '', released: '', changedAt: Date.now(), heardUpTo: 0 };
        if (text !== block.text) Object.assign(block, { text, changedAt: Date.now() });
        blocks.set(id, block);
        // Someone else said her name: start (or keep) listening and answer.
        if (voiceSession && !continuous && speaker !== 'Kira' && NAME.test(text.slice(block.heardUpTo))) {
          block.heardUpTo = text.length;
          const state = await page.evaluate((context) => window.__kira.wake(context), [...recent, `${speaker}: ${text}`].join('\n'));
          if (state !== 'listening') say(state === 'connecting' ? `${speaker} addressed me; answering.` : `${speaker} addressed me, but I could not answer (${state}).`);
        }
        // Anything but the newest block is finished: someone else has started speaking.
        release(block, index < current.length - 1);
      }
      if (tick % 20 === 0) screenshot(await page.screenshot({ type: 'jpeg', quality: 55, encoding: 'base64' }));
      await sleep(1000);
    }
    for (const block of blocks.values()) release(block, true);
    await clickControl(page, /^leave call$/);
    return { minutes: Math.max(1, Math.round((Date.now() - started) / 60_000)), lines, ended };
  } finally {
    await page.close().catch(() => {});
    await browser.disconnect();
  }
}
