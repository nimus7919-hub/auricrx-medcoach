// Guards against the "ubicaci?n" / "b?squedas" class of bug: accents lost to '?' or double-encoded UTF-8.
const fs = require('fs');
const path = require('path');

const files = ['en', 'es', 'pt', 'fr', 'de', 'zh'].map(l => path.join(__dirname, '..', `${l}.json`));
function strings(node, prefix = '', out = []) {
  if (typeof node === 'string') out.push([prefix, node]);
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) strings(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

test.each(files)('%s has no lost accents or mojibake', file => {
  const bad = strings(JSON.parse(fs.readFileSync(file, 'utf8')))
    .map(([key, value]) => [key, value.replace(/https?:\/\/\S+/g, '')])
    .filter(([, value]) => /\p{L}\?\p{L}/u.test(value) || /\uFFFD/.test(value) || /Ã[\u0080-\u00BF]|Â¿|Â¡|â€/.test(value));
  expect(bad).toEqual([]);
});

test('the location disclosure reads correctly in Spanish', () => {
  const es = JSON.parse(fs.readFileSync(files[1], 'utf8'));
  expect(es.locationSearch.disclosure).toContain('ubicación');
  expect(es.locationSearch.disclosure).toContain('búsquedas');
});
