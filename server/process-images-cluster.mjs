import fs from 'fs';
import path from 'path';
import pngjs from 'pngjs';

const PNG = pngjs.PNG;
const inputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images');
const outputDir = path.join('..', '..', 'royal_enfield_images', 'royal_enfield_images_processed');

if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

const files = fs.readdirSync(inputDir).filter(f => /\.png$/i.test(f));

function luminance(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function processImage(filePath, outPath) {
    const buf = fs.readFileSync(filePath);
    const img = PNG.sync.read(buf);
    const w = img.width, h = img.height;
    const total = w * h;

    // Use a subset of pixels for k-means (every 10th pixel)
    const step = 5;
    const pixels = [];
    for (let y = 0; y < h; y += step) {
        for (let x = 0; x < w; x += step) {
            const i = (y * w + x) * 4;
            pixels.push({ r: img.data[i], g: img.data[i+1], b: img.data[i+2] });
        }
    }

    // Initial centroids: brightest and darkest pixels
    let brightest = pixels[0], darkest = pixels[0];
    for (const p of pixels) {
        if (luminance(p.r, p.g, p.b) > luminance(brightest.r, brightest.g, brightest.b)) brightest = p;
        if (luminance(p.r, p.g, p.b) < luminance(darkest.r, darkest.g, darkest.b)) darkest = p;
    }

    let c1 = { r: brightest.r, g: brightest.g, b: brightest.b }; // background cluster (light)
    let c2 = { r: darkest.r, g: darkest.g, b: darkest.b };       // foreground cluster (dark)

    function dist(a, b) {
        return Math.sqrt((a.r-b.r)**2 + (a.g-b.g)**2 + (a.b-b.b)**2);
    }

    // K-means iterations
    for (let iter = 0; iter < 20; iter++) {
        let sum1r = 0, sum1g = 0, sum1b = 0, n1 = 0;
        let sum2r = 0, sum2g = 0, sum2b = 0, n2 = 0;

        for (const p of pixels) {
            const d1 = dist(p, c1);
            const d2 = dist(p, c2);
            if (d1 < d2) {
                sum1r += p.r; sum1g += p.g; sum1b += p.b; n1++;
            } else {
                sum2r += p.r; sum2g += p.g; sum2b += p.b; n2++;
            }
        }

        if (n1 > 0) { c1.r = sum1r / n1; c1.g = sum1g / n1; c1.b = sum1b / n1; }
        if (n2 > 0) { c2.r = sum2r / n2; c2.g = sum2g / n2; c2.b = sum2b / n2; }
    }

    // Background cluster = brighter one
    const bgLum = luminance(c1.r, c1.g, c1.b);
    const fgLum = luminance(c2.r, c2.g, c2.b);
    const bgCentroid = bgLum > fgLum ? c1 : c2;
    const fgCentroid = bgLum > fgLum ? c2 : c1;

    // Compute background cluster variance (for adaptive threshold)
    let bgVar = 0, bgCount = 0;
    for (const p of pixels) {
        const d = dist(p, bgCentroid);
        const dToFg = dist(p, fgCentroid);
        if (d < dToFg) {
            bgVar += d * d;
            bgCount++;
        }
    }
    bgVar = bgCount > 0 ? bgVar / bgCount : 100;
    const bgStd = Math.sqrt(bgVar);

    // Threshold: 3 sigma from bg centroid, but cap at the midpoint to foreground
    const midDist = dist(bgCentroid, fgCentroid);
    const threshold = Math.min(bgStd * 2.5, midDist * 0.6);

    // Classify each pixel
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const r = img.data[i], g = img.data[i+1], b = img.data[i+2];
            const dToBg = dist({ r, g, b }, bgCentroid);

            if (dToBg < threshold) {
                img.data[i + 3] = 0;
            } else if (dToBg < threshold * 1.5) {
                img.data[i + 3] = Math.round((dToBg - threshold) / (threshold * 0.5) * 255);
                if (img.data[i+3] > 255) img.data[i+3] = 255;
            } else {
                img.data[i + 3] = 255;
            }
        }
    }

    fs.writeFileSync(outPath, PNG.sync.write(img));
}

console.log(`Processing ${files.length} (k-means clustering)...`);
let i = 0;
for (const f of files) {
    const inputPath = path.join(inputDir, f);
    const outputPath = path.join(outputDir, f);
    processImage(inputPath, outputPath);
    i++;
    process.stdout.write(`\r  ${i}/${files.length} - ${f.padEnd(60)}`);
}
console.log('\nDone!');
