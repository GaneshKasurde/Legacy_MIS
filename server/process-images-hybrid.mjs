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
    const total = w * h;

    // Step 1: Bilinear gradient model
    function getPixel(x, y) {
        const i = (y * w + x) * 4;
        return { r: img.data[i], g: img.data[i+1], b: img.data[i+2] };
    }

    function sampleCorner(cx, cy, radius) {
        const vals = [];
        for (let dy = -radius; dy <= radius; dy++) {
            for (let dx = -radius; dx <= radius; dx++) {
                const x = Math.min(w-1, Math.max(0, cx + dx));
                const y = Math.min(h-1, Math.max(0, cy + dy));
                const p = getPixel(x, y);
                vals.push(p);
            }
        }
        vals.sort((a, b) => a.r - b.r); const mr = vals[Math.floor(vals.length / 2)].r;
        vals.sort((a, b) => a.g - b.g); const mg = vals[Math.floor(vals.length / 2)].g;
        vals.sort((a, b) => a.b - b.b); const mb = vals[Math.floor(vals.length / 2)].b;
        return { r: mr, g: mg, b: mb };
    }

    const r = 10;
    const tl = sampleCorner(0, 0, r);
    const tr = sampleCorner(w-1, 0, r);
    const bl = sampleCorner(0, h-1, r);
    const br = sampleCorner(w-1, h-1, r);

    function gradColor(x, y) {
        const fx = x / (w - 1), fy = y / (h - 1);
        return {
            r: tl.r + (tr.r - tl.r) * fx + (bl.r - tl.r) * fy + (tl.r - tr.r - bl.r + br.r) * fx * fy,
            g: tl.g + (tr.g - tl.g) * fx + (bl.g - tl.g) * fy + (tl.g - tr.g - bl.g + br.g) * fx * fy,
            b: tl.b + (tr.b - tl.b) * fx + (bl.b - tl.b) * fy + (tl.b - tr.b - bl.b + br.b) * fx * fy
        };
    }

    function colorDist(a, b) {
        return Math.sqrt((a.r-b.r)**2 + (a.g-b.g)**2 + (a.b-b.b)**2);
    }

    const alpha = new Uint8Array(total);

    // Step 1: Classify using gradient model with threshold
    const threshold = 45;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const c = { r: img.data[i], g: img.data[i+1], b: img.data[i+2] };
            const bg = gradColor(x, y);
            const d = colorDist(c, bg);
            if (d < threshold) {
                alpha[y * w + x] = 0;
            } else if (d < threshold * 1.8) {
                alpha[y * w + x] = Math.round((d - threshold) / (threshold * 0.8) * 255);
                if (alpha[y * w + x] > 255) alpha[y * w + x] = 255;
            } else {
                alpha[y * w + x] = 255;
            }
        }
    }

    // Step 2: BFS flood fill from edges to clean up
    // Seeds: any edge pixel that was classified as background (alpha < 128)
    const visited = new Uint8Array(total);
    const queue = [];

    function pushSeed(x, y) {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const idx = y * w + x;
        if (visited[idx]) return;
        visited[idx] = 1;
        if (alpha[idx] < 128) {
            queue.push([x, y]);
        }
    }

    for (let x = 0; x < w; x++) { pushSeed(x, 0); pushSeed(x, h-1); }
    for (let y = 0; y < h; y++) { pushSeed(0, y); pushSeed(w-1, y); }

    // BFS with step-based expansion
    let qi = 0;
    while (qi < queue.length) {
        const [x, y] = queue[qi++];
        const idx = y * w + x;
        const pi = idx * 4;
        const cr = img.data[pi], cg = img.data[pi+1], cb = img.data[pi+2];

        alpha[idx] = 0; // Forcefully mark as background

        for (const [nx, ny] of [[x-1, y], [x+1, y], [x, y-1], [x, y+1]]) {
            if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
            const nIdx = ny * w + nx;
            if (visited[nIdx]) continue;
            visited[nIdx] = 1;

            const npi = nIdx * 4;
            const nc = { r: img.data[npi], g: img.data[npi+1], b: img.data[npi+2] };
            const dStep = Math.sqrt((nc.r-cr)**2 + (nc.g-cg)**2 + (nc.b-cb)**2);
            const dRef = Math.sqrt((nc.r-br.r)**2 + (nc.g-br.g)**2 + (nc.b-br.b)**2);

            // Accept if small step OR close to any corner reference
            if (dStep < 12 || dRef < 55) {
                queue.push([nx, ny]);
            }
        }
    }

    // Write output
    const out = new PNG({ width: w, height: h });
    for (let i = 0; i < total; i++) {
        const pi = i * 4;
        out.data[pi] = img.data[pi];
        out.data[pi+1] = img.data[pi+1];
        out.data[pi+2] = img.data[pi+2];
        out.data[pi+3] = alpha[i];
    }

    fs.writeFileSync(outPath, PNG.sync.write(out));
}

console.log(`Processing ${files.length} (hybrid model)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
