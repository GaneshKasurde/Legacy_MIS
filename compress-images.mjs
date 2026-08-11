import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const dir = process.argv[2];
if (!dir) { console.error('usage: node compress-images.mjs <dir>'); process.exit(1); }

const files = fs.readdirSync(dir).filter(f => /\.png$/i.test(f));
let saved = 0;
let totalBefore = 0;
let totalAfter = 0;

for (const f of files) {
    const full = path.join(dir, f);
    const before = fs.statSync(full).size;
    totalBefore += before;
    try {
        const img = sharp(full);
        const meta = await img.metadata();
        let out;
        if (meta.hasAlpha) {
            out = await sharp(full).png({ palette: true, quality: 90, compressionLevel: 9 }).toBuffer();
        } else {
            out = await sharp(full).png({ quality: 90, compressionLevel: 9 }).toBuffer();
        }
        const after = out.length;
        if (after < before) {
            fs.writeFileSync(full, out);
            saved += before - after;
        }
        totalAfter += Math.min(after, before);
        console.log(`${before/1024/1024|0}.${String(before%1048576).padStart(6,'0').slice(0,2)}MB -> ${after/1024/1024|0}.${String(after%1048576).padStart(6,'0').slice(0,2)}MB  ${f}`);
    } catch (e) {
        console.log(`SKIP ${f}: ${e.message}`);
    }
}
console.log(`\nTotal: ${totalBefore/1048576|0}.${String(totalBefore%1048576).padStart(6,'0').slice(0,2)}MB -> ${totalAfter/1048576|0}.${String(totalAfter%1048576).padStart(6,'0').slice(0,2)}MB  (saved ${saved/1048576|0}.${String(saved%1048576).padStart(6,'0').slice(0,2)}MB)`);
