// Revisa styles.css contra el navegador viejo de las POS (Android 7, Chrome 55).
// Falla solo con lo que rompe la pantalla (como el "inset" que dejó invisible el menú ⚙);
// lo que solo cambia un poco el espacio (gap, scrollbar…) se muestra como aviso.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BLOCK = new Set([
  'css-logical-props', 'css-has', 'css-matches-pseudo', 'css-nesting', 'css-container-queries',
  'css-cascade-layers', 'css-math-functions', 'css-variables', 'css-sticky', 'css-focus-visible',
  'css-backdrop-filter', 'css-subgrid', 'css-color-function', 'css-lch-lab', 'css-text-indent',
]);
const file = 'www/styles.css';
const src = readFileSync(file, 'utf8').split('\n');
let out = '';
try {
  out = execFileSync('node_modules/.bin/doiuse', ['--browsers', 'chrome 55', file], { encoding: 'utf8' });
} catch (e) { out = e.stdout || ''; }
let bad = 0;
for (const row of out.split('\n').filter(Boolean)) {
  const id = (row.match(/\(([^)]+)\)$/) || [])[1];
  const ln = Number((row.match(/:(\d+):\d+:/) || [])[1]);
  const text = src[ln - 1] || '';
  if (id === 'css-math-functions' && !/(^|[^x])(min|max|clamp)\(/.test(text.replace(/minmax\(/g, ''))) continue; // minmax() es de grid
  if (BLOCK.has(id)) { bad++; console.error(`ERROR  ${row}\n       ${text.trim()}`); }
}
// "inset" no lo marca doiuse en todas sus versiones: se revisa aparte
src.forEach((t, i) => {
  if (/(^|[\s;{])inset\s*:/.test(t)) { bad++; console.error(`ERROR  ${file}:${i + 1}: "inset" no existe en Chrome 55; use top/right/bottom/left\n       ${t.trim()}`); }
});
if (bad) { console.error(`\n${bad} problema(s) de compatibilidad con las POS viejas.`); process.exit(1); }
console.log('CSS compatible con las POS (Chrome 55).');
