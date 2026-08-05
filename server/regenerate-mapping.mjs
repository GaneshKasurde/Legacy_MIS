import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reImageDir = path.join(__dirname, '..', 'Final_Images');

const imagePrefixToModel = {
    'bullet_350': 'Bullet 350',
    'classic_650': 'Classic 650',
    'classic_350': 'Classic 350',
    'continental_gt_650': 'Continental GT 650',
    'goan_classic_350': 'Goan Classic 350',
    'guerrilla_450': 'Guerrilla 450',
    'himalayan': 'Himalayan',
    'hunter_350': 'Hunter 350',
    'interceptor_bear_650': 'Interceptor Bear 650',
    'interceptor_650': 'Interceptor 650',
    'meteor_350': 'Meteor 350',
    'scram_440': 'Scram 440',
    'shotgun_650': 'Shotgun 650',
    'super_meteor_650': 'Super Meteor 650',
};

const sortedPrefixes = Object.keys(imagePrefixToModel).sort((a, b) => b.length - a.length);
const sortedDisplayNames = [...new Set(Object.values(imagePrefixToModel))].sort((a, b) => b.length - a.length);

function scanCatalogue() {
    let models = [];
    let modelIndex = {};

    if (fs.existsSync(reImageDir)) {
        let files = fs.readdirSync(reImageDir, { withFileTypes: true });
        for (let f of files) {
            if (!f.isFile()) continue;
            if (!/\.(png|jpg|jpeg|webp|avif)$/i.test(f.name)) continue;

            let baseName = path.parse(f.name).name;
            let cleanName = baseName.replace(/-removebg-preview$/i, '');
            let modelName = null;
            let variantName = null;

            // Try underscore prefix matching (e.g. bullet_350_battalion_black)
            for (let prefix of sortedPrefixes) {
                if (cleanName === prefix || cleanName.startsWith(prefix + '_')) {
                    modelName = imagePrefixToModel[prefix];
                    let rest = cleanName.slice(prefix.length).replace(/^_+/, '');
                    variantName = rest.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
                    break;
                }
            }

            // Try space-format matching (e.g. "Interceptor 650 Barcelona")
            if (!modelName) {
                let spaceName = cleanName.replace(/_/g, ' ');
                for (let display of sortedDisplayNames) {
                    if (spaceName === display || spaceName.startsWith(display + ' ')) {
                        modelName = display;
                        variantName = spaceName.slice(display.length).trim().replace(/\b\w/g, c => c.toUpperCase());
                        break;
                    }
                }
            }

            if (!modelName || !variantName) continue;

            if (!(modelName in modelIndex)) {
                modelIndex[modelName] = { name: modelName, variants: [], gallery: [] };
                models.push(modelIndex[modelName]);
            }
            modelIndex[modelName].variants.push({
                name: variantName,
                studio: '/images/' + encodeURIComponent(f.name),
                swatch: null
            });
        }
    }

    return models;
}

function normalizeName(n) {
    return n.toLowerCase().replace(/[-\s]+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();
}

const modelAliases = {
    'super meteor': 'Super Meteor 650',
    'interceptor bear': 'Interceptor Bear 650',
    'interceptor': 'Interceptor 650',
    'intercept': 'Interceptor 650',
    'himalayan': 'Himalayan',
    'himmalayan': 'Himalayan',
    'inteceptor': 'Interceptor 650',
    'continental gt': 'Continental GT 650',
    'continental': 'Continental GT 650',
    'goan classic': 'Goan Classic 350',
    'goanc classic': 'Goan Classic 350',
    'goan': 'Goan Classic 350',
    'goanc': 'Goan Classic 350',
    'bear': 'Interceptor Bear 650',
    'meteor': 'Meteor 350',
    'hunter': 'Hunter 350',
    'bullet': 'Bullet 350',
    'classic': null,
    'gt': null,
    'scram': 'Scram 440',
    'guerrilla': 'Guerrilla 450',
    'shotgun': null,
};

function expandAbbr(s) {
    const m = { 'gldn': 'golden', 'shdw': 'shadow' };
    return s.split(/\s+/).map(w => m[w] || w).join(' ');
}

function editDist(a, b) {
    let m = a.length, n = b.length;
    let d = Array.from({ length: m + 1 }, (_, i) => [i]);
    for (let j = 1; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            d[i][j] = a[i - 1] === b[j - 1] ? d[i - 1][j - 1] : Math.min(d[i - 1][j], d[i][j - 1], d[i - 1][j - 1]) + 1;
        }
    }
    return d[m][n];
}

