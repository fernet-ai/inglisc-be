const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function exportLexicon(database, outputDir, chunkSize = 10000) {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new Error('Invalid chunk size');
  fs.mkdirSync(outputDir);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const schema = fs.readFileSync(path.join(__dirname, '../services/lexicon-schema.sql'), 'utf8');
    fs.writeFileSync(path.join(outputDir, '00-schema.sql'), schema, { flag: 'wx' });
    const quote = db.prepare('SELECT quote(?) AS value');
    let part = 0;
    let rows = 0;
    let statements = [];
    const flush = () => {
      if (!statements.length) return;
      const name = `${String(++part).padStart(2, '0')}-data.sql`;
      fs.writeFileSync(path.join(outputDir, name), `${statements.join('\n')}\n`, { flag: 'wx' });
      statements = [];
    };
    for (const table of ['lexicon_entries', 'lexicon_translations', 'lexicon_metadata']) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
        const values = Object.values(row).map(value => {
          if (typeof value === 'string' && value.includes('\0')) throw new Error('Cannot export a string containing NUL');
          return quote.get(value).value;
        });
        const statement = `INSERT INTO ${table} VALUES (${values.join(', ')});`;
        if (Buffer.byteLength(statement) > 100000) throw new Error('SQL statement exceeds D1 limit');
        statements.push(statement);
        rows++;
        if (statements.length === chunkSize) flush();
      }
    }
    flush();
    return { rows, parts: part };
  } finally { db.close(); }
}

if (require.main === module) {
  try {
    if (!process.argv[2] || !process.argv[3]) throw new Error('Usage: node scripts/export-lexicon.js database.sqlite new-output-directory');
    console.log(JSON.stringify(exportLexicon(process.argv[2], process.argv[3])));
  } catch (error) { console.error(error); process.exitCode = 1; }
}
module.exports = { exportLexicon };