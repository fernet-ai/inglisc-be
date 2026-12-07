const key = value => String(value || '').normalize('NFKC').trim().toLowerCase();
const ranges = { facile: [1, 2000], medio: [2001, 10000], difficile: [10001, Number.MAX_SAFE_INTEGER] };
const minRarePrompts = 20;
const hasContext = `length(trim(CASE WHEN substr(trim(t.sense), 1, 1) = '(' AND instr(t.sense, ')') > 0
  THEN substr(t.sense, instr(t.sense, ')') + 1) ELSE t.sense END)) >= 3`;

function createLexicon(db, random = Math.random) {
  async function translations(prompt) {
    const result = await db.prepare(`SELECT DISTINCT t.translation, t.translation_key, t.sense
      FROM lexicon_entries e JOIN lexicon_translations t ON t.entry_id = e.id
      WHERE e.prompt_key = ?`).bind(key(prompt)).all();
    return result.results;
  }

  async function suggestion(difficulty) {
    const range = ranges[difficulty];
    if (!range) throw new RangeError('Invalid difficulty');
    const max = await db.prepare('SELECT MAX(id) AS max_id FROM lexicon_translations').first();
    let entry;
    let rareAnswer;
    if (difficulty === 'difficile' && max?.max_id && random() < 0.25) {
      const rarePool = await db.prepare(`SELECT COUNT(DISTINCT e.prompt_key) AS count
        FROM lexicon_entries e
        WHERE e.pos IN ('noun', 'verb', 'adj', 'adv') AND length(e.prompt) <= 120
        AND EXISTS (SELECT 1 FROM lexicon_translations t WHERE t.entry_id = e.id
          AND t.sense_rarity = 'rare' AND ${hasContext} AND length(t.translation) <= 80)`).first();
      if (rarePool?.count >= minRarePrompts) {
        const offset = Math.floor(random() * rarePool.count);
        const prompt = await db.prepare(`SELECT e.prompt_key
          FROM lexicon_entries e
          WHERE e.pos IN ('noun', 'verb', 'adj', 'adv') AND length(e.prompt) <= 120
          AND EXISTS (SELECT 1 FROM lexicon_translations t WHERE t.entry_id = e.id
            AND t.sense_rarity = 'rare' AND ${hasContext} AND length(t.translation) <= 80)
          GROUP BY e.prompt_key ORDER BY e.prompt_key LIMIT 1 OFFSET ?`).bind(offset).first();
        if (prompt) {
          entry = await db.prepare(`SELECT e.id, e.prompt, e.pos, e.synonyms, e.frequency_rank, t.translation, t.sense
            FROM lexicon_entries e JOIN lexicon_translations t ON t.entry_id = e.id
            WHERE e.prompt_key = ? AND e.pos IN ('noun', 'verb', 'adj', 'adv') AND length(e.prompt) <= 120
            AND t.sense_rarity = 'rare' AND ${hasContext} AND length(t.translation) <= 80
            ORDER BY e.id, t.id LIMIT 1`).bind(prompt.prompt_key).first();
          if (entry) rareAnswer = { translation: entry.translation, sense: entry.sense };
        }
      }
    }
    if (!entry && difficulty === 'difficile' && random() < 0.2) {
      const maximum = await db.prepare('SELECT MAX(id) AS max_id FROM lexicon_entries').first();
      const firstId = 1 + Math.floor(random() * maximum.max_id);
      const findUnknown = async first => db.prepare(`SELECT e.id, e.prompt, e.pos, e.synonyms, e.frequency_rank
        FROM lexicon_entries e WHERE e.frequency_rank IS NULL AND e.id >= ? AND length(e.prompt) <= 120
        AND e.pos IN ('noun', 'verb', 'adj', 'adv')
        AND EXISTS (SELECT 1 FROM lexicon_translations t WHERE t.entry_id = e.id AND ${hasContext} AND t.sense_rarity <> 'rare' AND length(t.translation) <= 80)
        ORDER BY e.id LIMIT 1`).bind(first).first();
      entry = await findUnknown(firstId) || await findUnknown(1);
    }
    const findEntry = async start => db.prepare(`SELECT e.id, e.prompt, e.pos, e.synonyms, e.frequency_rank
      FROM lexicon_entries e WHERE e.frequency_rank BETWEEN ? AND ?
      AND e.pos IN ('noun', 'verb', 'adj', 'adv') AND length(e.prompt) <= 120
      AND EXISTS (SELECT 1 FROM lexicon_translations t WHERE t.entry_id = e.id AND ${hasContext} AND t.sense_rarity <> 'rare' AND length(t.translation) <= 80)
      ORDER BY e.frequency_rank, e.id LIMIT 1`).bind(start, range[1]).first();
    if (!entry) {
      const highest = await db.prepare('SELECT MAX(frequency_rank) AS max_rank FROM lexicon_entries WHERE frequency_rank BETWEEN ? AND ?').bind(...range).first();
      if (!highest?.max_rank) throw new Error('No eligible dictionary entry for this difficulty');
      const rank = range[0] + Math.floor(random() * (highest.max_rank - range[0] + 1));
      entry = await findEntry(rank) || await findEntry(range[0]);
    }
    if (!entry) throw new Error('No eligible dictionary entry for this difficulty');
    const known = await translations(entry.prompt);
    const answers = rareAnswer ? [rareAnswer] : (await db.prepare(`SELECT t.translation, t.sense FROM lexicon_translations t
      WHERE t.entry_id = ? AND ${hasContext} AND t.sense_rarity <> 'rare' AND length(t.translation) <= 80 ORDER BY t.id`).bind(entry.id).all()).results;
    const answer = answers[Math.floor(random() * answers.length)];
    const excluded = new Set(known.map(item => item.translation_key));
    const start = 1 + Math.floor(random() * max.max_id);
    const findOptions = async first => db.prepare(`SELECT t.translation, t.translation_key
      FROM lexicon_translations t JOIN lexicon_entries e ON e.id = t.entry_id
      WHERE t.id >= ? AND e.pos = ? AND e.prompt_key <> ? AND length(t.translation) <= 80
      ORDER BY t.id LIMIT 100`).bind(first, entry.pos, key(entry.prompt)).all();
    const candidates = [...(await findOptions(start)).results, ...(await findOptions(1)).results];
    const real = [];
    for (const candidate of candidates) {
      if (!excluded.has(candidate.translation_key)) {
        excluded.add(candidate.translation_key);
        real.push(candidate.translation);
        if (real.length === 2) break;
      }
    }
    const root = key(entry.prompt).normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-z]/g, '');
    const fake = [];
    for (const ending of ['ishness', 'inator', 'ification', 'hood', 'wise', 'worthy', 'some', 'ness']) {
      const candidate = `${root}${ending}`;
      if (root.length >= 2 && candidate.length <= 80 && !excluded.has(candidate)) {
        excluded.add(candidate);
        fake.push(candidate);
        if (fake.length === 2) break;
      }
    }
    if (real.length < 2 || fake.length < 2) throw new Error('Insufficient distinct options');
    const options = [answer.translation, ...real, ...fake];
    for (let index = options.length - 1; index > 0; index--) {
      const other = Math.floor(random() * (index + 1));
      [options[index], options[other]] = [options[other], options[index]];
    }
    return { prompt: entry.prompt, translation: answer.translation, sense: answer.sense, pos: entry.pos,
      synonyms: [...new Set(JSON.parse(entry.synonyms))].slice(0, 5), options, correctIndex: options.indexOf(answer.translation), difficulty,
      wordRarityKnown: entry.frequency_rank !== null };
  }

  return { translations, suggestion };
}

module.exports = { createLexicon };