// Links a computer without opening the app:
//   npm run node:add -- "Office Mac mini" --here   → this machine; writes node-agent/.env
//   npm run node:add -- "Windows laptop"           → prints the two lines to put on that machine
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createNode } from '../server/auth.js';
import { config, ROOT } from '../server/config.js';

const args = process.argv.slice(2);
const here = args.includes('--here');
const name = args.find((arg) => !arg.startsWith('--'));
if (!name) {
  console.error('Usage: npm run node:add -- "<computer name>" [--here]');
  process.exit(1);
}

const envFile = path.join(ROOT, 'node-agent', '.env');
if (here && existsSync(envFile)) {
  console.error(`${envFile} already exists: this machine is already linked. Delete it to link again.`);
  process.exit(1);
}

let created;
try {
  created = createNode(name, 'cli');
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

if (here) {
  // Same machine as the control plane: talk to it over loopback, no tunnel involved.
  writeFileSync(envFile, `KIRA_URL=http://127.0.0.1:${config.port}\nKIRA_NODE_TOKEN=${created.token}\n`, { mode: 0o600 });
  console.log(`Linked "${created.node.name}" and wrote ${envFile}. Start it with: npm run node`);
} else {
  console.log(`Linked "${created.node.name}". On that computer, put this in node-agent/.env and run \`npm run node\`:\n`);
  console.log(`KIRA_URL=${config.publicUrl}\nKIRA_NODE_TOKEN=${created.token}`);
}
