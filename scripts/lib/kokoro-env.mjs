// Kokoro v1.0 runtime: an isolated venv with kokoro-onnx, plus model files
// downloaded once from the kokoro-onnx model-files-v1.1 release. That release
// exports the same v1.0 English model with a duration output, so every clip
// reports when each word is spoken. Each download is checked
// against a pinned SHA-256 digest before it takes its final name; a file
// already in place with the expected size is used as is (placed by an earlier
// verified download, or by hand on an offline host).
//
// Files live in ~/.demo_video/.demovideo_voices/kokoro, shared by every
// project. The full-precision model is the default because it gives the
// cleanest voice; fp16 and int8 trade a little quality for size and speed.

import fs from 'node:fs';
import path from 'node:path';
import { downloadVerified } from './download.mjs';
import { demoVideoHome } from './npm-env.mjs';
import { ensureVenv } from './python-venv.mjs';

const RELEASE = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1';
export const KOKORO_MODELS = {
  fp32: { file: 'kokoro-v1.0.onnx', bytes: 325505369,
    sha256: 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a' },
  fp16: { file: 'kokoro-v1.0.fp16.onnx', bytes: 163527961,
    sha256: 'f3a290d384fbb27966d462905c71a46cef9e5fd00516b40df32a0b4afe77ac96' },
  int8: { file: 'kokoro-v1.0.int8.onnx', bytes: 114119327,
    sha256: 'ae315a79b623f244700e4afb9246c46a26066782e049ba174bf3ba433970ee9c' },
};
const VOICES = { file: 'voices-v1.0.bin', bytes: 28214398,
  sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d' };
const LANGUAGES = { a: 'en-us', b: 'en-gb', e: 'es', f: 'fr-fr', h: 'hi', i: 'it', p: 'pt-br', j: 'ja', z: 'cmn' };
export const KOKORO_SPEC = {
  imports: ['kokoro_onnx', 'soundfile'],
  packages: ['kokoro-onnx>=0.6.1,<1', 'soundfile>=0.12,<1'],
  // Word timings need create_timed, added in kokoro-onnx 0.6.0; an older install is upgraded in place.
  check: "assert hasattr(kokoro_onnx.Kokoro, 'create_timed')",
  purpose: 'Kokoro narration',
};

const DOWNLOAD_IDLE_MS = 60_000;

export const DEFAULT_KOKORO_VOICE = 'am_michael';
export const DEFAULT_KOKORO_PRECISION = 'fp32';
const prepared = new Map();

/** Folder holding the Kokoro model and voice files. */
export function kokoroModelDir() {
  return path.join(demoVideoHome(), '.demovideo_voices', 'kokoro');
}

/** Folder of the isolated Kokoro Python environment. */
export function kokoroVenvDir() {
  return path.join(demoVideoHome(), '.demovideo_kokoro_venv');
}

/** Language for a voice: an explicit setting, else the voice's prefix (am_ is US English, bm_ British English). */
export function kokoroLanguage(cfg = {}) {
  return cfg.kokoroLang ?? LANGUAGES[(cfg.kokoroVoice ?? DEFAULT_KOKORO_VOICE)[0]] ?? 'en-us';
}

/** The pinned model release entry for the configured precision. */
export function kokoroModelAsset(cfg = {}) {
  const precision = cfg.kokoroPrecision ?? DEFAULT_KOKORO_PRECISION;
  const asset = KOKORO_MODELS[precision];
  if (!asset) throw new Error(`kokoroPrecision must be one of ${Object.keys(KOKORO_MODELS).join(', ')}.`);
  return asset;
}

/** Report whether the pinned model and voice files are present, without downloading them. */
export function kokoroModelsPresent(cfg = {}) {
  return [kokoroModelAsset(cfg), VOICES].every((asset) => {
    const file = path.join(kokoroModelDir(), asset.file);
    return fs.existsSync(file) && fs.statSync(file).size === asset.bytes;
  });
}

async function download(asset, directory) {
  const target = path.join(directory, asset.file);
  if (fs.existsSync(target) && fs.statSync(target).size === asset.bytes) return target;
  console.log(`[kokoro] downloading ${asset.file} (${Math.round(asset.bytes / 1e6)} MB, one time) ...`);
  return downloadVerified(`${RELEASE}/${asset.file}`, target,
    { sha256: asset.sha256, idleMs: DOWNLOAD_IDLE_MS, label: `Kokoro download of ${asset.file}` });
}

function explicitIdentity(file) {
  const stat = fs.statSync(file);
  return `${path.resolve(file)}:${stat.size}:${stat.mtimeMs}`;
}

/**
 * Prepare the venv and model files; returns the interpreter and the model and voices paths.
 * `kokoroModel` and `kokoroVoices` select local files instead of the pinned downloads.
 */
export async function ensureKokoroEnv(cfg = {}) {
  const python = ensureVenv(kokoroVenvDir(), KOKORO_SPEC);
  const asset = kokoroModelAsset(cfg);
  const key = JSON.stringify([cfg.kokoroModel, cfg.kokoroVoices, asset.file]);
  if (prepared.has(key)) return prepared.get(key);
  for (const file of [cfg.kokoroModel, cfg.kokoroVoices].filter(Boolean)) {
    if (!fs.existsSync(file)) throw new Error(`Kokoro file not found: ${file}`);
  }
  const model = cfg.kokoroModel ? path.resolve(cfg.kokoroModel) : await download(asset, kokoroModelDir());
  const voices = cfg.kokoroVoices ? path.resolve(cfg.kokoroVoices) : await download(VOICES, kokoroModelDir());
  const result = { python, model, voices };
  prepared.set(key, result);
  return result;
}

/** Cache identity for a configuration without starting Python or downloading anything. */
export function kokoroIdentity(cfg = {}) {
  const local = (file, pinned) => (!file ? pinned : fs.existsSync(file) ? explicitIdentity(file) : path.resolve(file));
  return `${local(cfg.kokoroModel, kokoroModelAsset(cfg).sha256)}|${local(cfg.kokoroVoices, VOICES.sha256)}`;
}
