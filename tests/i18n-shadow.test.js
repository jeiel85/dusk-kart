import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// #17: updateRaceFlow() declared `const t = G.simTime`, hiding the i18n `t`, so
// t('race.go') threw at the start signal — the GO banner never showed and the
// start lights never turned off. A function (or class method) in a file that
// imports `t` must not both declare a local `t` and call t('…').
const files = ['src/main.js', 'src/hud.js', 'src/net.js'];

function blocks(src) {
  const lines = src.split('\n');
  const out = [];
  let open = null;
  lines.forEach((line, i) => {
    const start = line.match(/^(function\s+\w+|\s{2}(?:async\s+)?\w+\s*\([^)]*\)\s*\{\s*$)/);
    if (!open && start) open = { name: line.trim(), from: i, indent: line.match(/^\s*/)[0] };
    else if (open && line === `${open.indent}}`) {
      out.push({ name: open.name, line: open.from + 1, indent: open.indent, body: lines.slice(open.from, i + 1).join('\n') });
      open = null;
    }
  });
  return out;
}

for (const file of files) {
  test(`${file}: no function hides the i18n t and then calls it`, () => {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(src, /import \{[^}]*\bt\b[^}]*\} from '\.\/i18n\.js'/);
    const bad = blocks(src)
      // Only declarations directly in the function body shadow `t` for all of it;
      // a `const t` inside a nested callback does not reach a sibling's t('…').
      .filter((b) => new RegExp(`^${b.indent}  (?:const|let|var)\\s+t\\s*=`, 'm').test(b.body) && /\bt\(\s*['`]/.test(b.body))
      .map((b) => `${file}:${b.line} ${b.name}`);
    assert.deepEqual(bad, []);
  });
}
