const normalize = value => String(value || '').normalize('NFKC').trim();
const comparable = value => normalize(value).toLocaleLowerCase('it');

function extractEntry(entry) {
  if (!entry || entry.lang_code !== 'it' || !normalize(entry.word) || !normalize(entry.pos)) return null;
  const prompt = normalize(entry.word);
  const translations = [];
  const seen = new Set();
  const append = (translation, context) => {
    if (translation.lang_code !== 'en' || !normalize(translation.word)) return;
    const word = normalize(translation.word);
    const sense = normalize(translation.sense || context);
    const identity = `${comparable(word)}\u0000${comparable(sense)}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    const tags = [...new Set([...(translation.tags || []), ...(translation.raw_tags || [])])];
    const rarityLabel = /^(rare|raro|rara|raramente|archaic|arcaico|arcaica|obsolete|obsoleto|obsoleta|desueto|desueta)$/i;
    const parenthetical = [...sense.matchAll(/\(([^()]*)\)/g)].some(match => match[1].split(/[,;]+/).some(label => rarityLabel.test(label.trim())));
    const rare = tags.some(tag => rarityLabel.test(String(tag).trim())) || parenthetical;
    translations.push({ word, sense, tags, rarity: rare ? 'rare' : 'unknown' });
  };
  for (const translation of entry.translations || []) append(translation, '');
  for (const sense of entry.senses || []) {
    for (const translation of sense.translations || []) append(translation, sense.glosses?.[0] || '');
  }
  if (!translations.length) return null;
  return {
    prompt,
    pos: normalize(entry.pos),
    translations,
    definitions: (entry.senses || []).flatMap(sense => (sense.glosses || []).map(gloss => ({
      text: normalize(gloss),
      tags: [...new Set([...(sense.tags || []), ...(sense.raw_tags || [])])],
    }))).filter(definition => definition.text),
    synonyms: (entry.synonyms || []).map(synonym => normalize(synonym.word)).filter(Boolean),
  };
}

module.exports = { extractEntry };