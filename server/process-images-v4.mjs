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

    // Sample corner colors for gradient model
    function getPixel(x, y) {
        const i = (y * w + x) * 4;
        return { r: img.data[i], g: img.data[i+1], b: img.data[i+2] };
    }

    // Sample a region around each corner, use median for robustness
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
        // Median per channel
        vals.sort((a, b) => a.r - b.r);
        const mid = Math.floor(vals.length / 2);
        const r = vals[mid].r;
        vals.sort((a, b) => a.g - b.g);
        const g = vals[mid].g;
        vals.sort((a, b) => a.b - b.b);
        const b = vals[mid].b;
        return { r, g, b };
    }

    const r = 8; // smaller radius to avoid bike contamination
    const tl = sampleCorner(0, 0, r);
    const tr = sampleCorner(w-1, 0, r);
    const bl = sampleCorner(0, h-1, r);
    const br = sampleCorner(w-1, h-1, r);

    // Bilinear gradient model at position (x, y)
    function gradientColor(x, y) {
        const fx = x / (w - 1), fy = y / (h - 1);
        const top = {
            r: tl.r + (tr.r - tl.r) * fx,
            g: tl.g + (tr.g - tl.g) * fx,
            b: tl.b + (tr.b - tl.b) * fx
        };
        const bottom = {
            r: bl.r + (br.r - bl.r) * fx,
            g: bl.g + (br.g - bl.g) * fx,
            b: bl.b + (br.b - bl.b) * fx
        };
        return {
            r: top.r + (bottom.r - top.r) * fy,
            g: top.g + (bottom.g - top.g) * fy,
            b: top.b + (bottom.b - top.b) * fy
        };
    }

    const threshold = 45; // Tune this

    // Process alpha channel
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const c = { r: img.data[i], g: img.data[i+1], b: img.data[i+2] };
            const bg = gradientColor(x, y);
            const d = colorDist(c, bg);

            if (d < threshold) {
                img.data[i + 3] = 0;
            } else if (d < threshold * 1.8) {
                // Feather
                img.data[i + 3] = Math.round((d - threshold) / (threshold * 0.8) * 255);
            } else {
                img.data[i + 3] = 255;
            }
        }
    }

    fs.writeFileSync(outPath, PNG.sync.write(img));
}

console.log(`Processing ${files.length} (bilinear gradient model)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
