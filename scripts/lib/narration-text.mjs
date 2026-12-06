import fs from 'node:fs';
import path from 'node:path';

// Kokoro and Piper both phonemize with espeak-ng, which spells plain capitals
// letter by letter in most positions. Spaced letters backfire: "A P I" turns
// the leading A into the article ("a P I"). Hyphenated letters fix the few
// abbreviations espeak-ng reads as words in some positions, such as AWS as
// "awz" at the end of a sentence.
const DEFAULT_PRONUNCIATIONS = {
  AI: 'AI',
  API: 'API',
  AWS: 'A-W-S',
  CSV: 'CSV',
  ECS: 'E-C-S',
  ID: 'ID',
  JSON: 'Jason',
  OAuth: 'Oh auth',
  PDF: 'PDF',
  QHD: 'QHD',
  RLS: 'RLS',
  SAGE: 'Sage',
  SRT: 'SRT',
  UI: 'UI',
  URL: 'URL',
  UX: 'U-X',
  XLSX: 'XLSX',
  XML: 'XML',
};

// espeak-ng drops the plural of an abbreviation ("IDs" sounds like "ID").
// Spelling the last letter's name as a plural keeps it: "I-Dees", "P-D-Effs".
const LETTER_PLURALS = {
  A: 'Ays', B: 'Bees', C: 'Cees', D: 'Dees', E: 'Ees', F: 'Effs', G: 'Gees', H: 'Aitches', I: 'Eyes',
  J: 'Jays', K: 'Kays', L: 'Ells', M: 'Ems', N: 'Ens', O: 'Ohs', P: 'Pees', Q: 'Cues', R: 'Ars', S: 'Esses',
  T: 'Tees', U: 'Yous', V: 'Vees', W: 'Double-yous', X: 'Exes', Y: 'Wyes', Z: 'Zees',
};

// Familiar suffixes distinguish web addresses from file names and API identifiers.
const HOST_SUFFIX = '(?:com|org|net|edu|gov|mil|io|ai|app|dev|co|uk|us|ca|au|nz|de|fr|in|jp|pk|eu)';
const HOST_LABEL = '[a-z0-9]+(?:-[a-z0-9]+)*';
const WRITTEN_HOST = '(?:' + HOST_LABEL + '\\.)+' + HOST_SUFFIX;
const WRITTEN_ADDRESS = '[a-z0-9_%+-]+(?:\\.[a-z0-9_%+-]+)*@' + WRITTEN_HOST;
// Spoken addresses leave out the suffixes "in" and "us" and never start on a determiner, so prose
// such as "the dot com boom" or "a dot in the name" keeps its words in captions.
const SPOKEN_SUFFIX = '(?:com|org|net|edu|gov|mil|io|ai|app|dev|co|uk|ca|au|nz|de|fr|jp|pk|eu)';
const PROSE_START = '(?:a|an|the|one|this|that|each|every|any|no|per|some)\\b';
const SPOKEN_HOST = new RegExp('\\b(?!' + PROSE_START + ')(?:' + HOST_LABEL + ' dot )+' + SPOKEN_SUFFIX + '\\b', 'gi');
const WRITTEN_CONTACT = new RegExp('\\b(?:' + WRITTEN_ADDRESS + '|' + WRITTEN_HOST
  + ')(?![\\w@-]|\\.[a-z0-9])', 'gi');
const CONTACT_SYMBOLS = { '.': ' dot ', '@': ' at ', '-': ' dash ', '_': ' underscore ', '+': ' plus ', '%': ' percent ' };

function escapePattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadDictionary(config, baseDir) {
  let additions = {};
  if (config.pronunciationFile) {
    const dictionaryPath = path.resolve(baseDir, config.pronunciationFile);
    additions = JSON.parse(fs.readFileSync(dictionaryPath, 'utf8'));
  }
  return {
    ...DEFAULT_PRONUNCIATIONS,
    ...additions,
    ...(config.pronunciations ?? {}),
  };
}

function termPattern(term) {
  const boundary = /\w/.test(term.at(0) ?? '') && /\w/.test(term.at(-1) ?? '');
  return new RegExp(boundary ? `\\b${escapePattern(term)}\\b` : escapePattern(term), 'gi');
}

function replaceTerms(text, dictionary) {
  return Object.entries(dictionary)
    .sort(([left], [right]) => right.length - left.length)
    .reduce((value, [term, pronunciation]) => value.replace(termPattern(term), pronunciation), text);
}

