import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(cloudflareDir, '..');
const target = path.resolve(cloudflareDir, 'assets');
if (!target.startsWith(`${cloudflareDir}${path.sep}`)) throw new Error('Invalid assets target');

fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });
fs.cpSync(path.join(projectDir, 'server', 'public'), target, { recursive: true });
fs.cpSync(path.join(projectDir, 'Final_Images'), path.join(target, 'images'), { recursive: true });
fs.cpSync(path.join(projectDir, 'Backgrond Image'), path.join(target, 'bg'), { recursive: true });

const imageFiles = fs.readdirSync(path.join(target, 'images'), { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name);
fs.writeFileSync(path.join(cloudflareDir, 'image-files.json'), JSON.stringify(imageFiles), 'utf8');
console.log(`Prepared Worker assets and ${imageFiles.length} vehicle images.`);
