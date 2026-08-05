import fs from 'fs';
import path from 'path';
import pngjs from 'pngjs';

const PNG = pngjs.PNG;
const inputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images');
const outputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images_processed');

if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

const files = fs.readdirSync(inputDir).filter(f => /\.png$/i.test(f));

// Helper: color distance (RGB Euclidean)
function colorDist(a, b) {
    const dr = a.r - b.r, dg = a.g - b.g, db = a.b - b.b;
    return Math.sqrt(dr*dr + dg*dg + db*db);
}

// Sample background from image edges with multiple points
function sampleBgColor(image, w, h) {
    const samples = [];
    const step = Math.max(1, Math.min(w, h) / 20);
    // Top edge
    for (let x = 0; x < w; x += step) {
        const idx = (0 * w + x) * 4;
        samples.push({ r: image.data[idx], g: image.data[idx+1], b: image.data[idx+2] });
    }
    // Bottom edge
    for (let x = 0; x < w; x += step) {
        const idx = ((h-1) * w + x) * 4;
        samples.push({ r: image.data[idx], g: image.data[idx+1], b: image.data[idx+2] });
    }
    // Left edge
    for (let y = 0; y < h; y += step) {
        const idx = (y * w + 0) * 4;
        samples.push({ r: image.data[idx], g: image.data[idx+1], b: image.data[idx+2] });
    }
    // Right edge
    for (let y = 0; y < h; y += step) {
        const idx = (y * w + (w-1)) * 4;
        samples.push({ r: image.data[idx], g: image.data[idx+1], b: image.data[idx+2] });
    }
    // Average
    const avg = samples.reduce((s, c) => ({ r: s.r+c.r, g: s.g+c.g, b: s.b+c.b }), { r:0, g:0, b:0 });
    const n = samples.length;
    return { r: avg.r/n, g: avg.g/n, b: avg.b/n };
}

function processImage(filePath, outPath) {
    const buf = fs.readFileSync(filePath);
    const image = PNG.sync.read(buf);
    const w = image.width, h = image.height;

    const bg = sampleBgColor(image, w, h);
    const threshold = 45;

    // Convert to RGBA if not already
    const newImage = new PNG({ width: w, height: h });

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = (y * w + x) * 4;
            const r = image.data[idx], g = image.data[idx+1], b = image.data[idx+2];
            const dist = colorDist({ r, g, b }, bg);

            newImage.data[idx] = r;
            newImage.data[idx+1] = g;
            newImage.data[idx+2] = b;

            if (dist < threshold) {
                // Pure background - fully transparent
                newImage.data[idx+3] = 0;
            } else if (dist < threshold * 1.5) {
                // Edge feathering
                const alpha = Math.min(255, Math.round((dist - threshold) / (threshold * 0.5) * 255));
                newImage.data[idx+3] = alpha;
            } else {
                // Foreground - fully opaque
                newImage.data[idx+3] = 255;
            }
        }
    }

    fs.writeFileSync(outPath, PNG.sync.write(newImage));
}

console.log(`Processing ${files.length} images for background removal...`);
let count = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    count++;
    process.stdout.write(`\r  ${count}/${files.length} - ${f.padEnd(50)}`);
}
console.log('\nDone! All images processed.');
