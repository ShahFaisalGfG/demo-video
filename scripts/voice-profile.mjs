// Voice profiles for cloned narration: one person's reference recording, a verified consent recording, and the
// speaker checks that keep cloned clips sounding like them.
//
// Usage:
//   node voice-profile.mjs script                                  a 30-second passage to read for the reference
//   node voice-profile.mjs consent <profile> --speaker "Full Name"  the sentence the speaker reads to give consent
//   node voice-profile.mjs record <file.wav> [--seconds 30]        record from the default microphone
//   node voice-profile.mjs create <profile> --clip <reference> --consent-clip <consent>
//        [--rights own|licensed] [--evidence <permission file>] [--transcript "exact words"]
//        [--model auto|qwen3-tts|neutts-air|xtts|omnivoice] [--no-watermark]
//   node voice-profile.mjs check <profile> | list | delete <profile>
//
// Only the person whose voice it is, or someone holding their written permission, may create a profile. The
// consent recording must be that person reading the generated sentence, which carries a one-time code; the
// profile is refused unless speech recognition hears the sentence and the consent voice matches the reference.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { alignEnvironment, ensureAlignEnv } from './lib/align-venv.mjs';
import { cloneEnvironment, cloneModel, cloneModelDir, ensureCloneEnv, licenseWarning, resolveCloneModel, voiceProfileDir }
  from './lib/clone-env.mjs';
import { demoVideoHome } from './lib/npm-env.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const READING = 'Thanks for joining me. In this short video I will show you how to get set up, find the settings you need, '
  + 'and finish the task without guessing. First, open the dashboard and look for the menu on the left. Next, choose the '
  + 'option you want, check the details, and save your changes. That is all it takes. If anything looks different on your '
  + 'screen, pause the video, compare each step, and try again.';
const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
// Reference limits: cloning models want 6 to 30 seconds of one clean voice and use about 10 to 15 of them.
const MIN_SPEECH = 6;
const MAX_SPEECH = 30;
const KEEP_SECONDS = 15;