function readWrittenContacts(text, dictionary) {
  let end = 0;
  let result = '';
  for (const { 0: contact, index } of text.matchAll(WRITTEN_CONTACT)) {
    result += replaceTerms(text.slice(end, index), dictionary);
    const custom = Object.keys(dictionary).find((term) => term.toLowerCase() === contact.toLowerCase());
    result += custom === undefined
      ? contact.split(/([.@_+%-])/).map((part) => CONTACT_SYMBOLS[part] ?? replaceTerms(part, dictionary)).join('')
      : dictionary[custom];
    end = index + contact.length;
  }
  return result + replaceTerms(text.slice(end), dictionary);
}

/** Speak abbreviation plurals: a word reading gets an s ("Jasons"), spelled letters end on a plural letter name. */
function spellPlurals(text, dictionary) {
  return text.replace(/\b([A-Z]{2,6})s\b/g, (_, singular) => {
    const reading = dictionary[singular] ?? singular;
    if (/[a-z]/.test(reading)) return `${reading}s`;
    const letters = reading.replace(/[^A-Z]/g, '');
    return [...letters.slice(0, -1), LETTER_PLURALS[letters.at(-1)]].join('-');
  });
}

function lintNarration(text, config) {
  const warnings = [];
  const maxSentenceWords = config.maxSentenceWords ?? 28;
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const words = sentence.trim().split(/\s+/).filter(Boolean);
    if (words.length > maxSentenceWords) {
      warnings.push(`Sentence has ${words.length} words; target ${maxSentenceWords} or fewer.`);
    }
  }
  const dictionary = loadDictionary(config, config.baseDir ?? process.cwd());
  const prose = text.replace(WRITTEN_CONTACT, ' ');
  const unknownAcronyms = [...new Set(prose.match(/\b[A-Z][A-Z0-9]{1,}\b/g) ?? [])]
    .filter((term) => !(term in dictionary));
  if (unknownAcronyms.length) {
    warnings.push(`Add pronunciations for: ${unknownAcronyms.join(', ')}. Map a spelled term to itself (SPF) `
      + 'or to hyphenated letters (A-W-S), and a spoken word to its reading (SAGE: Sage).');
  }
  const spacedArticles = Object.entries(dictionary)
    .filter(([term, spoken]) => termPattern(term).test(text) && /(^|\s)A( [A-Z])+(\s|$)/.test(spoken))
    .map(([term]) => term);
  if (spacedArticles.length) {
    warnings.push(`Spaced letters starting with A are read as the article: ${spacedArticles.join(', ')}. `
      + 'Use plain capitals or hyphens (A-P-I).');
  }
  if (/\([^)]{45,}\)/.test(text)) warnings.push('Long parenthetical phrasing may sound unnatural.');
  return warnings;
}

/**
 * Prepare caption text and speech text for one narration line.
 * `spoken` replaces the words given to the voice (for example past-tense "read" as "red"); captions keep `text`.
 * `captionChanges` lists each spoken address the caption writes as an address, such as "google dot com".
 */
export function prepareNarration(text, config = {}, baseDir = process.cwd(), spoken = undefined) {
  const captionChanges = [];
  const displayText = String(text).replace(/\s+/g, ' ').trim()
    .replace(SPOKEN_HOST, (host) => {
      const written = host.replace(/ dot /gi, '.').toLowerCase();
      captionChanges.push(`Captions show "${host}" as ${written}. Write "dot-com" for the word.`);
      return written;
    });
  const speechSource = String(spoken ?? displayText).replace(/\s+/g, ' ').trim();
  const normalized = speechSource.replace(/[\u2013\u2014]/g, ',').replace(/\s*,\s*/g, ', ');
  const dictionary = loadDictionary(config, baseDir);
  // espeak-ng drops the s of abbreviation plurals, so Kokoro and Piper hear them spelled; cloning models read "IDs" as written.
  const contacts = readWrittenContacts(normalized, dictionary);
  const spokenText = (config.engine === 'clone' ? contacts : spellPlurals(contacts, dictionary)).replace(/\s+/g, ' ').trim();
  const warnings = lintNarration(speechSource, { ...config, baseDir });
  if (config.strictNarration && warnings.length) {
    throw new Error(`Narration quality check failed: ${warnings.join(' ')}`);
  }
  return { displayText, spokenText, warnings, captionChanges };
}

export { DEFAULT_PRONUNCIATIONS };
