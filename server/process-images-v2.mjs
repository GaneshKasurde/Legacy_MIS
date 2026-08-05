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

    // Create alpha buffer (0=background, 255=foreground)
    const alpha = new Uint8Array(w * h);
    alpha.fill(255);

    // Flood-fill from all 4 corners with tolerance
    const bgColor = { r: img.data[0], g: img.data[1], b: img.data[2] };
    const threshold = 38;
    const stack = [[0, 0], [w-1, 0], [0, h-1], [w-1, h-1]];

    // Also add all edge pixels as seeds
    for (let x = 0; x < w; x++) {
        stack.push([x, 0]);
        stack.push([x, h-1]);
    }
    for (let y = 0; y < h; y++) {
        stack.push([0, y]);
        stack.push([w-1, y]);
    }

    let si = 0;
    while (si < stack.length) {
        const [x, y] = stack[si++];
        if (x < 0 || x >= w || y < 0 || y >= h) continue;
        const idx = y * w + x;
        if (alpha[idx] === 0) continue;

        const pi = idx * 4;
        const c = { r: img.data[pi], g: img.data[pi+1], b: img.data[pi+2] };
        const d = colorDist(c, bgColor);

        if (d < threshold) {
            alpha[idx] = 0;
            stack.push([x-1, y], [x+1, y], [x, y-1], [x, y+1]);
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

console.log(`Processing ${files.length} images with flood-fill...`);
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    process.stdout.write(`\r  ${files.indexOf(f)+1}/${files.length} - ${f}`);
}
console.log('\nDone!');