const [command, ...rest] = process.argv.slice(2);
const options = {};
const positional = [];
for (let index = 0; index < rest.length; index += 1) {
  if (rest[index] === '--no-watermark') options.noWatermark = true;
  else if (rest[index].startsWith('--')) options[rest[index].slice(2)] = rest[++index];
  else positional.push(rest[index]);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function ffmpeg(args) {
  return spawnSync(ffmpegPath, ['-hide_banner', '-nostats', '-nostdin', ...args], { encoding: 'utf8' });
}

/** Words a recognizer might write for the sentence, lower-case, with digits spelled out. */
function words(text) {
  return String(text).toLowerCase().replace(/\d/g, (digit) => ` ${DIGITS[Number(digit)]} `)
    .replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
}

/** Silent intervals ffmpeg's silencedetect reports, as [start, end] seconds. */
function silences(file, noise = '-40dB', minimum = 0.35) {
  const log = ffmpeg(['-i', file, '-af', `silencedetect=noise=${noise}:d=${minimum}`, '-f', 'null', '-']).stderr;
  const starts = [...log.matchAll(/silence_start: (-?[\d.]+)/g)].map((match) => Number(match[1]));
  const ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((match) => Number(match[1]));
  return starts.map((start, index) => [Math.max(0, start), ends[index] ?? Infinity]);
}

function duration(file) {
  return Number(execFileSync(ffprobeStatic.path, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
    { encoding: 'utf8' }));
}

/** Level statistics: overall RMS, the quietest 50 ms window (the noise floor), and how often the peak hits full scale. */
function levels(file) {
  const log = ffmpeg(['-i', file, '-af', 'astats=length=0.05:measure_overall=RMS_level+RMS_trough+Peak_level+Peak_count+Number_of_samples:measure_perchannel=none',
    '-f', 'null', '-']).stderr;
  const value = (label) => Number(new RegExp(`${label}:\\s*(-?[\\d.]+|-inf)`).exec(log.slice(log.lastIndexOf('Overall')))?.[1]);
  return { rms: value('RMS level dB'), trough: value('RMS trough dB'), peak: value('Peak level dB'),
    peakCount: value('Peak count'), samples: value('Number of samples') };
}

/** Check a reference recording and write the cleaned reference the engines read. */
function prepareReference(source, output, work) {
  const info = JSON.parse(execFileSync(ffprobeStatic.path, ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'stream=sample_rate,channels', '-of', 'json', source], { encoding: 'utf8' })).streams[0];
  if (!info) throw new Error(`${source} has no audio.`);
  const checks = { sourceSampleRate: Number(info.sample_rate) };
  const problems = [];
  const warnings = [];
  if (checks.sourceSampleRate < 16000) problems.push(`the recording is ${info.sample_rate} Hz; use 16 kHz or more (44.1 or 48 kHz is best)`);
  const stats = levels(source);
  checks.clippedShare = stats.peak > -0.1 && stats.samples ? stats.peakCount / stats.samples : 0;
  if (checks.clippedShare > 0.001) problems.push('the recording clips; record again a little further from the microphone');
  checks.snrDb = Number.isFinite(stats.trough) ? Math.round((stats.rms - stats.trough) * 10) / 10 : 99;
  if (checks.snrDb < 20) problems.push(`background noise is high (about ${checks.snrDb} dB under the voice); record in a quieter room`);
  else if (checks.snrDb < 30) warnings.push(`some background noise (about ${checks.snrDb} dB under the voice); a quieter room clones better`);
  // Mono, 24 kHz, low rumble removed, leading and trailing silence trimmed, and a steady level.
  const trimmed = path.join(work, 'trimmed.wav');
  const trim = 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15';
  const result = ffmpeg(['-y', '-i', source, '-ac', '1', '-af',
    `highpass=f=60,${trim},areverse,${trim},areverse,loudnorm=I=-20:TP=-2:LRA=11,aresample=24000`, '-c:a', 'pcm_s16le', trimmed]);
  if (result.status !== 0) throw new Error(`Could not read ${source}: ${result.stderr.trim().slice(-300)}`);
  const total = duration(trimmed);
  const gaps = silences(trimmed);
  const speech = total - gaps.reduce((sum, [start, end]) => sum + Math.min(end, total) - start, 0);
  checks.speechSeconds = Math.round(speech * 10) / 10;
  if (speech < MIN_SPEECH) problems.push(`only ${checks.speechSeconds} s of speech; record at least ${MIN_SPEECH} s (10 to 20 s is best)`);
  if (speech > MAX_SPEECH) warnings.push(`${checks.speechSeconds} s of speech; the first ${KEEP_SECONDS} s are used`);
  const longPauses = silences(trimmed, '-40dB', 1.5).filter(([start, end]) => start > 0.5 && end < total - 0.5);
  if (longPauses.length) warnings.push(`${longPauses.length} pause(s) longer than 1.5 s; cloned speech copies long pauses`);
  // Keep up to 15 s, cut inside a pause so no word is split.
  let keep = total;
  if (total > KEEP_SECONDS + 0.5) {
    const cut = gaps.filter(([start]) => start >= 8 && start <= KEEP_SECONDS).at(-1);
    keep = cut ? cut[0] + 0.15 : KEEP_SECONDS;
  }
  execFileSync(ffmpegPath, ['-v', 'error', '-y', '-i', trimmed, '-t', keep.toFixed(3), '-c:a', 'pcm_s16le', output]);
  checks.referenceSeconds = Math.round(duration(output) * 10) / 10;
  return { checks, problems, warnings };
}

function transcribe(file) {
  const { pythonBin } = ensureAlignEnv();
  const output = execFileSync(pythonBin, ['-I', path.join(scripts, 'transcribe-audio.py'), file],
    { encoding: 'utf8', env: alignEnvironment(true), stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(output.trim().split('\n').at(-1));
}

function speakerSimilarity(model, files) {
  const python = ensureCloneEnv(model);
  const output = execFileSync(python, ['-I', path.join(scripts, 'clone-worker.py'), 'embed', cloneModelDir(), ...files],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: cloneEnvironment() });
  return JSON.parse(output.trim().split('\n').at(-1));
}

function consentFile(profile) {
  return path.join(voiceProfileDir(profile), 'consent-pending.json');
}

function consent(profile) {
  if (!options.speaker) throw new Error('consent needs --speaker "Full Name", the person whose voice this is.');
  const code = crypto.randomInt(1000, 10000).toString();
  const sentence = `I am ${options.speaker}. I agree that Demo Video Studio may create narration in my voice. `
    + `My code is ${code.split('').join(' ')}.`;
  fs.mkdirSync(voiceProfileDir(profile), { recursive: true });
  fs.writeFileSync(consentFile(profile), JSON.stringify({ speaker: options.speaker, code, sentence, created: new Date().toISOString() }, null, 2));
  console.log(JSON.stringify({ profile, sentence, next: 'Record the speaker reading this sentence, then run create.' }, null, 2));
}

function inputDevice() {
  if (process.platform === 'darwin') return ['-f', 'avfoundation', '-i', ':0'];
  if (process.platform === 'linux') return ['-f', 'pulse', '-i', 'default'];
  const list = ffmpeg(['-list_devices', 'true', '-f', 'dshow', '-i', 'dummy']).stderr;
  const name = options.device ?? /"([^"]+)"\s*\(audio\)/.exec(list)?.[1];
  if (!name) throw new Error('No microphone found. Connect one, or record the clip in any app and pass it with --clip.');
  return ['-f', 'dshow', '-i', `audio=${name}`];
}

