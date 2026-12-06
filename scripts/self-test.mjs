import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { browsersDir, demoVideoHome } from './lib/npm-env.mjs';
import { prepareNarration } from './lib/narration-text.mjs';
import { selectEncoder } from './lib/encoder.mjs';
import { masterAudio } from './lib/audio-mastering.mjs';
import { selectVoice } from './lib/voice-selection.mjs';
import { disposeSynthesizer } from './lib/synthesize.mjs';
import { HumanCursor, boxCenter, decodePng, humanPath, seededRandom } from './lib/human-cursor.mjs';
import { alignEnvReady, alignPython } from './lib/align-venv.mjs';
import { licenseWarning, resolveCloneModel, voiceProfileDir } from './lib/clone-env.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-video-self-test-'));
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir(demoVideoHome());
const pageHtml = '<label><input id="flag" type="checkbox">Enable</label>' +
  '<button id="go" onclick="fetch(\'/api\',{method:\'POST\'}).then(()=>' +
  'document.getElementById(\'status\').textContent=\'Done\')">Run</button><h1 id="status">Ready</h1>';
const framedHtml = '<button id="inner" style="cursor:pointer">Framed</button>';
const cursorHtml = `<body style="margin:0;background:#fff"><iframe id="frame" srcdoc='${framedHtml}'
  style="margin:120px 0 0 300px;width:240px;height:80px"></iframe></body>`;
