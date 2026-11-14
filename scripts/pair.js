// Prints a one-time pairing code. Use when no paired device is at hand.
import { issuePairCode } from '../server/auth.js';
import { config } from '../server/config.js';

console.log(`Open ${config.publicUrl} and enter code  ${issuePairCode()}  (valid 10 minutes)`);
