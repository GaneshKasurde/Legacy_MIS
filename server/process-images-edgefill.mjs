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

    // Priority queue entries: [x, y, accumulatedDist, pr, pg, pb]
    const queue = [];

    function push(x, y, accDist, pr, pg, pb) {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const idx = y * w + x;
        if (visited[idx]) return;
        visited[idx] = 1;
        queue.push([x, y, accDist, pr, pg, pb]);
    }

    // Seed from top-left corner
    const tlIdx = 0;
    const tlR = img.data[0], tlG = img.data[1], tlB = img.data[2];
    push(0, 0, 0, tlR, tlG, tlB);
    visited[0] = 1;

    // BFS with step-limited filling
    const stepThreshold = 6;
    // Compute a global reference from corners
    const brIdx = ((h-1) * w + (w-1)) * 4;
    const refR = (img.data[0] + img.data[brIdx]) / 2;
    const refG = (img.data[1] + img.data[brIdx+1]) / 2;
    const refB = (img.data[2] + img.data[brIdx+2]) / 2;

    let qi = 0;
    while (qi < queue.length) {
        const [x, y, accDist, pr, pg, pb] = queue[qi++];
        const idx = y * w + x;
        const pi = idx * 4;
        const cr = img.data[pi], cg = img.data[pi+1], cb = img.data[pi+2];

        // Step distance from parent
        const dStep = Math.sqrt((cr-pr)**2 + (cg-pg)**2 + (cb-pb)**2);

        if (dStep < stepThreshold) {
            alpha[idx] = 0;

            // Push neighbors
            const neighbors = [[x-1, y], [x+1, y], [x, y-1], [x, y+1]];
            const rand = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
            for (const ri of rand) {
                const [nx, ny] = neighbors[ri];
                push(nx, ny, accDist + dStep, cr, cg, cb);
            }
        }
    }

    // Second pass: flood fill from any remaining edge background pixels
    // (handles cases where the fill didn't reach all corners)
    for (let x = 0; x < w; x++) {
        for (let y of [0, h-1]) {
            const idx = y * w + x;
            if (!visited[idx]) {
                const pi = idx * 4;
                visited[idx] = 1;
                const cr = img.data[pi], cg = img.data[pi+1], cb = img.data[pi+2];
                const dRef = Math.sqrt((cr-refR)**2 + (cg-refG)**2 + (cb-refB)**2);
                if (dRef < 50) {
                    alpha[idx] = 0;
                    queue.push([x, y, 0, cr, cg, cb]);
                }
            }
        }
    }
    for (let y = 0; y < h; y++) {
        for (let x of [0, w-1]) {
            const idx = y * w + x;
            if (!visited[idx]) {
                const pi = idx * 4;
                visited[idx] = 1;
                const cr = img.data[pi], cg = img.data[pi+1], cb = img.data[pi+2];
                const dRef = Math.sqrt((cr-refR)**2 + (cg-refG)**2 + (cb-refB)**2);
                if (dRef < 50) {
                    alpha[idx] = 0;
                    queue.push([x, y, 0, cr, cg, cb]);
                }
            }
        }
    }

    // Continue BFS from newly discovered edge background pixels
    while (qi < queue.length) {
        const [x, y, accDist, pr, pg, pb] = queue[qi++];
        const idx = y * w + x;
        const pi = idx * 4;
        const cr = img.data[pi], cg = img.data[pi+1], cb = img.data[pi+2];

        if (alpha[idx] !== 0) {
            // Check if this pixel should be background
            const dStep = Math.sqrt((cr-pr)**2 + (cg-pg)**2 + (cb-pb)**2);
            if (dStep < stepThreshold) {
                alpha[idx] = 0;
            }
        }

        if (alpha[idx] === 0) {
            const neighbors = [[x-1, y], [x+1, y], [x, y-1], [x, y+1]];
            for (const [nx, ny] of neighbors) {
                const nIdx = ny * w + nx;
                if (nx >= 0 && nx < w && ny >= 0 && ny < h && !visited[nIdx]) {
                    visited[nIdx] = 1;
                    queue.push([nx, ny, accDist, cr, cg, cb]);
                }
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

console.log(`Processing ${files.length} (edge-aware flood fill)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
