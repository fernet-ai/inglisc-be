const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractEntry } = require('../services/lexicon-import');
const { importLexicon } = require('../scripts/import-lexicon');
const { exportLexicon } = require('../scripts/export-lexicon');

test('preserves the context of each translation without guessing from definition order', () => {
  const entry = extractEntry({
    word: 'penna', lang_code: 'it', pos: 'noun',
    senses: [{ glosses: ['appendice degli uccelli'] }, { glosses: ['strumento per scrivere'] }],
    translations: [
      { lang_code: 'en', word: 'feather', sense: 'appendice degli uccelli' },
      { lang_code: 'en', word: 'pen', sense: 'oggetto per scrivere' },
      { lang_code: 'en', word: 'pen', sense: 'oggetto per scrivere' },
      { lang_code: 'fr', word: 'plume' },
    ],
    synonyms: [{ word: 'piuma' }, { word: 'biro' }],
  });
  assert.deepEqual(entry.translations.map(({ word, sense }) => [word, sense]), [
    ['feather', 'appendice degli uccelli'], ['pen', 'oggetto per scrivere'],
  ]);
  assert.deepEqual(entry.synonyms, ['piuma', 'biro']);
});

test('keeps unspecified contexts empty and supports translations attached to a sense', () => {
  const entry = extractEntry({
    word: 'pesca', lang_code: 'it', pos: 'noun',
    translations: [{ lang_code: 'en', word: 'peach' }],
    senses: [{ glosses: ['atto del pescare'], translations: [{ lang_code: 'en', word: 'fishing' }] }],
  });
  assert.deepEqual(entry.translations.map(({ word, sense }) => [word, sense]), [
    ['peach', ''], ['fishing', 'atto del pescare'],
  ]);
  assert.equal(extractEntry({ word: 'cat', lang_code: 'en', pos: 'noun' }), null);
  assert.equal(extractEntry({ word: 'casa', lang_code: 'it', pos: 'noun' }), null);
});

test('marks explicit rarity without assuming unlabelled senses are common', () => {
  const entry = extractEntry({ word: 'luna', lang_code: 'it', pos: 'noun', translations: [
    { lang_code: 'en', word: 'moon', sense: 'satellite' },
    { lang_code: 'en', word: 'silver', sense: '(raro) argento' },
    { lang_code: 'en', word: 'relic', sense: 'oggetto raro e prezioso' },
  ] });
  assert.deepEqual(entry.translations.map(item => item.rarity), ['unknown', 'rare', 'unknown']);
});

test('imports every direct English translation and stores frequency separately', async () => {
  const input = Readable.from([JSON.stringify({
    word: 'penna', lang_code: 'it', pos: 'noun',
    translations: [{ lang_code: 'en', word: 'feather', sense: 'uccello' }, { lang_code: 'en', word: 'pen', sense: 'scrivere' }],
  }) + '\n']);
  const database = `file:lexicon-test-${Date.now()}?mode=memory&cache=shared`;
  const keeper = new DatabaseSync(database);
  const stats = await importLexicon({ input, database, frequencies: new Map([['penna', 42]]) });
  assert.equal(stats.entries, 1);
  assert.equal(stats.translations, 2);
  assert.deepEqual(keeper.prepare('SELECT translation, sense FROM lexicon_translations ORDER BY id').all().map(row => [row.translation, row.sense]), [['feather', 'uccello'], ['pen', 'scrivere']]);
  assert.equal(keeper.prepare('SELECT frequency_rank FROM lexicon_entries').get().frequency_rank, 42);
  keeper.close();
});

test('exports bounded D1 SQL chunks that round-trip text and apostrophes', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'inglisc-lexicon-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const database = path.join(directory, 'source.sqlite');
  const input = Readable.from([JSON.stringify({ word: 'acqua', lang_code: 'it', pos: 'noun', translations: [{ lang_code: 'en', word: 'water', sense: "l'acqua" }] })]);
  await importLexicon({ input, database, metadata: { license: 'CC BY-SA 4.0' } });
  const output = path.join(directory, 'sql');
  assert.deepEqual(exportLexicon(database, output, 1), { rows: 3, parts: 3 });
  const restored = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(output).sort()) restored.exec(fs.readFileSync(path.join(output, file), 'utf8'));
  assert.equal(restored.prepare('SELECT sense FROM lexicon_translations').get().sense, "l'acqua");
  assert.throws(() => exportLexicon(database, output, 1));
  restored.close();
});