function autoMatchVehicles(vehicleNames, catalogue) {
    let mappings = {};
    let unmatched = [];

    for (let name of vehicleNames) {
        let norm = normalizeName(name);
        let matched = false;

        let aliasModel = null;
        for (let [alias, modelName] of Object.entries(modelAliases)) {
            if (modelName && norm.includes(alias)) {
                aliasModel = modelName;
                break;
            }
        }

        let sortedModels = [...catalogue].sort((a, b) => b.name.length - a.name.length);
        for (let model of sortedModels) {
            let normModel = normalizeName(model.name);
            if (!norm.includes(normModel) && model.name !== aliasModel) continue;

            if (model.variants.length === 0) {
                mappings[name] = { model: model.name, variant: null, images: model.gallery, match_type: 'auto' };
                matched = true;
                break;
            }

            let colorPart = norm.replace(normModel, '').trim();
            if (!colorPart) { matched = true; break; }

            // Generate colorPart alternatives: spelling fixes + abbreviation expansion
            let cps = [colorPart];
            cps.push(colorPart.replace(/\bgr\b/, 'grey').replace(/\bgr$/, 'grey'));
            cps.push(colorPart.replace(/\bgray\b/, 'grey').replace(/\bgray$/, 'grey'));
            let exp = expandAbbr(colorPart);
            if (exp !== colorPart) cps.push(exp);

            let matchFound = false;
            for (let cp of [...new Set(cps)]) {
                let nv;
                // 1) Exact
                let exact = model.variants.find(v => normalizeName(v.name) === cp);
                if (exact) { mappings[name] = { model: model.name, variant: exact.name, images: exact, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 2) Contains (one inside the other)
                let contains = model.variants.find(v => { nv = normalizeName(v.name); return nv.includes(cp) || cp.includes(nv); });
                if (contains) { mappings[name] = { model: model.name, variant: contains.name, images: contains, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 3) Variant name as substring of full norm (bypasses leftover prefix words)
                let normSub = model.variants.find(v => { nv = normalizeName(v.name); return norm.includes(nv); });
                if (normSub) { mappings[name] = { model: model.name, variant: normSub.name, images: normSub, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 4) Space-removed (handles "sunsetstrip" vs "sunset strip")
                let spaceNorm = norm.replace(/\s+/g, '');
                let spaceMatch = model.variants.find(v => { nv = normalizeName(v.name); return spaceNorm.includes(nv.replace(/\s+/g, '')); });
                if (spaceMatch) { mappings[name] = { model: model.name, variant: spaceMatch.name, images: spaceMatch, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 5) Char-length-weighted word overlap > 45%
                let cWords = cp.split(/\s+/).filter(Boolean);
                if (cWords.length >= 2) {
                    let best = null, bestScore = 0;
                    for (let v of model.variants) {
                        let vWords = normalizeName(v.name).split(/\s+/).filter(Boolean);
                        let common = cWords.filter(w => vWords.includes(w));
                        if (common.length === 0) continue;
                        let allWords = [...new Set([...cWords, ...vWords])];
                        let commonLen = common.reduce((s, w) => s + w.length, 0);
                        let unionLen = allWords.reduce((s, w) => s + w.length, 0);
                        let score = commonLen / unionLen;
                        if (score > bestScore && score > 0.45) { bestScore = score; best = v; }
                    }
                    if (best) { mappings[name] = { model: model.name, variant: best.name, images: best, match_type: 'auto' }; matched = true; matchFound = true; break; }
                }

                // 6) Levenshtein edit-distance for misspelled single words
                let bestChar = null, bestCharScore = 0;
                for (let v of model.variants) {
                    let vWords = normalizeName(v.name).split(/\s+/).filter(Boolean);
                    for (let cw of cWords) {
                        if (cw.length < 5) continue;
                        for (let vw of vWords) {
                            if (vw.length < 5 || cw === vw) continue;
                            let score = 1 - editDist(cw, vw) / Math.max(cw.length, vw.length);
                            if (score > bestCharScore && score >= 0.7) { bestCharScore = score; bestChar = v; }
                        }
                    }
                }
                if (bestChar) { mappings[name] = { model: model.name, variant: bestChar.name, images: bestChar, match_type: 'auto' }; matched = true; matchFound = true; break; }
            }
            if (matchFound) break;

            unmatched.push({ name, hint_model: model.name });
            matched = true;
            break;
        }

        if (!matched) {
            unmatched.push({ name, hint_model: null });
        }
    }

    return { mappings, unmatched };
}

// All known DB vehicle names (from the previous mapping file)
const vehicleNames = [
    "Meteor 350 Supernova-Black",
    "Bullet 350 - Battalion Black",
    "HUNTER 350 Tokyo Black",
    "Classic 350-Medallion Bronze",
    "Classic 350 Stealth Black",
    "Hunter 350 Rio White",
    "Meteor 350 Stellar- Marine Blue",
    "GOAN CLASSIC 350 RAVE RED",
    "HUNTER 350-REBEL BLUE",
    "Classic 350 Emerald Grey",
    "Classic 350 Gun Grey",
    "Goanc Classic 350 Trip Teal Green",
    "Hunter 350 Graphite Gr",
    "HIMALAYAN KAMET WHITE C24",
    "Himalayan Kamet White",
    "Meteor 350 Fireball Grey",
    "Hunter 350 Dapper Gray",
    "Hunter 350 Rio White C6",
    "Himalayan Kaza Brown",
    "Super Meteor 650 Astral",
    "Bullet 350 Mid-Standard Black",
    "Classic 350 Halcyon Black",
    "HUNTER 350-LONDON RED",
    "Bullet 350 Mid-THE Standard Black",
    "Bullet 350 Top- Black Gold",
    "HIMALAYAN, MANA BLACK",
    "INTERCEPTOR 650 BLACK Ray",
    "Himalayan Hanle Black",
    "CLASSIC 350 EMERALD GREEN",
    "Classic 350-Commando Sand",
    "CONTINENTAL GT 650 ROCKER RED",
    "Hunter 350  Mumbai Yellow",
    "BULLET 350 MILITARY BLACK",
    "Hunter 350 Tarmac Black",
    "BULLET 350 THE STANDARD BLACK",
    "SUPER METEOR ASTRAL-BLACK",
    "Classic 350-Madras Red",
    "GOAN CLASSIC 350 TRIP TEAL GREEN C2",
    "HUNTER 350 Moonshot White",
    "SUPER METEOR 650 INTERSTELLAR GREEN C22",
    "Shotgun 650 Stencil White",
    "Classic 350-Medallion Bronze C8",
    "METEOR 350 STELLAR MATT GREY",
    "Classic 350 Jodhpur Blue",
    "INTERCEPTOR BEAR 650-GLDN SHDW BLACK",
    "Classic 350 Redditch - Red",
    "METEOR 350 SUNDOWNER ORANGE",
    "Scram 440 Force Teal NT",
    "Scram 440 Trial Blue",
    "Interceptor 650 Barcelo",
    "Classic 650 Twin Vallam",
    "SCRAM 440 FORCE GREY C2",
    "GUERRILLA 450 BRAVA BLUE C11",
    "INTERCEPTOR 650 SUNSETSTRIP",
    "Meteor 350 Aurora Retro Green",
    "GUERRILLA 450 SHADOW ASH GREEN",
    "GUERRILLA 450 APEX BLACK",
    "CONTINENTAL GT 650 Sliptream Blue",
    "INTERCEPTOR 650 MARK 2",
    "GUERRILLA 450TWILIGHT BLUE C11",
    "CONTINENTAL GT 650 MR.CLEAN",
    "Meteor 350 Aurora Red",
    "Meteor 350 Fireball Orange",
    "Classic 650 Twin Black",
    "GUERRILLA 450 PLAYA BLACK"
];

const catalogue = scanCatalogue();
console.log("Catalogue models:");
for (let m of catalogue) {
    console.log(`  ${m.name}: ${m.variants.length} variants, ${m.gallery.length} gallery images`);
    for (let v of m.variants) {
        console.log(`    - ${v.name}: swatch=${v.swatch ? 'yes' : 'no'}, studio=${v.studio ? 'yes' : 'no'}`);
    }
}

let result = autoMatchVehicles(vehicleNames, catalogue);
result._auto_matched = true;

const mappingFile = path.join(__dirname, 'bike-name-mapping.json');
fs.writeFileSync(mappingFile, JSON.stringify(result, null, 2), 'utf8');
console.log(`\nSaved mapping file: ${mappingFile}`);
console.log(`Mappings: ${Object.keys(result.mappings).length}`);
console.log(`Unmatched: ${result.unmatched.length}`);

console.log("\n=== Bullet 350 Mappings ===");
for (let [name, m] of Object.entries(result.mappings)) {
    if (m.model === "Bullet 350") {
        console.log(`  ${name} → ${m.model} / ${m.variant || '(no variant)'} [${m.match_type}]`);
    }
}

console.log("\n=== Hunter 350 Mappings ===");
for (let [name, m] of Object.entries(result.mappings)) {
    if (m.model === "Hunter 350") {
        console.log(`  ${name} → ${m.model} / ${m.variant || '(no variant)'} [${m.match_type}]`);
    }
}

console.log("\n=== Unmatched ===");
for (let u of result.unmatched) {
    console.log(`  ${u.name} (hint: ${u.hint_model})`);
}
