// The task browser: one Chrome profile that belongs to Kira on this computer.
//
// omp normally gives every run a throwaway browser, so nothing stays signed
// in. Tasks are pointed at this profile instead. The owner signs in to their
// accounts once, in a visible window (`npm run browser:login`); after that the
// same profile runs hidden for tasks, so the owner's screen is left alone.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, globSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = Number(process.env.KIRA_BROWSER_PORT || 9333);
const HOME = path.join(os.homedir(), '.kira');
const PROFILE = path.resolve(process.env.KIRA_BROWSER_PROFILE || path.join(HOME, 'browser-profile'));
// Present while the owner has the profile open for sign-in; a profile cannot be open twice.
const LOGIN_LOCK = path.join(HOME, 'browser-login.lock');

export const TASK_BROWSER_URL = `http://127.0.0.1:${PORT}`;

/** KIRA_CHROME_BIN, else the Chrome that omp downloaded, else an installed Chrome or Edge. */
export function findChrome() {
  if (process.env.KIRA_CHROME_BIN) return process.env.KIRA_CHROME_BIN;
  const ompChrome = path.join(os.homedir(), '.omp', 'puppeteer', 'chrome');
  const candidates = {
    darwin: [
      ...globSync(path.join(ompChrome, '*', 'chrome-*', '*.app', 'Contents', 'MacOS', '*')),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
    win32: [
      ...globSync(path.join(ompChrome, '*', 'chrome-win*', 'chrome.exe')),
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ],
    linux: [...globSync(path.join(ompChrome, '*', 'chrome-linux*', 'chrome')), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  }[process.platform] ?? [];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

// Identical in hidden and visible mode, so cookies written in one are readable
// in the other. The mock keychain keeps the hidden browser from waiting on a
// macOS keychain prompt that nobody can see.
const commonFlags = () => [
  `--user-data-dir=${PROFILE}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--password-store=basic',
  '--use-mock-keychain',
  '--window-size=1280,900',
  // Lets Kira's voice play in a meeting without a click on the page first.
  '--autoplay-policy=no-user-gesture-required',
];

const version = () =>
  fetch(`${TASK_BROWSER_URL}/json/version`, { signal: AbortSignal.timeout(1500) })
    .then((res) => res.json())
    .catch(() => null);

const PLATFORM_TOKEN = { darwin: 'Macintosh; Intel Mac OS X 10_15_7', win32: 'Windows NT 10.0; Win64; x64', linux: 'X11; Linux x86_64' };

/**
 * Hidden Chrome announces itself as "HeadlessChrome", which some sites treat
 * as a robot and sign out. This is the user agent the same Chrome sends when
 * visible, or null if its version cannot be read (the default is then kept).
 */
function ordinaryUserAgent(chrome) {
  try {
    const major = /(\d+)\.\d+\.\d+\.\d+/.exec(execFileSync(chrome, ['--version'], { encoding: 'utf8', timeout: 5000 }))?.[1];
    const platform = PLATFORM_TOKEN[process.platform];
    return major && platform ? `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` : null;
  } catch {
    return null;
  }
}

/**
 * Makes sure the hidden task browser is running and returns its address, or
 * null when this computer has no Chrome to run (tasks then use omp's own
 * throwaway browser). Throws while the owner has it open for sign-in.
 */
export async function ensureTaskBrowser() {
  if (process.env.KIRA_TASK_BROWSER === 'off') return null;
  if (existsSync(LOGIN_LOCK)) throw new Error('The task browser is open for sign-in on this computer. Close that window, then run the task again.');
  if (await version()) return TASK_BROWSER_URL;
  const chrome = findChrome();
  if (!chrome) return null;
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  const flags = [...commonFlags(), '--headless=new', `--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1'];
  const userAgent = ordinaryUserAgent(chrome);
  if (userAgent) flags.push(`--user-agent=${userAgent}`);
  // A failed launch surfaces as the timeout below, with the path in the message.
  spawn(chrome, [...flags, 'about:blank'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await version()) return TASK_BROWSER_URL;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The task browser did not start (${chrome})`);
}

/** Closes every page a task left open, so the next task starts clean and memory does not creep up. */
export async function closeTaskTabs() {
  const targets = await fetch(`${TASK_BROWSER_URL}/json/list`, { signal: AbortSignal.timeout(3000) })
    .then((res) => res.json())
    .catch(() => []);
  await Promise.all(targets.filter((t) => t.type === 'page').map((t) => fetch(`${TASK_BROWSER_URL}/json/close/${t.id}`).catch(() => {})));
}

async function stopTaskBrowser() {
  const info = await version();
  if (!info) return;
  await new Promise((resolve) => {
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })));
    ws.on('close', resolve);
    ws.on('error', resolve);
  });
  // The profile stays locked until the process has really gone.
  for (let attempt = 0; attempt < 40 && (await version()); attempt++) await new Promise((resolve) => setTimeout(resolve, 250));
}

/**
 * Opens the task browser as a normal window so the owner can sign in to
 * websites. Resolves when they close it; tasks are held off meanwhile.
 */
export async function openForSignIn(url) {
  const chrome = findChrome();
  if (!chrome) throw new Error('No Chrome found on this computer. Install Google Chrome, or set KIRA_CHROME_BIN.');
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  writeFileSync(LOGIN_LOCK, String(process.pid));
  try {
    await stopTaskBrowser();
    await new Promise((resolve, reject) => {
      // The debugging port is only so this script can tell when the last window is closed:
      // on macOS, closing the window leaves the application running.
      const child = spawn(chrome, [...commonFlags(), `--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1', url], { stdio: 'ignore' });
      let opened = false;
      const watch = setInterval(async () => {
        const targets = await fetch(`${TASK_BROWSER_URL}/json/list`, { signal: AbortSignal.timeout(1500) }).then((res) => res.json()).catch(() => null);
        if (!targets) return;
        const pages = targets.filter((t) => t.type === 'page').length;
        if (pages) opened = true;
        else if (opened) stopTaskBrowser();
      }, 1000);
      child.on('error', reject);
      child.on('exit', () => {
        clearInterval(watch);
        resolve();
      });
    });
  } finally {
    rmSync(LOGIN_LOCK, { force: true });
  }
}
