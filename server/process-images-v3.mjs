import fs from 'fs';
import path from 'path';
import pngjs from 'pngjs';

const PNG = pngjs.PNG;
const inputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images');
const outputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images_processed');

if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

const files = fs.readdirSync(inputDir).filter(f => /\.png$/i.test(f));

function colorDist(a, b) {
    const dr = a.r - b.r, dg = a.g - b.g, db = a.b - b.b;
    return Math.sqrt(dr*dr + dg*dg + db*db);
}

function processImage(filePath, outPath) {
    const buf = fs.readFileSync(filePath);
    const img = PNG.sync.read(buf);
    const w = img.width, h = img.height;
    const total = w * h;

    const visited = new Uint8Array(total);
    const stack = [];

    // Seed from all 4 corners + edges
    const seedPixels = [
        [0, 0], [w-1, 0], [0, h-1], [w-1, h-1],
        [Math.floor(w/2), 0], [Math.floor(w/2), h-1],
        [0, Math.floor(h/2)], [w-1, Math.floor(h/2)]
    ];
    for (let x = 0; x < w; x += Math.max(1, Math.floor(w/50))) {
        seedPixels.push([x, 0], [x, h-1]);
    }
    for (let y = 0; y < h; y += Math.max(1, Math.floor(h/50))) {
        seedPixels.push([0, y], [w-1, y]);
    }

    // Compute average background color from seeds
    let sumR = 0, sumG = 0, sumB = 0, seedCount = 0;
    for (const [sx, sy] of seedPixels) {
        const si = (sy * w + sx) * 4;
        sumR += img.data[si];
        sumG += img.data[si+1];
        sumB += img.data[si+2];
        seedCount++;
    }
    const bgAvg = { r: sumR / seedCount, g: sumG / seedCount, b: sumB / seedCount };
    const threshold = 65;
    const gradientThreshold = 20; // Allow gradual change per step

    // Push all seed pixels
    for (const [sx, sy] of seedPixels) {
        const si = sy * w + sx;
        if (!visited[si]) {
            visited[si] = 1;
            stack.push([sx, sy]);
        }
    }

    // Flood fill - gradient-aware: each pixel compared against the CURRENT background running average
    let bgR = bgAvg.r, bgG = bgAvg.g, bgB = bgAvg.b;
    let bgCount = seedCount;

    let idx = 0;
    while (idx < stack.length) {
        const [x, y] = stack[idx++];
        const pi = (y * w + x) * 4;
        const c = { r: img.data[pi], g: img.data[pi+1], b: img.data[pi+2] };
        const bg = { r: bgR/bgCount, g: bgG/bgCount, b: bgB/bgCount };

        if (colorDist(c, bg) < threshold) {
            // Update running average
            bgR += c.r; bgG += c.g; bgB += c.b;
            bgCount++;

            // Mark as background
            img.data[pi + 3] = 0;

            // Push neighbors
            const neighbors = [[x-1, y], [x+1, y], [x, y-1], [x, y+1]];
            for (const [nx, ny] of neighbors) {
                if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
                    const ni = ny * w + nx;
                    if (!visited[ni]) {
                        visited[ni] = 1;
                        stack.push([nx, ny]);
                    }
                }
            }
        }
    }

    // Write output (alpha channel already modified in-place)
    fs.writeFileSync(outPath, PNG.sync.write(img));
}

console.log(`Processing ${files.length} images (gradient-aware flood-fill)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
