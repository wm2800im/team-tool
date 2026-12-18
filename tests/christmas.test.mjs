import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../christmas.js',import.meta.url),'utf8');
const noelActive=new Function(source.slice(0,source.indexOf('(()=>{'))+';return noelActive;')();

test('Thème de Noël : du 1er au 25 décembre, heure de Paris',()=>{
  assert.equal(noelActive(new Date('2026-11-30T12:00:00Z')),false);
  assert.equal(noelActive(new Date('2026-12-01T00:30:00+01:00')),true);
  assert.equal(noelActive(new Date('2026-12-18T12:00:00Z')),true);
  assert.equal(noelActive(new Date('2026-12-25T23:59:00+01:00')),true,'Tout le 25 à Paris');
  assert.equal(noelActive(new Date('2026-12-25T23:30:00Z')),false,'Déjà le 26 à Paris');
  assert.equal(noelActive(new Date('2027-01-03T12:00:00Z')),false);
});

test('Thème de Noël : décoratif seulement, sans clic intercepté ni stockage',()=>{
  assert.match(source,/#noel-layer\{[^}]*pointer-events:none/);
  assert.doesNotMatch(source,/localStorage|setDoc|fetch\(/);
  assert.match(source,/prefers-reduced-motion/);
});

test('Thème de Noël : chargé par la page et mis en cache',()=>{
  assert.match(readFileSync(new URL('../index.html',import.meta.url),'utf8'),/<script src="\.\/christmas\.js" defer><\/script>/);
  assert.match(readFileSync(new URL('../service-worker.js',import.meta.url),'utf8'),/'\.\/christmas\.js'/);
});
