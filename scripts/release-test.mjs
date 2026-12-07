import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ffmpeg from 'ffmpeg-static';
import ffprobe from 'ffprobe-static';
import { parseSrt, formatSrt, formatAss } from './lib/captions.mjs';
import { editTimeline, retimeCues } from './lib/edit-timeline.mjs';
import { mp4Layout } from './lib/mp4-boxes.mjs';
import { applyRecordingPreset } from './lib/presets.mjs';
import { stageLayout } from './lib/sharp-capture.mjs';
import { alignWords, groupCaptions, readChapters, readWords, writeChapters, writeWords } from './lib/word-timings.mjs';
import { cachedNarration } from './lib/narration-cache.mjs';
import { synthesize, disposeSynthesizer } from './lib/synthesize.mjs';
import { systemPython } from './lib/python-venv.mjs';
import { checkForUpdate, compareVersions, verifiedManifest, verifySignature } from './lib/update-check.mjs';
import { updateSkill } from './update-skill.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-release-test-'));
const scripts = path.dirname(fileURLToPath(import.meta.url));

/** Run a bundled command inside the disposable test workspace. */
function runScript(name, ...args) {
  return execFileSync(process.execPath, [path.join(scripts, name), ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000,
  });
}

/** Measure encoded stream duration for observable timing assertions. */
function duration(file) {
  return Number(execFileSync(ffprobe.path, ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', file], { encoding: 'utf8' }));
}

/** Hash a compressed stream to verify copy paths and paired audio identity. */
function streamHash(file, kind) {
  return execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', `0:${kind}:0`, '-c', 'copy',
    '-f', 'hash', '-hash', 'sha256', '-'], { encoding: 'utf8' }).trim();
}

/**
 * Check signed updates against a local release server: an ephemeral key stands in for the release
 * key and a disposable home folder for the user's, so nothing reaches the network or real installs.
 */
