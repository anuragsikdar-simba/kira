// Keeps Kira running: starts at login and restarts after a crash.
//   npm run service -- install [server|node|all]
//   npm run service -- uninstall [server|node|all]
//   npm run service -- status
// macOS: launchd user agents. Windows: Task Scheduler tasks. Both run inside
// the logged-in desktop session, which desktop control requires.
// Linux (a VPS): systemd units; run with sudo.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGS = path.join(ROOT, 'data', 'logs');
const SERVICES = {
  server: { script: path.join(ROOT, 'server', 'index.js'), needs: path.join(ROOT, '.env'), hint: 'run `npm run setup` first' },
  node: { script: path.join(ROOT, 'node-agent', 'agent.js'), needs: path.join(ROOT, 'node-agent', '.env'), hint: 'link this computer first (`npm run node:add -- "<name>" --here`, or Settings → Computers)' },
};

const [action, which = 'all'] = process.argv.slice(2);
const names = which === 'all' ? Object.keys(SERVICES) : [which];
if (!['install', 'uninstall', 'status'].includes(action) || names.some((name) => !SERVICES[name])) {
  console.error('Usage: npm run service -- <install|uninstall|status> [server|node|all]');
  process.exit(1);
}

const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const run = (command, args) => spawnSync(command, args, { encoding: 'utf8' });

// --- macOS -----------------------------------------------------------------