function record(file) {
  const seconds = Number(options.seconds ?? 30);
  if (!file || !Number.isFinite(seconds) || seconds < 3 || seconds > 120) throw new Error('record <file.wav> [--seconds 3-120]');
  console.log(`[voice] recording ${seconds} s from the microphone into ${file}; speak now ...`);
  const result = ffmpeg(['-y', ...inputDevice(), '-t', String(seconds), '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', file]);
  if (result.status !== 0) throw new Error(`Recording failed: ${result.stderr.trim().slice(-300)}`);
  console.log(`[voice] saved ${file}`);
}

function create(profile) {
  const dir = voiceProfileDir(profile);
  if (!options.clip || !options['consent-clip']) throw new Error('create needs --clip <reference> and --consent-clip <consent recording>.');
  const rights = options.rights ?? 'own';
  if (!['own', 'licensed'].includes(rights)) throw new Error('--rights is "own" (your voice) or "licensed" (written permission).');
  if (rights === 'licensed' && !options.evidence) throw new Error('--rights licensed needs --evidence <the written permission>.');
  if (!fs.existsSync(consentFile(profile))) throw new Error(`Run consent ${profile} --speaker "Full Name" first.`);
  const pending = JSON.parse(fs.readFileSync(consentFile(profile), 'utf8'));
  const model = resolveCloneModel({ cloneModel: options.model ?? 'auto' });
  const warning = licenseWarning(model);
  if (warning) console.warn(`[voice] WARNING: ${warning}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-voice-'));
  try {
    const reference = path.join(work, 'reference.wav');
    const prepared = prepareReference(path.resolve(options.clip), reference, work);
    if (prepared.problems.length) throw new Error(`The reference recording needs another take: ${prepared.problems.join('; ')}.`);
    const heardConsent = transcribe(path.resolve(options['consent-clip']));
    const expected = words(pending.sentence);
    const heard = new Set(words(heardConsent.text));
    const missing = expected.filter((word) => !heard.has(word));
    const code = words(pending.code.split('').join(' '));
    if (code.some((digit) => !heard.has(digit)) || missing.length > Math.floor(expected.length * 0.15)) {
      throw new Error(`The consent recording does not match the consent sentence (heard: "${heardConsent.text}"). `
        + `The speaker reads exactly: "${pending.sentence}"`);
    }
    const transcript = options.transcript ?? transcribe(reference).text;
    // Similarity of the two halves of the reference sets this voice's own baseline, so the floor fits each voice.
    const half = duration(reference) / 2;
    const first = path.join(work, 'first.wav');
    const second = path.join(work, 'second.wav');
    execFileSync(ffmpegPath, ['-v', 'error', '-y', '-i', reference, '-t', half.toFixed(3), first]);
    execFileSync(ffmpegPath, ['-v', 'error', '-y', '-ss', half.toFixed(3), '-i', reference, second]);
    const consentWav = path.join(work, 'consent.wav');
    execFileSync(ffmpegPath, ['-v', 'error', '-y', '-i', path.resolve(options['consent-clip']), '-ac', '1', '-ar', '24000', consentWav]);
    const vectors = speakerSimilarity(model, [reference, first, second, consentWav]);
    const selfSimilarity = vectors.similarity[1][2];
    const consentSimilarity = vectors.similarity[0][3];
    const floor = Math.round(Math.min(0.9, Math.max(0.7, selfSimilarity - 0.15)) * 1000) / 1000;
    if (selfSimilarity < 0.75) throw new Error(`The two halves of the reference sound like different voices (similarity ${selfSimilarity}); `
      + 'record one speaker in a quiet room.');
    if (consentSimilarity < floor) throw new Error(`The consent recording does not sound like the reference voice `
      + `(similarity ${consentSimilarity}, needs ${floor}). The person in the reference must record the consent.`);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(reference, path.join(dir, 'reference.wav'));
    fs.copyFileSync(consentWav, path.join(dir, 'consent.wav'));
    fs.rmSync(path.join(dir, 'engines'), { recursive: true, force: true });
    const profileData = {
      version: 1, name: profile, speaker: pending.speaker, created: new Date().toISOString(), rights,
      evidenceSha256: options.evidence ? sha256(path.resolve(options.evidence)) : null,
      consent: { verified: true, sentence: pending.sentence, heard: heardConsent.text, similarity: consentSimilarity,
        sha256: sha256(path.join(dir, 'consent.wav')) },
      reference: { sha256: sha256(path.join(dir, 'reference.wav')), transcript, ...prepared.checks },
      embedding: vectors.embeddings[0], selfSimilarity, floor, embeddingModel: 'microsoft/wavlm-base-plus-sv',
      model, watermark: !options.noWatermark,
    };
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(profileData, null, 1) + '\n');
    fs.rmSync(consentFile(profile), { force: true });
    for (const message of prepared.warnings) console.warn(`[voice] note: ${message}`);
    console.log(JSON.stringify({ profile, speaker: pending.speaker, model: cloneModel(model).label, transcript,
      checks: prepared.checks, selfSimilarity, consentSimilarity, floor, watermark: profileData.watermark,
      next: `Set narrationConfig.engine "clone" and cloneVoice "${profile}". Check the transcript matches the recording word `
        + 'for word; correct it with --transcript if not.' }, null, 2));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function check(profile) {
  const file = path.join(voiceProfileDir(profile), 'profile.json');
  if (!fs.existsSync(file)) throw new Error(`Voice profile "${profile}" does not exist.`);
  const { embedding, ...summary } = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(JSON.stringify({ ...summary, embeddingSize: embedding.length }, null, 2));
}

function list() {
  const root = path.join(demoVideoHome(), 'voices');
  const names = fs.existsSync(root) ? fs.readdirSync(root).filter((name) => fs.existsSync(path.join(root, name, 'profile.json'))) : [];
  console.log(JSON.stringify(names.map((name) => {
    const { speaker, created, model, rights } = JSON.parse(fs.readFileSync(path.join(root, name, 'profile.json'), 'utf8'));
    return { name, speaker, created, model, rights };
  }), null, 2));
}

/**
 * Delete the profile and every cached copy of audio made with it, in every project cache: the shared clip cache,
 * and each recording's narration clips, assembled tracks, and manifest. Finished videos in project folders belong
 * to the user and are listed, not deleted.
 */
function remove(profile) {
  const dir = voiceProfileDir(profile);
  let clips = 0;
  const recordings = [];
  const cacheRoot = path.join(demoVideoHome(), 'cache');
  for (const project of fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot) : []) {
    const projectDir = path.join(cacheRoot, project);
    if (!fs.statSync(projectDir).isDirectory()) continue;
    const clipDir = path.join(projectDir, 'narration-clips');
    for (const meta of fs.existsSync(clipDir) ? fs.readdirSync(clipDir).filter((name) => name.endsWith('.meta.json')) : []) {
      const file = path.join(clipDir, meta);
      if (JSON.parse(fs.readFileSync(file, 'utf8')).profile !== profile) continue;
      fs.rmSync(file.replace(/\.meta\.json$/, '.wav'), { force: true });
      fs.rmSync(file, { force: true });
      clips += 1;
    }
    for (const name of fs.readdirSync(projectDir)) {
      const manifestFile = path.join(projectDir, name, 'narration-manifest.json');
      if (!fs.existsSync(manifestFile)) continue;
      const { manifest } = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (!manifest.some((entry) => entry.engine === 'clone' && String(entry.voice).startsWith(`${profile} (`))) continue;
      fs.rmSync(path.join(projectDir, name, 'audio'), { recursive: true, force: true });
      for (const file of ['narration-track.wav', 'narration-mastered.wav', 'narration-manifest.json']) {
        fs.rmSync(path.join(projectDir, name, file), { force: true });
      }
      const projectPath = path.join(projectDir, '.project-path');
      recordings.push({ project: fs.existsSync(projectPath) ? fs.readFileSync(projectPath, 'utf8') : project, recording: name });
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify({ deleted: profile, cachedClipsDeleted: clips, recordingsCleared: recordings,
    note: recordings.length ? 'Videos already exported in these projects still contain the voice; delete them there if needed.' : undefined },
  null, 2));
}

try {
  if (command === 'script') console.log(READING);
  else if (command === 'consent') consent(positional[0]);
  else if (command === 'record') record(positional[0]);
  else if (command === 'create') create(positional[0]);
  else if (command === 'check') check(positional[0]);
  else if (command === 'list') list();
  else if (command === 'delete') remove(positional[0]);
  else {
    console.error('Usage: node voice-profile.mjs script | consent <profile> --speaker "Name" | record <file.wav> [--seconds 30] | '
      + 'create <profile> --clip <reference> --consent-clip <consent> [--rights own|licensed --evidence <file>] '
      + '[--transcript "..."] [--model auto|qwen3-tts|neutts-air|xtts|omnivoice] [--no-watermark] | check <profile> | list | '
      + 'delete <profile>');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`[voice] ${error.message}`);
  process.exitCode = 1;
}
