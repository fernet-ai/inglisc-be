const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { Readable } = require('node:stream');
const { createGunzip } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { extractEntry } = require('../services/lexicon-import');

const sourceUrl = 'https://kaikki.org/dictionary/downloads/it/it-extract.jsonl.gz';
const frequencyUrl = 'https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/it/it_full.txt';
const key = value => value.normalize('NFKC').trim().toLowerCase();

async function fetchStream(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Readable.fromWeb(response.body);
}

async function importLexicon({ input, database, frequencies = new Map(), metadata = {} }) {
  const schema = fs.readFileSync(path.join(__dirname, '../services/lexicon-schema.sql'), 'utf8');
  const db = new DatabaseSync(database);
  const stats = { records: 0, entries: 0, translations: 0, withContext: 0, withFrequency: 0 };
  try {
    db.exec(schema);
    const insertEntry = db.prepare('INSERT INTO lexicon_entries (prompt, prompt_key, pos, definitions, synonyms, frequency_rank) VALUES (?, ?, ?, ?, ?, ?)');
    const insertTranslation = db.prepare('INSERT INTO lexicon_translations (entry_id, translation, translation_key, sense, tags, sense_rarity) VALUES (?, ?, ?, ?, ?, ?)');
    const insertMetadata = db.prepare('INSERT INTO lexicon_metadata (key, value) VALUES (?, ?)');
    for (const [name, value] of Object.entries(metadata)) insertMetadata.run(name, value);
    db.exec('BEGIN');
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      stats.records++;
      let raw;
      try { raw = JSON.parse(line); } catch { throw new Error(`Invalid JSON on line ${stats.records}`); }
      const entry = extractEntry(raw);
      if (!entry) continue;
      const rank = frequencies.get(key(entry.prompt)) || null;
      const inserted = insertEntry.run(entry.prompt, key(entry.prompt), entry.pos, JSON.stringify(entry.definitions), JSON.stringify(entry.synonyms), rank);
      stats.entries++;
      if (rank) stats.withFrequency++;
      for (const translation of entry.translations) {
        insertTranslation.run(inserted.lastInsertRowid, translation.word, key(translation.word), translation.sense, JSON.stringify(translation.tags), translation.rarity);
        stats.translations++;
        if (translation.sense) stats.withContext++;
      }
    }
    db.exec('COMMIT');
    db.exec('ANALYZE');
    return stats;
  } finally {
    db.close();
  }
}

async function main() {
  const database = process.argv[2];
  if (!database) throw new Error('Usage: node scripts/import-lexicon.js /path/to/new-database.sqlite');
  if (fs.existsSync(database)) throw new Error(`Database already exists: ${database}`);
  const frequencyStream = await fetchStream(frequencyUrl);
  const frequencies = new Map();
  let rank = 0;
  for await (const line of readline.createInterface({ input: frequencyStream, crlfDelay: Infinity })) {
    const [word] = line.trim().split(/\s+/);
    if (word && !frequencies.has(key(word))) frequencies.set(key(word), ++rank);
  }
  const input = (await fetchStream(sourceUrl)).pipe(createGunzip());
  const stats = await importLexicon({
    input, database, frequencies,
    metadata: {
      source: sourceUrl,
      attribution: 'Wiktionary contributors, extracted by Wiktextract and distributed by Kaikki.org',
      license: 'CC BY-SA 4.0',
      license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      frequency_source: frequencyUrl,
      frequency_attribution: 'FrequencyWords by hermitdave, based on OpenSubtitles',
      frequency_license: 'CC BY-SA 4.0',
      imported_at: new Date().toISOString(),
    },
  });
  console.log(JSON.stringify({ ...stats, bytes: fs.statSync(database).size }, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { importLexicon };