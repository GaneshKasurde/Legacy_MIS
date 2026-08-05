async function run() {
    await import('./index.mjs');
}
run().catch(err => { console.error(err); process.exit(1); });