async function testSignedUpdates(workspace) {
  const keyPair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const signer = keyPair();
  const stranger = keyPair();
  const sign = (data, key = signer.privateKey) =>
    `${crypto.sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }).toString('base64')}\n`;

  const sample = Buffer.from('{"name":"demo-video"}\n');
  assert.ok(verifySignature(sample, sign(sample), [signer.publicKey]));
  assert.ok(verifySignature(sample, sign(sample), [stranger.publicKey, signer.publicKey]), 'a rotated key list');
  assert.ok(!verifySignature(Buffer.from('{"name":"demo-videO"}\n'), sign(sample), [signer.publicKey]), 'tampered data');
  assert.ok(!verifySignature(sample, sign(sample), [stranger.publicKey]), 'wrong key');
  assert.ok(!verifySignature(sample, sign(sample, stranger.privateKey), [signer.publicKey]), 'signed by another key');
  assert.ok(!verifySignature(sample, 'bm90IGEgc2lnbmF0dXJl\n', [signer.publicKey]), 'short signature');
  assert.ok(!verifySignature(sample, sign(sample), []), 'no trusted keys');

  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.ok(compareVersions('2.0.0', '1.99.99') > 0);
  assert.ok(compareVersions('1.7.0', '1.7.1') < 0);
  assert.equal(compareVersions('1.7.0', '1.7.0'), 0);
  for (const invalid of ['1.7', 'v1.7.0', '1.7.0-beta', '']) assert.throws(() => compareVersions(invalid, '1.7.0'), /X\.Y\.Z/);

  const updateRoot = path.join(workspace, 'update');
  const stage = path.join(updateRoot, 'stage', 'demo-video-studio');
  fs.cpSync(scripts, path.join(stage, 'scripts'), { recursive: true, filter: (source) => path.basename(source) !== '__pycache__' });
  fs.writeFileSync(path.join(stage, 'SKILL.md'), '---\nname: demo-video-studio\n---\n');
  fs.writeFileSync(path.join(stage, 'VERSION'), '9.0.0\n');
  const releaseDir = path.join(updateRoot, 'release');
  execFileSync(systemPython('the update test'), ['-I', path.join(scripts, 'package-skill.py'), stage, releaseDir], { stdio: 'ignore' });
  const manifestBytes = fs.readFileSync(path.join(releaseDir, 'skill-manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  assert.deepEqual([manifest.name, manifest.archive], ['demo-video-studio', 'demo-video-studio_9.0.0_skill.zip']);
  // Copies installed as demo-video read release-manifest.json, which names a demo-video archive of the same skill.
  const legacyBytes = fs.readFileSync(path.join(releaseDir, 'release-manifest.json'));
  const legacyManifest = verifiedManifest(legacyBytes, sign(legacyBytes), [signer.publicKey], 'demo-video');
  assert.equal(legacyManifest.archive, 'demo-video_9.0.0_skill.zip');
  assert.throws(() => verifiedManifest(legacyBytes, sign(legacyBytes), [signer.publicKey]), /demo-video-studio skill archive/);
  const assets = new Map();
  const publish = (data, signature = sign(data)) => {
    assets.set('skill-manifest.json', data);
    assets.set('skill-manifest.json.sig', Buffer.from(signature));
  };
  assets.set(manifest.archive, fs.readFileSync(path.join(releaseDir, manifest.archive)));
  publish(manifestBytes);

  // Mirrors GitHub: the latest-release link redirects to the tagged download.
  const served = [];
  const server = http.createServer((request, response) => {
    served.push(request.url);
    const latest = /^\/releases\/latest\/download\/([^/]+)$/.exec(request.url);
    if (latest) {
      response.writeHead(302, { Location: `/releases/download/v${manifest.version}/${latest[1]}` });
      response.end();
      return;
    }
    const tagged = new RegExp(`^/releases/download/v${manifest.version}/([^/]+)$`).exec(request.url);
    const body = tagged && assets.get(tagged[1]);
    response.writeHead(body ? 200 : 404);
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const releasesUrl = `http://127.0.0.1:${server.address().port}/releases`;

  const home = path.join(updateRoot, 'home');
  const savedEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME', 'DEMO_VIDEO_NO_UPDATE_CHECK']
    .map((name) => [name, process.env[name]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
  delete process.env.DEMO_VIDEO_NO_UPDATE_CHECK;
  try {
    const cacheFile = path.join(updateRoot, 'update-check.json');
    const options = { releasesUrl, publicKeys: [signer.publicKey], cacheFile };
    const offered = await checkForUpdate('1.7.0', options);
    assert.deepEqual([offered.status, offered.latest], ['update-available', '9.0.0']);
    let requests = served.length;
    assert.equal((await checkForUpdate('1.7.0', options)).status, 'update-available');
    assert.equal(served.length, requests, 'a fresh saved check is reused without a request');
    assert.equal((await checkForUpdate('9.0.0', options)).status, 'up-to-date');
    assert.ok(served.length > requests, 'another installed version checks again');
    requests = served.length;
    const dayOld = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(cacheFile, dayOld, dayOld);
    await checkForUpdate('9.0.0', options);
    assert.ok(served.length > requests, 'a saved check older than a day is repeated');
    requests = served.length;
    const momentAhead = (Date.now() + 500) / 1000;
    fs.utimesSync(cacheFile, momentAhead, momentAhead);
    await checkForUpdate('9.0.0', options);
    assert.equal(served.length, requests, 'a file time a moment ahead of the clock still counts');
    const hourAhead = (Date.now() + 60 * 60 * 1000) / 1000;
    fs.utimesSync(cacheFile, hourAhead, hourAhead);
    await checkForUpdate('9.0.0', options);
    assert.ok(served.length > requests, 'a file time far ahead of the clock is checked again');

    fs.rmSync(cacheFile);
    publish(Buffer.from(manifestBytes.toString().replace('"9.0.0"', '"9.0.1"')), sign(manifestBytes));
    assert.equal((await checkForUpdate('1.7.0', options)).status, 'unverified', 'a tampered manifest is not offered');
    fs.rmSync(cacheFile);
    publish(manifestBytes, sign(manifestBytes, stranger.privateKey));
    assert.equal((await checkForUpdate('1.7.0', options)).status, 'unverified', 'a manifest signed by another key');
    fs.rmSync(cacheFile);
    assert.equal((await checkForUpdate('1.7.0', { ...options, releasesUrl: `${releasesUrl}/missing` })).status, 'failed');
    requests = served.length;
    assert.equal((await checkForUpdate('1.7.0', { ...options, publicKeys: [] })).status, 'not-configured');
    process.env.DEMO_VIDEO_NO_UPDATE_CHECK = '1';
    assert.equal((await checkForUpdate('1.7.0', options)).status, 'disabled');
    delete process.env.DEMO_VIDEO_NO_UPDATE_CHECK;
    assert.equal(served.length, requests, 'an unconfigured or disabled check makes no request');

    const claudeRoot = path.join(home, '.claude', 'skills');
    // A copy installed as demo-video by 1.7.0 or earlier: the update installs demo-video-studio and moves it out.
    const outdated = path.join(claudeRoot, 'demo-video');
    const renamed = path.join(claudeRoot, 'demo-video-studio');
    fs.mkdirSync(outdated, { recursive: true });
    fs.writeFileSync(path.join(outdated, 'VERSION'), '1.7.0\n');
    fs.writeFileSync(path.join(outdated, 'previous-only.txt'), 'previous copy');
    // Up to 1.6.1 a backup stayed beside the installed copy, where hosts load it as a second skill.
    const backupsRoot = path.join(home, '.demo_video', 'backups');
    fs.mkdirSync(path.join(claudeRoot, 'demo-video.backup-2020-01-01T00-00-00-000Z'));
    fs.mkdirSync(path.join(backupsRoot, 'claude', 'demo-video.backup-2021-01-01T00-00-00-000Z'), { recursive: true });
    const current = path.join(home, '.agents', 'skills', 'demo-video-studio');
    fs.mkdirSync(current, { recursive: true });
    fs.writeFileSync(path.join(current, 'VERSION'), '9.0.0\n');
    const unversioned = path.join(home, '.codex', 'skills', 'demo-video-studio');
    fs.mkdirSync(unversioned, { recursive: true });
    const updateOptions = { releasesUrl, publicKeys: [signer.publicKey] };

    const wrongChecksum = Buffer.from(manifestBytes.toString().replace(manifest.sha256, '0'.repeat(64)));
    publish(wrongChecksum);
    await assert.rejects(updateSkill(updateOptions), /failed its checksum/);
    publish(manifestBytes, sign(manifestBytes, stranger.privateKey));
    await assert.rejects(updateSkill(updateOptions), /valid signature/);
    assert.equal(fs.readFileSync(path.join(outdated, 'VERSION'), 'utf8').trim(), '1.7.0', 'a refused update changes nothing');

    publish(manifestBytes);
    const result = await updateSkill(updateOptions);
    assert.deepEqual(result.updated.map((copy) => copy.host), ['claude']);
    assert.equal(fs.readFileSync(path.join(renamed, 'VERSION'), 'utf8').trim(), '9.0.0');
    assert.ok(!fs.existsSync(path.join(renamed, 'previous-only.txt')));
    assert.deepEqual(fs.readdirSync(claudeRoot), ['demo-video-studio'], 'the legacy copy and its backups leave the skill folder');
    const backups = fs.readdirSync(path.join(backupsRoot, 'claude'));
    assert.equal(backups.length, 1, 'each host keeps only its newest backup');
    assert.ok(fs.existsSync(path.join(backupsRoot, 'claude', backups[0], 'previous-only.txt')));
    assert.deepEqual(fs.readdirSync(path.dirname(current)), ['demo-video-studio'], 'a current copy is left alone');
    assert.deepEqual(fs.readdirSync(unversioned), [], 'a folder without VERSION is not an installed copy');
    assert.ok(!fs.existsSync(path.join(home, '.cursor')), 'hosts without a copy get none');
    const saved = JSON.parse(fs.readFileSync(path.join(home, '.demo_video', 'update-check.json'), 'utf8'));
    assert.deepEqual([saved.status, saved.current], ['up-to-date', '9.0.0']);

    requests = served.length;
    assert.deepEqual((await updateSkill(updateOptions)).updated, []);
    assert.ok(!served.slice(requests).some((url) => url.endsWith('.zip')), 'an up-to-date skill downloads no archive');

    // Backups of another skill folder go to ~/.demo_video/backups/destination-<hash of its path>.
    const install = (...args) => execFileSync(process.execPath, [path.join(stage, 'scripts', 'install-skill.mjs'), ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    const projectSkills = path.join(updateRoot, 'project', '.claude', 'skills');
    const leftover = path.join(projectSkills, 'demo-video-studio.backup-2020-01-01T00-00-00-000Z');
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, 'SKILL.md'), '---\nname: demo-video-studio\n---\n');
    install('--destination', projectSkills);
    assert.deepEqual(fs.readdirSync(projectSkills), ['demo-video-studio'], 'an install moves an earlier backup out');
    assert.throws(() => install('--destination', projectSkills), /--force/, 'an install keeps a copy without --force');
    fs.writeFileSync(path.join(projectSkills, 'demo-video-studio', 'previous-only.txt'), 'previous copy');
    install('--destination', projectSkills, '--force');
    assert.deepEqual(fs.readdirSync(projectSkills), ['demo-video-studio'], 'a replaced copy leaves the skill folder');
    const destinations = fs.readdirSync(backupsRoot).filter((name) => name.startsWith('destination-'));
    assert.equal(destinations.length, 1, 'another skill folder gets one backup folder');
    const destinationBackups = path.join(backupsRoot, destinations[0]);
    const kept = fs.readdirSync(destinationBackups).sort();
    assert.equal(kept.length, 2, 'install-skill.mjs prunes nothing');
    assert.ok(fs.existsSync(path.join(destinationBackups, kept[0], 'SKILL.md')), 'the earlier backup moves intact');
    assert.ok(fs.existsSync(path.join(destinationBackups, kept[1], 'previous-only.txt')), 'the replaced copy is kept');
    install('--destination', claudeRoot, '--force');
    assert.equal(fs.readdirSync(path.join(backupsRoot, 'claude')).length, 2, 'a host skill folder uses the host backup folder');

    // A 1.7.0 updater downloads the legacy archive and runs the installer inside it, from a folder named demo-video.
    const legacyRoot = path.join(updateRoot, 'legacy');
    execFileSync(systemPython('the legacy archive check'), ['-I', '-m', 'zipfile', '-e',
      path.join(releaseDir, legacyManifest.archive), legacyRoot], { stdio: 'ignore' });
    const oldCopy = path.join(projectSkills, 'demo-video');
    fs.mkdirSync(oldCopy);
    fs.writeFileSync(path.join(oldCopy, 'VERSION'), '1.7.0\n');
    execFileSync(process.execPath, [path.join(legacyRoot, 'demo-video', 'scripts', 'install-skill.mjs'), '--destination',
      projectSkills, '--force'], { stdio: 'ignore', timeout: 120000 });
    assert.deepEqual(fs.readdirSync(projectSkills), ['demo-video-studio'], 'the legacy installer migrates an old copy');
    assert.equal(fs.readFileSync(path.join(projectSkills, 'demo-video-studio', 'VERSION'), 'utf8').trim(), '9.0.0');
  } finally {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  const cues = [{ start: 0.4, end: 1.6, text: 'Open the workspace.' },
    { start: 4, end: 5.6, text: 'Choose a contact.\nReview the result.' }];
  assert.deepEqual(parseSrt(formatSrt(cues)), cues);
  assert.deepEqual(parseSrt(''), []);
  assert.throws(() => parseSrt('1\n00:00:03,000 --> 00:00:02,000\nInvalid'));
  assert.throws(() => editTimeline(8, [[0, 9]]));
  assert.throws(() => editTimeline(8, [[0, 8]]));
  const timeline = editTimeline(8, [[7, 8], [2, 2.7], [2.5, 3]], 1.25);
  assert.ok(Math.abs(timeline.duration - 4.8) < 0.001);
  const mapped = retimeCues(cues, timeline);
  assert.equal(mapped[0].start, 0.32);
  assert.ok(Math.abs(mapped[1].start - 2.4) < 0.001);
  assert.throws(() => retimeCues(cues, editTimeline(8, [[0.6, 1]])));
  assert.ok(!formatAss([{ start: 0, end: 1, text: '{\\pos(1,1)}' }], 640, 360).includes('{\\pos'));

  const source = path.join(root, 'source.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '8',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source]);
  fs.writeFileSync(path.join(root, 'captions.srt'), formatSrt(cues));
  const spec = path.join(root, 'delivery.json');
  fs.writeFileSync(spec, JSON.stringify({ source: 'source.mp4', captions: 'captions.srt',
    outputPrefix: "viewer's edited demo", speed: 1.25, cuts: [[2, 3], [7, 8]] }));
  runScript('deliver-video.mjs', spec);
  const clean = path.join(root, "viewer's edited demo.mp4");
  const burned = path.join(root, "viewer's edited demo_subtitled.mp4");
  assert.ok(Math.abs(duration(clean) - 4.8) < 0.15);
  assert.ok(Math.abs(duration(clean) - duration(burned)) < 0.06);
  assert.equal(streamHash(clean, 'a'), streamHash(burned, 'a'));
  assert.notEqual(streamHash(clean, 'v'), streamHash(burned, 'v'));
  assert.deepEqual(parseSrt(fs.readFileSync(path.join(root, "viewer's edited demo.srt"), 'utf8')),
    parseSrt(formatSrt(mapped)));
  assert.throws(() => runScript('deliver-video.mjs', spec));

  const replacement = path.join(root, 'replacement.wav');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-t', '8', replacement]);
  fs.writeFileSync(spec, JSON.stringify({ source: 'source.mp4', audio: 'replacement.wav',
    outputPrefix: 'audio-only', burnCaptions: false }));
  runScript('deliver-video.mjs', spec);
  assert.equal(streamHash(source, 'v'), streamHash(path.join(root, 'audio-only.mp4'), 'v'));
  assert.notEqual(streamHash(source, 'a'), streamHash(path.join(root, 'audio-only.mp4'), 'a'));

  const silent = path.join(root, 'silent.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-i', source, '-an', '-c:v', 'copy', silent]);
  fs.writeFileSync(spec, JSON.stringify({ source: 'silent.mp4', outputPrefix: 'silent-edited', speed: 1.25 }));
  runScript('deliver-video.mjs', spec);
  assert.ok(Math.abs(duration(path.join(root, 'silent-edited.mp4')) - 6.4) < 0.15);

  const captions = path.join(root, 'captions.srt');
  runScript('compact-silence.mjs', source, captions, path.join(root, 'compact.mp4'), path.join(root, 'compact.srt'),
    '--silence-speed', '3', '--minimum-gap-ms', '500', '--encoder', 'libx264');
  assert.ok(Math.abs(duration(path.join(root, 'compact.mp4')) - 4.8) < 0.15);
  assert.equal(parseSrt(fs.readFileSync(path.join(root, 'compact.srt'), 'utf8'))[1].start, 2.4);
  assert.throws(() => runScript('compact-silence.mjs', source, captions, path.join(root, 'fractional.mp4'),
    path.join(root, 'fractional.srt'), '--silence-speed', '2.5'), /whole number/);

  // Word timings travel beside the captions through compaction and into creator delivery.
  const timedWords = [['Open', 0.4, 0.7], ['the', 0.75, 0.9], ['workspace.', 0.95, 1.6], ['Choose', 4, 4.3], ['a', 4.35, 4.4],
    ['contact.', 4.45, 4.9], ['Review', 5, 5.2], ['the', 5.22, 5.3], ['result.', 5.32, 5.6]]
    .map(([text, start, end]) => ({ text, start, end }));
  writeWords(captions, timedWords);
  writeChapters(captions, [{ start: 0.4, title: 'Open' }, { start: 4, title: 'Choose' }]);
  runScript('compact-silence.mjs', source, captions, path.join(root, 'compact-words.mp4'), path.join(root, 'compact-words.srt'),
    '--silence-speed', '3', '--minimum-gap-ms', '500', '--encoder', 'libx264');
  const compactWords = readWords(path.join(root, 'compact-words.srt'));
  assert.deepEqual(readChapters(path.join(root, 'compact-words.srt')).map((chapter) => chapter.start), [0.4, 2.4],
    'chapters follow silence compaction');
  assert.equal(compactWords.length, timedWords.length);
  assert.equal(compactWords[3].start, 2.4);
  assert.deepEqual(alignWords('Visit google.com today.', [{ text: 'Visit', start: 0, end: 0.3 }, { text: 'google', start: 0.4, end: 0.7 },
    { text: 'dot', start: 0.75, end: 0.9 }, { text: 'com', start: 0.95, end: 1.2 }, { text: 'today.', start: 1.3, end: 1.7 }])
    .map((word) => [word.text, word.start, word.end]), [['Visit', 0, 0.3], ['google.com', 0.4, 1.2], ['today.', 1.3, 1.7]]);
  const grouped = groupCaptions(timedWords, { maxWords: 4, maxLineChars: 20 });
  assert.ok(grouped.every((cue, index) => !index || cue.start >= grouped[index - 1].end));
  assert.equal(grouped.map((cue) => cue.words.length).reduce((sum, count) => sum + count, 0), timedWords.length);

  const music = path.join(root, 'music.wav');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000', '-t', '30', music]);
  fs.writeFileSync(spec, JSON.stringify({ preset: 'square-social', source: 'source.mp4', captions: 'captions.srt',
    outputPrefix: 'creator', format: '1:1', music: { file: 'music.wav', license: 'test tone' },
    intro: { title: 'Intro card', seconds: 1 }, outro: { title: 'Thanks', seconds: 1 },
    chapters: [{ start: 0, title: 'Start' }, { start: 3, title: 'Middle' }, { start: 6, title: 'End' }],
    thumbnail: { title: 'Release test' } }));
  runScript('deliver-video.mjs', spec);
  const creator = path.join(root, 'creator_subtitled.mp4');
  const probe = JSON.parse(execFileSync(ffprobe.path, ['-v', 'error', '-show_streams', '-show_chapters', '-of', 'json', creator],
    { encoding: 'utf8' }));
  const creatorVideo = probe.streams.find((stream) => stream.codec_type === 'video');
  const creatorAudio = probe.streams.find((stream) => stream.codec_type === 'audio');
  assert.deepEqual([creatorVideo.width, creatorVideo.height, creatorAudio.channels, creatorAudio.sample_rate], [1080, 1080, 2, '48000']);
  assert.ok(Math.abs(duration(creator) - 10) < 0.2, 'cards add their seconds');
  assert.deepEqual(probe.chapters.map((chapter) => chapter.tags.title), ['Start', 'Middle', 'End']);
  assert.match(fs.readFileSync(path.join(root, 'creator.ass'), 'utf8'), /\\c&H47E0FD&/);
  assert.equal(readWords(path.join(root, 'creator.srt'))[0].start, 1.4, 'word timings shift by the intro card');
  assert.equal(fs.readFileSync(path.join(root, 'creator.chapters.txt'), 'utf8').split('\n')[0], '00:00 Start', 'a first chapter inside the intro moves to 00:00');
  assert.ok(mp4Layout(creator).faststart);
  const meter = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-i', creator, '-af', 'ebur128', '-f', 'null', '-'], { encoding: 'utf8' });
  const integrated = Number(/I:\s+(-?[\d.]+) LUFS\s+Threshold/.exec(meter.stderr.slice(meter.stderr.lastIndexOf('Summary')))?.[1]);
  assert.ok(Math.abs(integrated + 14) <= 1.5, `creator delivery plays near -14 LUFS, measured ${integrated}`);
  assert.ok(fs.existsSync(path.join(root, 'creator.thumbnail.jpg')));

  // A silent soundtrack has no loudness to measure: delivery skips the target and reports it.
  const quiet = path.join(root, 'quiet.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i',
    'anullsrc=r=48000:cl=mono', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', quiet]);
  fs.writeFileSync(spec, JSON.stringify({ source: 'quiet.mp4', outputPrefix: 'quiet-out', loudness: 'youtube' }));
  runScript('deliver-video.mjs', spec);
  assert.match(fs.readFileSync(path.join(root, 'quiet-out.delivery.json'), 'utf8'), /soundtrack is silent/);

  // Merging parts keeps the first part's cloned-voice label, which delivery carries into every export.
  const labelled = path.join(root, 'labelled.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-i', source, '-c', 'copy', '-metadata', 'comment=Narration: synthetic voice test', labelled]);
  runScript('merge-videos.mjs', path.join(root, 'merged.mp4'), labelled, labelled);
  const mergedComment = JSON.parse(execFileSync(ffprobe.path, ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'json',
    path.join(root, 'merged.mp4')], { encoding: 'utf8' })).format.tags?.comment;
  assert.equal(mergedComment, 'Narration: synthetic voice test');

  const filled = applyRecordingPreset({ preset: 'short-vertical', viewport: { width: 1000, height: 900 } });
  assert.deepEqual([filled.viewport.width, filled.outputSize.height, filled.background.padding], [1000, 1920, 36]);
  assert.throws(() => applyRecordingPreset({ preset: 'unknown' }), /Unknown preset/);
  const vertical = stageLayout(applyRecordingPreset({ preset: 'short-vertical', stage: { headline: 'Title' } }));
  assert.ok(vertical.content.y > 1920 * 0.17 && vertical.content.y + vertical.content.height < 1920 * 0.74,
    'the window stays between the headline band and the caption band');

  const flashed = path.join(root, 'flashed.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0xE8E8F0:s=320x180:r=30:d=4', '-f', 'lavfi',
    '-i', 'sine=frequency=300:sample_rate=48000:d=4', '-vf', "drawbox=w=iw:h=ih:c=black:t=fill:enable='eq(n,45)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', flashed]);
  assert.throws(() => runScript('verify-video.mjs', flashed), /single-frame flashes: 00:01.50/);
  assert.match(runScript('verify-video.mjs', source), /flash QA passed/);

  const runner = path.join(scripts, 'desktop-runner.py');
  execFileSync(systemPython('the desktop path check'), ['-I', '-c', [
    'import importlib.util, random, sys',
    `spec = importlib.util.spec_from_file_location("runner", ${JSON.stringify(runner)})`,
    'runner = importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)',
    'total, points = runner.human_path((100, 100), (1000, 600), random.Random(7))',
    'again = runner.human_path((100, 100), (1000, 600), random.Random(7))',
    'off = max(abs((x - 100) * 500 - (y - 100) * 900) for x, y in points) / (900 ** 2 + 500 ** 2) ** 0.5',
    'ok = (total, points) == again and points[-1] == (1000, 600) and 0.26 <= total <= 1.1 and off > 1',
    'sys.exit(0 if ok and runner.move_duration(60) < total else 1)',
  ].join('\n')], { stdio: 'inherit' });

  await testSignedUpdates(root);

  const engine = ['kokoro', 'piper'].find((name) => process.argv.includes(`--with-${name}`)) ?? 'tiny-tts';
  const config = { engine, speed: 1 };
  const clip = path.join(root, 'speech.wav');
  const text = 'Open the workspace and choose a contact to review the result.';
  const cache = path.join(root, 'clips');
  const first = await cachedNarration(text, clip, config, cache);
  assert.equal(first.cached, false);
  const second = await cachedNarration(text, clip, config, cache);
  assert.equal(second.cached, true);
  assert.equal(first.durationMs, second.durationMs);
  const faster = await cachedNarration(text, clip, { ...config, speed: 1.4 }, cache);
  assert.equal(faster.cached, false);
  assert.ok(faster.durationMs < first.durationMs * 0.9);
  await assert.rejects(synthesize('Invalid speed', clip, { speed: 0 }));
  await assert.rejects(synthesize('Invalid engine', clip, { engine: 'unsupported' }));
  await assert.rejects(synthesize('Same fallback', clip, { engine: 'piper', fallbackEngine: 'piper' }), /fallbackEngine/);
  await assert.rejects(synthesize('Unknown fallback', clip, { fallbackEngine: 'espeak' }), /fallbackEngine/);
  if (engine === 'piper') {
    await assert.rejects(synthesize('Unavailable model', clip, { engine, piperModel: path.join(root, 'missing.onnx') }),
      /piper narration failed/);
  }
  if (engine === 'kokoro') {
    await assert.rejects(synthesize('Unknown voice', clip, { engine, kokoroVoice: 'zz_nobody' }), /kokoro narration failed/);
  }
  await disposeSynthesizer();

  const definition = path.join(root, 'offline.recording.json');
  const settings = { url: 'http://127.0.0.1:1', authRefresh: { url: 'http://127.0.0.1:1' },
    narrationConfig: config, quality: { encoder: 'libx264', trimLeadingLoading: false },
    steps: [{ action: 'wait', ms: 8000, narration: 'Open google dot com. API stands for application programming interface.' }] };
  fs.writeFileSync(definition, JSON.stringify(settings));
  const [review] = JSON.parse(runScript('generate-narration.mjs', definition, '--review'));
  assert.equal(review.displayText, 'Open google.com. API stands for application programming interface.');
  assert.equal(review.spokenText, 'Open google dot com. API stands for application programming interface.');
  const offlineCaptions = path.join(root, 'offline.srt');
  runScript('generate-narration.mjs', definition);
  assert.throws(() => runScript('generate-subtitles.mjs', offlineCaptions, definition), /Compile/);
  runScript('compile-video.mjs', definition, '--reuse-video', silent);
  assert.ok(fs.existsSync(path.join(root, 'demo', 'output', 'offline.mp4')));
  runScript('generate-subtitles.mjs', offlineCaptions, definition);
  assert.match(fs.readFileSync(offlineCaptions, 'utf8'), /Open google\.com\. API stands for\s+application programming interface\./);
  const offlineWords = path.join(root, 'offline.words.json');
  if (engine === 'kokoro') {
    // Kokoro times every word, so captions come from those timings and the written domain is one timed word.
    const { words } = JSON.parse(fs.readFileSync(offlineWords, 'utf8'));
    assert.deepEqual(words.map((word) => word.text).slice(0, 3), ['Open', 'google.com.', 'API']);
    assert.ok(words.every((word, index) => word.end >= word.start && (!index || word.start >= words[index - 1].start)));
  } else {
    assert.ok(!fs.existsSync(offlineWords), 'Engines without word timings leave alignment to align-subtitles.mjs.');
  }
  settings.steps[0].narration = 'Choose a contact.';
  fs.writeFileSync(definition, JSON.stringify(settings));
  assert.throws(() => runScript('compile-video.mjs', definition, '--reuse-video', silent), /stale/);
  assert.throws(() => runScript('generate-subtitles.mjs', offlineCaptions, definition), /stale/);
  settings.steps = [{ action: 'if', then: [{ action: 'wait', narration: 'A hidden branch.' }] }];
  fs.writeFileSync(definition, JSON.stringify(settings));
  assert.throws(() => runScript('generate-narration.mjs', definition), /branch narration/);
  settings.steps = [{ action: 'wait', ms: 500, spokenNarration: 'Speech without a caption.' }];
  fs.writeFileSync(definition, JSON.stringify(settings));
  assert.throws(() => runScript('generate-narration.mjs', definition), /spokenNarration needs/);
  console.log(`[release-test] passed with ${engine}: paired delivery, ASS, cuts, speed, stream copy, audio replacement, `
    + 'whole-number silence compaction, word timings, creator delivery (presets, caption styles, cards, music, chapters, '
    + 'loudness, reframing, thumbnails), stage layout, flash detection, desktop paths, signed update checks, skill updates, '
    + 'narration cache, engine fallback rules, offline reuse, spoken narration rules, and stale audio rejection.');
} finally {
  await disposeSynthesizer();
  if (process.argv.includes('--keep-artifacts')) console.log(`[release-test] artifacts: ${root}`);
  else fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
