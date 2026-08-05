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

    const visited = new Uint8Array(total);
    const alpha = new Uint8Array(total);
    alpha.fill(255);

    // Collect background samples from edges (outer 5%)
    const bgSamples = [];
    const borderWidth = Math.floor(Math.min(w, h) * 0.05);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < borderWidth; x++) {
            const i = (y * w + x) * 4;
            bgSamples.push({ r: img.data[i], g: img.data[i+1], b: img.data[i+2] });
        }
        for (let x = w - borderWidth; x < w; x++) {
            const i = (y * w + x) * 4;
            bgSamples.push({ r: img.data[i], g: img.data[i+1], b: img.data[i+2] });
        }
    }
    for (let x = borderWidth; x < w - borderWidth; x++) {
        for (let y = 0; y < borderWidth; y++) {
            const i = (y * w + x) * 4;
            bgSamples.push({ r: img.data[i], g: img.data[i+1], b: img.data[i+2] });
        }
        for (let y = h - borderWidth; y < h; y++) {
            const i = (y * w + x) * 4;
            bgSamples.push({ r: img.data[i], g: img.data[i+1], b: img.data[i+2] });
        }
    }

    // Compute mean and variance of background samples
    let meanR = 0, meanG = 0, meanB = 0;
    for (const s of bgSamples) { meanR += s.r; meanG += s.g; meanB += s.b; }
    meanR /= bgSamples.length; meanG /= bgSamples.length; meanB /= bgSamples.length;

    let varR = 0, varG = 0, varB = 0;
    for (const s of bgSamples) {
        varR += (s.r - meanR) ** 2; varG += (s.g - meanG) ** 2; varB += (s.b - meanB) ** 2;
    }
    varR /= bgSamples.length; varG /= bgSamples.length; varB /= bgSamples.length;
    const stdDev = Math.sqrt((varR + varG + varB) / 3);

    // Adaptive threshold based on background variance
    const baseThreshold = Math.max(35, Math.min(80, stdDev * 2.5));

    // Flood-fill from all 4 corners
    const queue = [];
    function push(x, y) {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const idx = y * w + x;
        if (visited[idx]) return;
        visited[idx] = 1;
        queue.push([x, y]);
    }

    // Seed corners and edges
    push(0, 0); push(w-1, 0); push(0, h-1); push(w-1, h-1);
    for (let x = 0; x < w; x += 3) { push(x, 0); push(x, h-1); }
    for (let y = 0; y < h; y += 3) { push(0, y); push(w-1, y); }

    let qi = 0;
    while (qi < queue.length) {
        const [x, y] = queue[qi++];
        const idx = y * w + x;
        const pi = idx * 4;
        const cr = img.data[pi], cg = img.data[pi+1], cb = img.data[pi+2];

        // Adaptive threshold: compare against background mean, scaled by local variance
        const dr = cr - meanR, dg = cg - meanG, db = cb - meanB;
        const dist = Math.sqrt(dr*dr + dg*dg + db*db);

        if (dist < baseThreshold) {
            alpha[idx] = 0;

            // Update running mean (sliding towards this pixel)
            const rate = 0.001;
            meanR += (cr - meanR) * rate;
            meanG += (cg - meanG) * rate;
            meanB += (cb - meanB) * rate;

            push(x-1, y); push(x+1, y); push(x, y-1); push(x, y+1);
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

console.log(`Processing ${files.length} (adaptive flood fill)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
