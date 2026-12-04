CREATE TABLE lexicon_entries (
  id INTEGER PRIMARY KEY,
  prompt TEXT NOT NULL,
  prompt_key TEXT NOT NULL,
  pos TEXT NOT NULL,
  definitions TEXT NOT NULL,
  synonyms TEXT NOT NULL,
  frequency_rank INTEGER
);
CREATE INDEX lexicon_entries_prompt ON lexicon_entries(prompt_key);
CREATE INDEX lexicon_entries_frequency ON lexicon_entries(frequency_rank, id);
CREATE TABLE lexicon_translations (
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES lexicon_entries(id),
  translation TEXT NOT NULL,
  translation_key TEXT NOT NULL,
  sense TEXT NOT NULL,
  tags TEXT NOT NULL,
  sense_rarity TEXT NOT NULL
);
CREATE INDEX lexicon_translations_entry ON lexicon_translations(entry_id);
CREATE INDEX lexicon_translations_key ON lexicon_translations(translation_key);
CREATE INDEX lexicon_translations_rarity ON lexicon_translations(sense_rarity, id);
CREATE TABLE lexicon_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);