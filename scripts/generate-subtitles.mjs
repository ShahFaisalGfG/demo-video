// Builds one SRT from the measured narration manifests and final compiled durations of
// ordered recording parts.
//
// When the narration engine timed every word (Kokoro), the captions are phrase-level cues
// cut from those word timings, and the exact word times are saved beside the SRT as
// <name>.words.json for word-highlight captions. Otherwise each narrated step is one cue;
// align it to speech with align-subtitles.mjs. Steps with a "chapter" title are listed in
// <name>.chapters.json at the time that step starts.
//
// Usage: node ~/.demo_video/scripts/generate-subtitles.mjs demo/output/<name>.srt part1.recording.json [...parts]
//   [--per-step] [--max-words 8] [--max-line-chars 39]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { demoVideoHome, projectCacheDir } from './lib/npm-env.mjs';
import { groupCaptions, writeChapters, writeWords } from './lib/word-timings.mjs';

const args = process.argv.slice(2);
const flags = new Set(['--per-step']);
const valued = new Set(['--max-words', '--max-line-chars']);
const positional = [];
const options = {};
for (let index = 0; index < args.length; index += 1) {
  if (flags.has(args[index])) options[args[index]] = true;
  else if (valued.has(args[index])) options[args[index]] = Number(args[++index]);
  else positional.push(args[index]);
}
const [outputPath, ...recordingPaths] = positional;
if (!outputPath || !recordingPaths.length) {
  console.error('Usage: node generate-subtitles.mjs <output.srt> <part1.recording.json> [...parts in merge order] '
    + '[--per-step] [--max-words 8] [--max-line-chars 39]');
  process.exit(1);
}
const maxWords = options['--max-words'] ?? 8;
const maxLineChars = options['--max-line-chars'] ?? 39;
if (![maxWords, maxLineChars].every((value) => Number.isInteger(value) && value > 0)) {
  throw new Error('--max-words and --max-line-chars take positive whole numbers.');
}

function srtTime(ms) {
  const value = Math.max(0, Math.round(ms));
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor((value % 3_600_000) / 60_000);
  const seconds = Math.floor((value % 60_000) / 1000);
  const millis = value % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

const cacheRoot = projectCacheDir(demoVideoHome());
const steps = [];
const chapters = [];
let partOffsetMs = 0;
for (const recordingPath of recordingPaths) {
  const name = path.basename(recordingPath).replace(/\.recording\.json$/, '');
  const cacheDir = path.join(cacheRoot, name);
  const { manifest, definitionHash } = JSON.parse(fs.readFileSync(path.join(cacheDir, 'narration-manifest.json'), 'utf-8'));
  if (definitionHash !== crypto.createHash('sha256').update(fs.readFileSync(recordingPath)).digest('hex')) {
    throw new Error('Captions for ' + recordingPath + ' are stale. Regenerate narration and recompile before exporting subtitles.');
  }
  const timingPath = path.join(cacheDir, 'timing.json');
  if (!fs.existsSync(timingPath)) throw new Error('Compile ' + recordingPath + ' before exporting its subtitles.');
  const timing = JSON.parse(fs.readFileSync(timingPath, 'utf-8'));
  const toOutputMs = (ms) => partOffsetMs + Math.max(0, ms - timing.audioTrimMs);
  let cursorMs = 0;
  for (const entry of manifest) {
    if (entry.chapter) chapters.push({ startMs: toOutputMs(cursorMs), title: entry.chapter });
    const cueStart = cursorMs + (entry.leadSilenceMs ?? 0);
    if (entry.narrated && entry.text) {
      steps.push({
        startMs: toOutputMs(cueStart),
        endMs: toOutputMs(cueStart + entry.durationMs),
        text: entry.text,
        words: entry.words?.map((word) => ({ text: word.text,
          start: Math.round(toOutputMs(cueStart + word.start * 1000)) / 1000,
          end: Math.round(toOutputMs(cueStart + word.end * 1000)) / 1000 })),
      });
    }
    cursorMs += (entry.leadSilenceMs ?? 0) + (entry.durationMs ?? 0) + (entry.trailSilenceMs ?? 0);
  }
  partOffsetMs += timing.finalDurationMs;
}

const timed = !options['--per-step'] && steps.length > 0 && steps.every((step) => step.words?.length);
const cues = timed
  ? steps.flatMap((step) => groupCaptions(step.words, { maxWords, maxLineChars }).map((cue) => ({
    startMs: Math.round(cue.start * 1000), endMs: Math.round(cue.end * 1000), text: cue.text })))
  : steps.map(({ startMs, endMs, text }) => ({ startMs, endMs, text }));

for (let index = 0; index < cues.length; index++) {
  if (cues[index].endMs < cues[index].startMs) throw new Error(`Cue ${index + 1} ends before it starts.`);
  if (index > 0 && cues[index].startMs < cues[index - 1].endMs) {
    throw new Error(`Cue ${index + 1} overlaps cue ${index}.`);
  }
}

const body = cues.map((cue, index) =>
  `${index + 1}\n${srtTime(cue.startMs)} --> ${srtTime(cue.endMs)}\n${cue.text}`,
).join('\n\n') + '\n';
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, body);
const wordsFile = writeWords(outputPath, timed ? steps.flatMap((step) => step.words) : null);
const chaptersFile = writeChapters(outputPath, chapters.map((chapter) => ({ start: chapter.startMs / 1000, title: chapter.title })));
console.log(`wrote ${cues.length} ${timed ? 'phrase cue(s) from narration word timings' : 'cue(s), one per narrated step'} `
  + `to ${outputPath}; final cue ends at ${srtTime(cues.at(-1)?.endMs ?? 0)}`
  + (wordsFile ? `; word timings in ${wordsFile}` : '; align to speech for word timings')
  + (chapters.length ? `; ${chapters.length} chapter(s) in ${chaptersFile}` : ''));
