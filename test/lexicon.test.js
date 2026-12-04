const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createLexicon } = require('../services/lexicon');

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../services/lexicon-schema.sql'), 'utf8'));
  sqlite.exec(`INSERT INTO lexicon_entries VALUES (1, 'penna', 'penna', 'noun', '[]', '[]', 100),
    (2, 'penna', 'penna', 'noun', '[]', '[]', 100),
    (3, 'casa', 'casa', 'noun', '[]', '[]', 101), (4, 'gatto', 'gatto', 'noun', '[]', '[]', 102),
    (5, 'luna', 'luna', 'noun', '[]', '[]', 103), (6, 'xilofono', 'xilofono', 'noun', '[]', '[]', NULL);
    INSERT INTO lexicon_translations VALUES (1, 1, 'pen', 'pen', 'scrivere', '[]', 'unknown'),
    (2, 2, 'feather', 'feather', 'uccello', '[]', 'unknown'), (3, 3, 'feather', 'feather', 'test', '[]', 'unknown'),
    (4, 3, 'house', 'house', 'edificio', '[]', 'unknown'), (5, 4, 'cat', 'cat', 'animale', '[]', 'unknown'),
    (6, 5, 'silver', 'silver', '(raro) argento', '[]', 'rare'), (7, 5, 'moon', 'moon', 'satellite', '[]', 'unknown'),
    (8, 6, 'xylophone', 'xylophone', 'strumento musicale', '[]', 'unknown');`);
  const db = { prepare(sql) { return { async first() { return sqlite.prepare(sql).get() || null; }, bind(...args) { return {
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
  }; } }; } };
  return { sqlite, lexicon: createLexicon(db, () => 0) };
}

test('lookup includes translations from all entries for a prompt', async () => {
  const { sqlite, lexicon } = fixture();
  assert.deepEqual((await lexicon.translations(' PENNA ')).map(row => row.translation), ['pen', 'feather']);
  sqlite.close();
});

test('suggestion excludes competing translations across all meanings', async () => {
  const { sqlite, lexicon } = fixture();
  const suggestion = await lexicon.suggestion('facile');
  assert.equal(suggestion.prompt, 'penna');
  assert.equal(suggestion.translation, 'pen');
  assert.equal(suggestion.sense, 'scrivere');
  assert.equal(suggestion.options.length, 5);
  assert.equal(new Set(suggestion.options).size, 5);
  assert.equal(suggestion.options[suggestion.correctIndex], 'pen');
  assert.ok(!suggestion.options.includes('feather'));
  sqlite.close();
});

test('rare meanings of common words can appear in the difficult tier', async () => {
  const { sqlite, lexicon } = fixture();
  const suggestion = await lexicon.suggestion('difficile');
  assert.equal(suggestion.prompt, 'luna');
  assert.equal(suggestion.translation, 'silver');
  assert.ok(!suggestion.options.includes('moon'));
  sqlite.close();
});

test('a topic label alone is not treated as an explanation', async () => {
  const { sqlite, lexicon } = fixture();
  sqlite.prepare('UPDATE lexicon_translations SET sense = ? WHERE id = 1').run('(tennis)');
  const suggestion = await lexicon.suggestion('facile');
  assert.notEqual(suggestion.translation, 'pen');
  sqlite.close();
});

test('words with unknown frequency can be suggested without claiming they are rare', async () => {
  const { sqlite } = fixture();
  const numbers = [0.5, 0, 0];
  const db = { prepare(sql) { return { async first() { return sqlite.prepare(sql).get() || null; }, bind(...args) { return {
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
  }; } }; } };
  const suggestion = await createLexicon(db, () => numbers.shift() ?? 0).suggestion('difficile');
  assert.equal(suggestion.prompt, 'xilofono');
  assert.equal(suggestion.wordRarityKnown, false);
  sqlite.close();
});