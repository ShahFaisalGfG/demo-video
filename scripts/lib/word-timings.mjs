// Word-level timing shared by narration, captions, and delivery.
//
// The narration engine times the words it speaks; captions show the written words. The two differ wherever the
// script spells something for the voice ("google.com" is spoken "google dot com", "JSON" is spoken "Jason"), so
// spoken timings are mapped onto caption words with a token diff. Captions keep their exact timings in a sidecar
// next to the SRT, `<name>.words.json`, which every tool that changes timing maps along with the cues.

import fs from 'node:fs';

const normalize = (token) => token.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Matched token index pairs from a longest-common-subsequence diff of two normalized token lists. */
function matchedPairs(left, right) {
  const table = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] && left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] && left[i] === right[j]) pairs.push([i++, j++]);
    else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

/**
 * Time each caption word from the spoken-word timings of the same clip.
 * Words that match keep their spoken times; a run of caption words that differs from a run of spoken words shares
 * that run's span in proportion to word length; a caption word with no spoken counterpart gets a zero-length time.
 */
export function alignWords(displayText, spokenWords) {
  const display = String(displayText).split(/\s+/).filter(Boolean);
  if (!display.length || !spokenWords?.length) return null;
  const pairs = [...matchedPairs(display.map(normalize), spokenWords.map((word) => normalize(word.text))),
    [display.length, spokenWords.length]];
  const timed = [];
  let lastEnd = spokenWords[0].start;
  let displayIndex = 0;
  let spokenIndex = 0;
  for (const [nextDisplay, nextSpoken] of pairs) {
    const gap = display.slice(displayIndex, nextDisplay);
    const spokenGap = spokenWords.slice(spokenIndex, nextSpoken);
    if (gap.length) {
      const start = spokenGap.length ? spokenGap[0].start : lastEnd;
      const end = spokenGap.length ? spokenGap.at(-1).end : lastEnd;
      const total = gap.reduce((sum, word) => sum + word.length, 0);
      let cursor = start;
      for (const word of gap) {
        const wordEnd = cursor + (end - start) * (word.length / total);
        timed.push({ text: word, start: round(cursor), end: round(wordEnd) });
        cursor = wordEnd;
      }
      lastEnd = end;
    }
    if (nextDisplay < display.length) {
      const spoken = spokenWords[nextSpoken];
      timed.push({ text: display[nextDisplay], start: spoken.start, end: spoken.end });
      lastEnd = spoken.end;
    }
    displayIndex = nextDisplay + 1;
    spokenIndex = nextSpoken + 1;
  }
  return timed;
}

function round(seconds) {
  return Math.round(seconds * 1000) / 1000;
}

/** Wrap a phrase onto one line, or two balanced lines when it is longer than maxLineChars. */
export function wrapPhrase(words, maxLineChars) {
  const text = words.join(' ');
  if (text.length <= maxLineChars || words.length < 2) return text;
  let best = null;
  for (let split = 1; split < words.length; split += 1) {
    const first = words.slice(0, split).join(' ');
    const second = words.slice(split).join(' ');
    const score = Math.max(first.length, second.length) * 10 + Math.abs(first.length - second.length);
    if (!best || score < best.score) best = { score, text: `${first}\n${second}` };
  }
  return best.text;
}

/**
 * Group timed words into phrase-level captions of at most maxWords words and two lines of maxLineChars.
 * A phrase also ends at a sentence end once it has minWords words, and a phrase shorter than minSeconds joins
 * the one before it when that stays within the limits.
 */
export function groupCaptions(words, { maxWords = 8, maxLineChars = 39, minWords = 4, minSeconds = 0.65 } = {}) {
  const groups = [];
  let current = [];
  for (const word of words) {
    const candidate = [...current, word];
    if (current.length && (candidate.length > maxWords || candidate.map((item) => item.text).join(' ').length > maxLineChars * 2)) {
      groups.push(current);
      current = [word];
    } else {
      current = candidate;
    }
    if (current.length >= minWords && /[.?!;:]["')\]]*$/.test(current.at(-1).text)) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length) groups.push(current);
  const merged = [];
  for (const group of groups) {
    const previous = merged.at(-1);
    const combined = previous ? [...previous, ...group] : group;
    if (previous && group.at(-1).end - group[0].start < minSeconds && combined.length <= maxWords * 2
      && combined.map((item) => item.text).join(' ').length <= maxLineChars * 2) {
      merged[merged.length - 1] = combined;
    } else {
      merged.push(group);
    }
  }
  // A lone word reads as a fragment: it takes the last word of a longer phrase before it, unless that ends a sentence.
  for (let index = 1; index < merged.length; index += 1) {
    const previous = merged[index - 1];
    if (merged[index].length === 1 && previous.length >= 3 && !/[.?!;:]["')\]]*$/.test(previous.at(-1).text)) {
      merged[index] = [previous.pop(), ...merged[index]];
    }
  }
  return merged.map((group) => ({
    start: group[0].start,
    end: Math.max(group.at(-1).end, group[0].start + 0.05),
    text: wrapPhrase(group.map((item) => item.text), maxLineChars),
    words: group,
  }));
}

/** The word-timing sidecar path for a caption file: demo/output/name.srt becomes demo/output/name.words.json. */
export function wordsPathFor(captionPath) {
  return captionPath.replace(/\.(srt|vtt|ass)$/i, '') + '.words.json';
}

/** Read a word-timing file, or null when it does not exist. */
export function readWordsFile(file) {
  if (!fs.existsSync(file)) return null;
  const { words } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(words) ? words : null;
}

/** Read the word timings saved beside a caption file, or null when there are none. */
export function readWords(captionPath) {
  return readWordsFile(wordsPathFor(captionPath));
}

/** Save word timings beside a caption file, or remove a stale sidecar when there are none. */
export function writeWords(captionPath, words) {
  const file = wordsPathFor(captionPath);
  if (!words?.length) {
    fs.rmSync(file, { force: true });
    return null;
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, words }, null, 1) + '\n');
  return file;
}

/** The chapter sidecar path for a caption file: demo/output/name.srt becomes demo/output/name.chapters.json. */
export function chaptersPathFor(captionPath) {
  return captionPath.replace(/\.(srt|vtt|ass)$/i, '') + '.chapters.json';
}

/** Read the chapters ({ start, title }) saved beside a caption file, or null when there are none. */
export function readChapters(captionPath) {
  const file = chaptersPathFor(captionPath);
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(parsed) ? parsed : parsed.chapters ?? null;
}

/** Save chapters beside a caption file, or remove a stale sidecar when there are none. */
export function writeChapters(captionPath, chapters) {
  const file = chaptersPathFor(captionPath);
  if (!chapters?.length) {
    fs.rmSync(file, { force: true });
    return null;
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, chapters }, null, 1) + '\n');
  return file;
}

/** Map word timings through a time function, dropping words it removes (the function returns null for those). */
export function retimeWords(words, mapTime) {
  if (!words) return null;
  return words.flatMap((word) => {
    const start = mapTime(word.start);
    const end = mapTime(word.end);
    return start === null || end === null ? [] : [{ text: word.text, start: round(start), end: round(Math.max(start, end)) }];
  });
}
