import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { browsersDir, demoVideoHome } from './lib/npm-env.mjs';
import { selectEncoder } from './lib/encoder.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH ?? browsersDir(demoVideoHome());
const { recordDefinition } = await import('./lib/recorder-adapter.mjs');

const [definitionPath, outputDir = './demo/output'] = process.argv.slice(2);
if (!definitionPath) {
  console.error('Usage: node record-video.mjs <recording.json> [output-directory]');
  process.exit(1);
}

const result = await recordDefinition(path.resolve(definitionPath), { outputDir: path.resolve(outputDir) });
let video = result.video;
if (video.endsWith('.mkv')) {
  // A sharp capture is a near-lossless intermediate; the silent walkthrough is its one final encode.
  const definition = JSON.parse(fs.readFileSync(definitionPath, 'utf8'));
  const encoder = selectEncoder(definition.quality?.encoder ?? 'auto');
  const output = video.replace(/-capture\.mkv$/, '.mp4');
  execFileSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, ...encoder.args, '-pix_fmt', 'yuv420p',
    '-an', '-movflags', '+faststart', output], { stdio: 'inherit' });
  fs.rmSync(video, { force: true });
  video = output;
}
console.log(`[record-video] ${video}`);
