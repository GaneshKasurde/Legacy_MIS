import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const wranglerPath = path.join(cloudflareDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

if (!existsSync(wranglerPath)) {
  console.error('Cloudflare tooling is not installed. Run npm install --prefix cloudflare first.');
  process.exit(1);
}

const token = randomBytes(32).toString('base64url');
const result = spawnSync(process.execPath, [wranglerPath, 'secret', 'put', 'D1_BRIDGE_TOKEN', '--config', 'wrangler.jsonc'], {
  cwd: cloudflareDir,
  input: `${token}\n`,
  encoding: 'utf8',
  windowsHide: true,
  maxBuffer: 1024 * 1024,
});

if (result.error || result.status !== 0) {
  console.error('Could not store the D1 bridge secret in Cloudflare. Check Wrangler authentication and retry.');
  process.exit(1);
}

console.log('D1 bridge secret stored in Cloudflare. Its value was not displayed or saved locally.');