const server = http.createServer((request, response) => {
  if (request.url === '/cursor' || request.url === '/other') {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(request.url === '/cursor' ? cursorHtml : '<body style="margin:0;background:#fff"><p>Other origin</p></body>');
    return;
  }
  if (request.url === '/v1/chat/completions' && request.method === 'POST') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content:
      '{"passed":true,"confidence":0.98,"observed":"Done is visible","reason":"The expected state is shown."}' } }] }));
    return;
  }
  if (request.url === '/api' && request.method === 'POST') {
    response.writeHead(202, { 'Content-Type': 'application/json' });
    response.end('{"accepted":true}');
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end(pageHtml);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const selfTestUrl = `http://127.0.0.1:${address.port}`;

function duration(file) {
  return Number(execFileSync(ffprobeStatic.path, ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim());
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Node child exited with code ${code}.`)));
  });
}

try {
  const definitionPath = path.join(root, 'self-test.recording.json');
  fs.writeFileSync(definitionPath, JSON.stringify({
    url: selfTestUrl,
    viewport: { width: 800, height: 500 },
    outputFormat: 'mp4',
    background: { color: '#0b1020', padding: 16 },
    steps: [
      { action: 'zoom', selector: '#flag', scale: 1.6, duration: 500 },
      { action: 'check', selector: '#flag' },
      { action: 'assert', selector: '#flag', kind: 'checked' },
      { action: 'zoom', scale: 1, duration: 500 },
      { action: 'if', condition: { selector: '#flag', state: 'checked' },
        then: [{ action: 'clickResponse', selector: '#go', urlPattern: '/api', method: 'POST', status: 202 }] },
      { action: 'assert', selector: '#status', kind: 'text', text: 'Done' },
    ],
  }, null, 2));
  const { recordDefinition } = await import('./lib/recorder-adapter.mjs');
  const recorded = await recordDefinition(definitionPath, { outputDir: path.join(root, 'recorded'), clean: true });
  if (!fs.existsSync(recorded.video) || duration(recorded.video) < 2) throw new Error('Owned adapter output is invalid.');
  const resultTime = Number((duration(recorded.video) - 0.6).toFixed(2));
  const corner = execFileSync(ffmpegStatic, ['-v', 'error', '-ss', '1', '-i', recorded.video, '-frames:v', '1',
    '-vf', 'crop=4:4:0:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  if (corner.length < 3 || Math.max(corner[0], corner[1], corner[2]) > 60) {
    throw new Error('The human cursor recording lost its post-processed background.');
  }
  const linearDefinition = { url: selfTestUrl, cursor: { motion: 'linear' },
    steps: Array.from({ length: 49 }, () => ({ action: 'hover', selector: '#go' })) };
  await recordDefinition(linearDefinition, { outputDir: path.join(root, 'linear') }).then(
    () => { throw new Error('Linear cursor motion accepted more moves than testreel can composite.'); },
    (error) => { if (!/at most 48/.test(error.message)) throw error; },
  );

  const { chromium } = await import('playwright');
  const cursorBrowser = await chromium.launch();
  try {
    const context = await cursorBrowser.newContext({ viewport: { width: 800, height: 500 } });
    await HumanCursor.install(context, { idleHide: false });
    const page = await context.newPage();
    const cursor = new HumanCursor(page, { width: 800, height: 500 }, 'self-test', { idleHide: false });
    await page.goto(`${selfTestUrl}/cursor`);
    const framed = page.frameLocator('#frame').locator('#inner');
    if (await framed.evaluate((element) => window.__demoVideoCursorStyle?.(element)) !== 'pointer') {
      throw new Error('Frames must report the cursor style of their own elements.');
    }
    await cursor.moveTo(framed);
    await cursor.zoom(await boxCenter(framed), 1.5, 400);
    const zoomedScale = cursor.scale;
    await cursor.zoom(null, 1, 400);
    if (Math.abs(zoomedScale - 1.5) > 0.02 || Math.abs(cursor.scale - 1) > 0.02) {
      throw new Error(`Pinch zoom must reach 1.5 and return to 1, saw ${zoomedScale} and ${cursor.scale}.`);
    }
    await page.goto(`http://localhost:${address.port}/other`);
    await page.waitForTimeout(400);
    const { x, y } = cursor.position;
    const shot = await page.screenshot({ clip: { x: x - 4, y: y - 4, width: 40, height: 40 } });
    const pixels = execFileSync(ffmpegStatic, ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
      { input: shot });
    if (!pixels.some((value) => value < 80)) throw new Error('The cursor must reappear after a cross-origin navigation.');
  } finally {
    await cursorBrowser.close();
  }
  const pointerImage = decodePng(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.resolve('testreel'))),
    'pointer.png')));
  if (pointerImage.width !== 100 || Buffer.from(pointerImage.data, 'base64').length !== 100 * 100 * 4) {
    throw new Error('Cursor images must decode to RGBA pixels.');
  }

  const path1 = humanPath({ x: 100, y: 100 }, { x: 1000, y: 600 }, seededRandom(7), 30);
  const path2 = humanPath({ x: 100, y: 100 }, { x: 1000, y: 600 }, seededRandom(7), 30);
  const last = path1.points.at(-1);
  const offLine = Math.max(...path1.points.map(({ x, y }) => Math.abs((x - 100) * 500 - (y - 100) * 900) / Math.hypot(900, 500)));
  if (JSON.stringify(path1) !== JSON.stringify(path2) || Math.hypot(last.x - 1000, last.y - 600) > 0.01
    || path1.durationMs < 260 || path1.durationMs > 1100 || offLine < 1) {
    throw new Error('Human cursor paths must be repeatable, curved, timed within human limits, and end on target.');
  }
  if (humanPath({ x: 0, y: 0 }, { x: 60, y: 0 }, seededRandom(1), 30).durationMs >= path1.durationMs) {
    throw new Error('Short reaches must take less time than long reaches.');
  }

  const prepared = prepareNarration('Export the IDs as CSV through the API on AWS.', {});
  if (!prepared.spokenText.includes('CSV') || !prepared.spokenText.includes('API')
    || !prepared.spokenText.includes('I-Dees') || !prepared.spokenText.includes('A-W-S')) {
    throw new Error(`Pronunciation dictionary was not applied: ${prepared.spokenText}`);
  }
  const overridden = prepareNarration('Nuvora read both copies.', { pronunciations: { Nuvora: 'New Vora' } }, root,
    'Nuvora red both copies.');
  if (overridden.displayText !== 'Nuvora read both copies.' || overridden.spokenText !== 'New Vora red both copies.') {
    throw new Error('Spoken narration must change the speech and keep the caption.');
  }
  if (!prepareNarration('Open the API.', { pronunciations: { API: 'A P I' } }).warnings.some((item) => /article/.test(item))) {
    throw new Error('Spaced letters starting with A must be reported.');
  }
  const domain = prepareNarration('Open mail.Nuvora.com and check gmail.readonly.', {
    pronunciations: { Nuvora: 'New Vora' },
  });
  if (domain.displayText !== 'Open mail.Nuvora.com and check gmail.readonly.'
    || domain.spokenText !== 'Open mail dot New Vora dot com and check gmail.readonly.') {
    throw new Error('Domains must use project pronunciations without changing captions or scope names.');
  }
  if (prepareNarration('Export the IDs.', { engine: 'clone' }).spokenText !== 'Export the IDs.'
    || prepareNarration('Export the IDs.').spokenText !== 'Export the I-Dees.') {
    throw new Error('Cloned voices read abbreviation plurals as written; espeak-based engines hear them spelled.');
  }
  if (resolveCloneModel({ cloneModel: 'xtts' }) !== 'xtts' || resolveCloneModel({ cloneDevice: 'cpu' }) !== 'neutts-air'
    || !/non-commercial/.test(licenseWarning('omnivoice')) || licenseWarning('qwen3-tts') !== null) {
    throw new Error('Cloning engines must resolve as configured and warn only for non-commercial weights.');
  }
  for (const name of ['../escape', 'a b', '']) {
    let refused = false;
    try {
      voiceProfileDir(name);
    } catch {
      refused = true;
    }
    if (!refused) throw new Error(`Voice profile name ${JSON.stringify(name)} must be refused.`);
  }
  const legacy = prepareNarration('Open Example dot co dot uk.');
  if (legacy.displayText !== 'Open example.co.uk.' || legacy.captionChanges.length !== 1) {
    throw new Error('A spoken address must be captioned as an address and reported.');
  }
  for (const prose of ['It began in the dot com boom.', 'Type a dot in the name.', 'Send it to us.']) {
    const kept = prepareNarration(prose);
    if (kept.displayText !== prose || kept.captionChanges.length) {
      throw new Error('Prose must keep its words in captions: ' + prose);
    }
  }
  if (alignEnvReady()) {
    execFileSync(alignPython(), ['-I', '-c', [
      'import importlib.util, sys',
      `spec = importlib.util.spec_from_file_location("verify", ${JSON.stringify(path.join(scriptsDir, 'verify-narration.py'))})`,
      'module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)',
      'spec = importlib.util.spec_from_file_location("align", ' + JSON.stringify(path.join(scriptsDir, 'align-subtitles.py')) + ')',
      'align = importlib.util.module_from_spec(spec); spec.loader.exec_module(align)',
      'detected = [{"word": word, "start": i * 0.2, "end": (i + 1) * 0.2} for i, word in enumerate(["Google", "dot", "com"])]',
      'matched = align.source_words([{"text": "google.com", "start": 0, "end": 1}], detected)',
      'assert matched == [{"word": "google.com", "start": 0, "end": detected[-1]["end"]}], matched',
      't = module.tokens',
      'ok = module.differences(t("Nuvora read both copies."), t("New Vora red both copies."), t("New Vora read both copies."), set())',
      'bad = module.differences(t("Open the API settings."), t("Open the ay pee eye settings."), t("Open the IPI settings."), set())',
      'sys.exit(0 if not ok and bad else 1)',
    ].join('\n')], { stdio: 'inherit' });
  }
  const encoder = selectEncoder('auto');
  const voiceMode = process.argv.includes('--with-asr') ? 'cached-asr' : 'fast';
  const voiceResult = await selectVoice({
    engine: 'tiny-tts',
    voiceCandidates: [
      { id: 'male', speaker: 'MALE' },
      { id: 'female', speaker: 'FEMALE' },
    ],
    voiceSelection: { mode: voiceMode, sampleWords: 12 },
  }, ['Import CSV and XML through the API.'], root, root);
  if (!voiceResult.report?.selected) throw new Error('Voice candidate selection failed.');
  if (process.argv.includes('--with-asr') && voiceResult.report.mode !== 'asr-and-acoustic') {
    throw new Error('ASR voice scoring was requested but not used.');
  }
  const cachedVoice = await selectVoice({
    engine: 'tiny-tts',
    voiceCandidates: [
      { id: 'male', speaker: 'MALE' },
      { id: 'female', speaker: 'FEMALE' },
    ],
    voiceSelection: { mode: voiceMode, sampleWords: 12 },
  }, ['Import CSV and XML through the API.'], root, root);
  if (!cachedVoice.report?.cached) throw new Error('Voice selection cache was not reused.');
  await disposeSynthesizer();
  const narrationTone = path.join(root, 'narration-tone.wav');
  const masteredTone = path.join(root, 'narration-mastered.wav');
  execFileSync(ffmpegStatic, ['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=22050',
    '-t', '2', '-c:a', 'pcm_s16le', '-y', narrationTone], { stdio: 'ignore' });
  masterAudio(narrationTone, masteredTone, 22050);
  if (!fs.existsSync(masteredTone) || duration(masteredTone) < 1.9) throw new Error('Audio mastering failed.');
  const source = path.join(root, 'source.mp4');
  execFileSync(ffmpegStatic, ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '8',
    '-c:v', 'libx264', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', source],
  { stdio: 'ignore' });
  const overlay = path.join(root, 'overlay.png');
  execFileSync(ffmpegStatic, ['-f', 'lavfi', '-i', 'color=c=red:size=180x100',
    '-frames:v', '1', '-update', '1', '-y', overlay], { stdio: 'ignore' });
  const patches = path.join(root, 'patches.json');
  fs.writeFileSync(patches, JSON.stringify([{ image: overlay, start: 3.2, end: 4.1, x: 25, y: 25 }]));
  const patched = path.join(root, 'patched.mp4');
  execFileSync(process.execPath, [path.join(scriptsDir, 'patch-video-gop.mjs'), source, patches, patched, 'libx264'],
    { stdio: 'inherit' });
  if (!fs.existsSync(patched) || Math.abs(duration(patched) - duration(source)) > 0.35) {
    throw new Error('GOP patch output is invalid.');
  }
  const pacingReport = path.join(root, 'pacing.json');
  execFileSync(process.execPath, [path.join(scriptsDir, 'analyze-pacing.mjs'), patched, '', pacingReport],
    { stdio: 'inherit' });
  const pacing = JSON.parse(fs.readFileSync(pacingReport, 'utf8'));
  if (!Number.isFinite(pacing.score) || pacing.sampledFrames < 2) throw new Error('Pacing analysis failed.');
  const semanticChecks = path.join(root, 'semantic.json');
  fs.writeFileSync(semanticChecks, JSON.stringify({
    baseUrl: `${selfTestUrl}/v1`,
    model: 'mock-vlm',
    checks: [{ name: 'completed', timestamp: resultTime, claim: 'The completed state is visible.' }],
  }));
  const semanticReport = path.join(root, 'semantic-report.json');
  await runNode([path.join(scriptsDir, 'verify-semantic-evidence.mjs'), recorded.video,
    semanticChecks, semanticReport]);
  if (!JSON.parse(fs.readFileSync(semanticReport, 'utf8')).passed) throw new Error('Semantic evidence failed.');

  if (process.argv.includes('--with-ocr')) {
    const checks = path.join(root, 'visual.json');
    fs.writeFileSync(checks, JSON.stringify([{ name: 'completed', timestamp: resultTime, expectedText: ['Done'] }]));
    execFileSync(process.execPath, [path.join(scriptsDir, 'verify-visual-evidence.mjs'), recorded.video,
      checks, path.join(root, 'visual-report.json')], { stdio: 'inherit' });
  }
  console.log(`[self-test] passed on ${process.platform}; encoder probe selected ${encoder.name}.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`[self-test] temporary cleanup deferred: ${error.message}`);
  }
}
