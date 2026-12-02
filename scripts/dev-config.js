// Sets up the throwaway Homebridge storage directory used by `npm run watch`.
//
//   node scripts/dev-config.js          Create test/hbConfig/ from test/config.json if it doesn't exist yet.
//   node scripts/dev-config.js --reset  Wipe test/hbConfig/ (pairings, cached accessories, config UI state)
//                                       and recreate it with a fresh bridge identity.
//
// A new random bridge username (MAC) is generated on every reset so that iOS treats the
// bridge as a brand new device and doesn't get confused by a stale pairing.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const seedPath = join(root, 'test', 'config.json');
const storagePath = join(root, 'test', 'hbConfig');
const configPath = join(storagePath, 'config.json');

const reset = process.argv.includes('--reset');

if (reset) {
  rmSync(storagePath, { recursive: true, force: true });
  console.log('Removed', storagePath);
} else if (existsSync(configPath)) {
  process.exit(0);
}

const config = JSON.parse(readFileSync(seedPath, 'utf8'));
const mac = randomBytes(6);
mac[0] = (mac[0] & 0xfc) | 0x02; // locally administered, unicast
config.bridge.username = [...mac].map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');

mkdirSync(storagePath, { recursive: true });
writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
console.log(`Created ${configPath} (bridge ${config.bridge.username}, pin ${config.bridge.pin})`);
