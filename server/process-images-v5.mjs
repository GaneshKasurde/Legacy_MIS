import fs from 'fs';
import path from 'path';
import pngjs from 'pngjs';

const PNG = pngjs.PNG;
const inputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images');
const outputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images_processed');

if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

const files = fs.readdirSync(inputDir).filter(f => /\.png$/i.test(f));

function processImage(filePath, outPath) {
    const buf = fs.readFileSync(filePath);
    const img = PNG.sync.read(buf);
    const w = img.width, h = img.height;

    const alpha = new Uint8Array(w * h);
    alpha.fill(255);

    // BFS flood fill with local color difference threshold
    const stepThreshold = 12;   // max per-step color distance
    const maxTotalDist = 120;   // max total distance from nearest seed

    // Seed from all 4 corners
    const queue = [];
    const seedColor = { r: img.data[0], g: img.data[1], b: img.data[2] };

    function addSeed(x, y) {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const idx = y * w + x;
        if (alpha[idx] !== 255) return;
        const pi = idx * 4;
        const c = { r: img.data[pi], g: img.data[pi+1], b: img.data[pi+2] };
        const d = Math.sqrt((c.r-seedColor.r)**2 + (c.g-seedColor.g)**2 + (c.b-seedColor.b)**2);
        if (d < maxTotalDist) {
            alpha[idx] = 0;
            queue.push([x, y, c.r, c.g, c.b]);
        }
    }

    // Seed densely from edges
    const step = 2;
    for (let x = 0; x < w; x += step) { addSeed(x, 0); addSeed(x, h-1); }
    for (let y = 0; y < h; y += step) { addSeed(0, y); addSeed(w-1, y); }

    // BFS
    let qi = 0;
    while (qi < queue.length) {
        const [x, y, pr, pg, pb] = queue[qi++];
        for (const [nx, ny] of [[x-1, y], [x+1, y], [x, y-1], [x, y+1]]) {
            if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
            const nIdx = ny * w + nx;
            if (alpha[nIdx] !== 255) continue;

            const pi = nIdx * 4;
            const nc = { r: img.data[pi], g: img.data[pi+1], b: img.data[pi+2] };
            const dStep = Math.sqrt((nc.r-pr)**2 + (nc.g-pg)**2 + (nc.b-pb)**2);

            if (dStep < stepThreshold) {
                alpha[nIdx] = 0;
                queue.push([nx, ny, nc.r, nc.g, nc.b]);
            }
        }
    }

    // Write output
    const out = new PNG({ width: w, height: h });
    for (let i = 0; i < w * h; i++) {
        const pi = i * 4;
        out.data[pi] = img.data[pi];
        out.data[pi+1] = img.data[pi+1];
        out.data[pi+2] = img.data[pi+2];
        out.data[pi+3] = alpha[i];
    }

    fs.writeFileSync(outPath, PNG.sync.write(out));
}

console.log(`Processing ${files.length} (local-diff flood fill)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