const mac = {
  label: (name) => `com.kira.${name}`,
  plist: (name) => path.join(os.homedir(), 'Library', 'LaunchAgents', `com.kira.${name}.plist`),
  domain: () => `gui/${process.getuid()}`,

  install(name) {
    const log = path.join(LOGS, `${name}.log`);
    const strings = (values) => values.map((value) => `    <string>${xml(value)}</string>`).join('\n');
    writeFileSync(
      this.plist(name),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${this.label(name)}</string>
  <key>ProgramArguments</key>
  <array>
${strings([process.execPath, SERVICES[name].script])}
  </array>
  <key>WorkingDirectory</key><string>${xml(ROOT)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(process.env.PATH)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`,
    );
    run('launchctl', ['bootout', `${this.domain()}/${this.label(name)}`]); // replace a previous install
    // bootout returns before the old job is gone; bootstrap fails until it is.
    let loaded;
    for (let attempt = 0; attempt < 20; attempt++) {
      loaded = run('launchctl', ['bootstrap', this.domain(), this.plist(name)]);
      if (loaded.status === 0) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    if (loaded.status !== 0) throw new Error(`launchctl bootstrap failed: ${loaded.stderr.trim()}`);
    return `log: ${log}`;
  },

  uninstall(name) {
    run('launchctl', ['bootout', `${this.domain()}/${this.label(name)}`]);
    rmSync(this.plist(name), { force: true });
  },

  status(name) {
    const out = run('launchctl', ['print', `${this.domain()}/${this.label(name)}`]);
    if (out.status !== 0) return 'not installed';
    const state = /^\s*state = (.+)$/m.exec(out.stdout)?.[1] ?? 'unknown';
    const pid = /^\s*pid = (\d+)$/m.exec(out.stdout)?.[1];
    return pid ? `${state} (pid ${pid})` : state;
  },
};

// --- Windows ---------------------------------------------------------------

const windows = {
  task: (name) => `Kira ${name}`,

  install(name) {
    const log = path.join(LOGS, `${name}.log`);
    // cmd wrapper: Task Scheduler cannot redirect output itself.
    const command = `"${process.execPath}" "${SERVICES[name].script}" >> "${log}" 2>&1`;
    const definition = path.join(os.tmpdir(), `kira-${name}-task.xml`);
    writeFileSync(
      definition,
      `\ufeff<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>/c "${xml(command)}"</Arguments>
      <WorkingDirectory>${xml(ROOT)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`,
      'utf16le',
    );
    try {
      execFileSync('schtasks', ['/Create', '/TN', this.task(name), '/XML', definition, '/F'], { stdio: 'pipe' });
      execFileSync('schtasks', ['/Run', '/TN', this.task(name)], { stdio: 'pipe' });
    } finally {
      rmSync(definition, { force: true });
    }
    return `log: ${log}`;
  },

  uninstall(name) {
    run('schtasks', ['/End', '/TN', this.task(name)]);
    run('schtasks', ['/Delete', '/TN', this.task(name), '/F']);
  },

  status(name) {
    const out = run('schtasks', ['/Query', '/TN', this.task(name), '/FO', 'LIST']);
    return out.status === 0 ? (/^Status:\s*(.+)$/m.exec(out.stdout)?.[1] ?? 'installed') : 'not installed';
  },
};

// --- Linux -----------------------------------------------------------------

const linux = {
  unit: (name) => `kira-${name}.service`,
  file: (name) => `/etc/systemd/system/kira-${name}.service`,

  requireRoot() {
    if (process.getuid() !== 0) throw new Error('systemd units are system-wide: run this with sudo');
  },

  install(name) {
    this.requireRoot();
    // Run as whoever owns the checkout, not as root.
    const owner = statSync(ROOT).uid;
    writeFileSync(
      this.file(name),
      `[Unit]
Description=Kira ${name}
After=network-online.target
Wants=network-online.target

[Service]
User=${owner}
WorkingDirectory=${ROOT}
Environment=PATH=${process.env.PATH}
ExecStart=${process.execPath} ${SERVICES[name].script}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`,
    );
    execFileSync('systemctl', ['daemon-reload'], { stdio: 'pipe' });
    execFileSync('systemctl', ['enable', this.unit(name)], { stdio: 'pipe' });
    // restart, not start: installing again is how a new .env or new code is picked up.
    execFileSync('systemctl', ['restart', this.unit(name)], { stdio: 'pipe' });
    return `log: journalctl -u ${this.unit(name)}`;
  },

  uninstall(name) {
    this.requireRoot();
    run('systemctl', ['disable', '--now', this.unit(name)]);
    rmSync(this.file(name), { force: true });
    run('systemctl', ['daemon-reload']);
  },

  status(name) {
    if (!existsSync(this.file(name))) return 'not installed';
    return run('systemctl', ['is-active', this.unit(name)]).stdout.trim() || 'unknown';
  },
};

const platform = { darwin: mac, win32: windows, linux }[process.platform];
if (!platform) {
  console.error(`Automatic start is implemented for macOS, Windows and Linux; on ${process.platform} run \`npm start\` / \`npm run node\` under your own supervisor.`);
  process.exit(1);
}

for (const name of names) {
  try {
    if (action === 'status') {
      console.log(`${name}: ${platform.status(name)}`);
    } else if (action === 'uninstall') {
      platform.uninstall(name);
      console.log(`${name}: removed`);
    } else {
      const { needs, hint } = SERVICES[name];
      if (!existsSync(needs)) {
        // Asking for everything on a machine that only hosts one part is normal; asking for a part by name is not.
        if (which === 'all') {
          console.log(`${name}: skipped (${path.relative(ROOT, needs)} is missing; ${hint})`);
          continue;
        }
        throw new Error(`${path.relative(ROOT, needs)} is missing; ${hint}`);
      }
      // Under sudo on Linux, nothing in the checkout may end up owned by root:
      // the service runs as the checkout's owner. (Linux logs go to the journal.)
      const owner = statSync(ROOT);
      const asOwner = process.platform === 'linux' ? { uid: owner.uid, gid: owner.gid } : {};
      if (process.platform !== 'linux') mkdirSync(LOGS, { recursive: true });
      // The server serves the bundled PWA; make sure the bundle matches this checkout.
      if (name === 'server') execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.js')], { stdio: 'inherit', ...asOwner });
      console.log(`${name}: installed and started (${platform.install(name)})`);
    }
  } catch (err) {
    console.error(`${name}: ${err.message}`);
    process.exitCode = 1;
  }
}
