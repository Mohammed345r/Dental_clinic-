// Folds dist-demo into one HTML file: the script and the stylesheet go inline (fonts are already data: URLs).
import { readFileSync, writeFileSync } from 'node:fs';
const dir = new URL('../dist-demo/', import.meta.url);
let html = readFileSync(new URL('index.html', dir), 'utf8');
html = html.replace(/<script type="module" crossorigin src="\.\/([^"]+)"><\/script>/, (_, f) => `<script type="module">${readFileSync(new URL(f, dir), 'utf8').replace(/<\/script/gi, '<\\/script')}</script>`);
html = html.replace(/<link rel="stylesheet" crossorigin href="\.\/([^"]+)">/, (_, f) => `<style>${readFileSync(new URL(f, dir), 'utf8')}</style>`);
html = html.replace(/<link rel="icon" href="[^"]*" \/>/, '');
// The module script must run after #root exists.
html = html.replace(/(<script type="module">[\s\S]*<\/script>)([\s\S]*?)(<div id="root"><\/div>)/, '$2$3$1');
writeFileSync(new URL('HOLOOL-Dental-demo.html', dir), html);
console.log('HOLOOL-Dental-demo.html', (html.length / 1e6).toFixed(1), 'MB');
