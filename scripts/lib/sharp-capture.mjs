// Sharp browser capture: native-resolution frames, one near-lossless encode, and the stage drawn in that encode.
//
// Playwright's own recorder writes VP8 at a fixed 1 Mbps, and testreel then re-encodes it as realtime VP9 before
// the final H.264 pass, so small UI text loses detail twice and is then scaled up to the output size. Here the
// page renders at the device scale factor that fills the stage's content box (the CSS viewport and layout stay
// the same), Chromium's screencast delivers lossless PNG frames, and FFmpeg places them under the stage (the
// background, window bar, rounded corners, and optional headline, rendered once as a PNG with a transparent
// hole) and writes one x264 CRF 12 intermediate at the output size. The compiler's final encode is then the only
// other lossy step.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

export const CAPTURE_FPS = 30;
const INTERMEDIATE_ARGS = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const even = (value) => Math.max(2, 2 * Math.round(value / 2));

/** Whether a stage option is on: true, or an object whose `enabled` is not false. */
function enabled(option) {
  return option === true || (isObject(option) && option.enabled !== false);
}

/**
 * Lay out the stage for a definition: the output size, the scale that maps CSS pixels to output pixels, and the
 * content box the page fills. Padding, corner radius, and the window bar are CSS pixels, so they scale with the
 * page as testreel's frame does. Tall and square outputs keep a band clear at the top (for a headline and the
 * platform's own buttons) and at the bottom (for captions), following the short-form safe zones.
 */
export function stageLayout(definition) {
  const viewport = definition.viewport ?? { width: 1280, height: 720 };
  const output = definition.outputSize ?? viewport;
  const background = enabled(definition.background) ? (isObject(definition.background) ? definition.background : {}) : null;
  const chrome = enabled(definition.chrome) ? (isObject(definition.chrome) ? definition.chrome : {}) : null;
  const padding = background ? background.padding ?? 60 : 0;
  const radius = background ? background.borderRadius ?? 12 : 0;
  const titleBar = chrome ? chrome.titleBarHeight ?? 38 : 0;
  const portrait = output.height > output.width * 1.3;
  const squareish = !portrait && output.height > output.width * 0.85;
  const band = !background ? { top: 0, bottom: 0 }
    : portrait ? { top: 0.17, bottom: 0.26 } : squareish ? { top: 0.1, bottom: 0.16 } : { top: 0, bottom: 0 };
  const availableHeight = output.height * (1 - band.top - band.bottom);
  const scale = Math.min(output.width / (viewport.width + 2 * padding),
    availableHeight / (viewport.height + titleBar + 2 * padding));
  const content = { width: even(viewport.width * scale), height: even(viewport.height * scale) };
  const windowHeight = content.height + titleBar * scale;
  const windowTop = output.height * band.top + (availableHeight - windowHeight) / 2;
  content.x = Math.round((output.width - content.width) / 2);
  content.y = Math.round(windowTop + titleBar * scale);
  return { output: { width: even(output.width), height: even(output.height) }, viewport, scale, content,
    radius: radius * scale, titleBar: titleBar * scale, background, chrome, band,
    headline: definition.stage?.headline ? String(definition.stage.headline) : null };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** SVG path of the frame minus a rounded content box; corners under a window bar stay square. */
function holePath(layout) {
  const { output: { width: w, height: h }, content: c } = layout;
  // The hole is one pixel inside the content box so the page always covers its edges.
  const x = c.x + 1;
  const y = c.y + 1;
  const cw = c.width - 2;
  const ch = c.height - 2;
  const r = Math.min(layout.radius, cw / 2, ch / 2);
  const top = layout.titleBar ? 0 : r;
  return `M0 0H${w}V${h}H0Z`
    + `M${x + top} ${y}H${x + cw - top}${top ? `A${top} ${top} 0 0 1 ${x + cw} ${y + top}` : ''}`
    + `V${y + ch - r}${r ? `A${r} ${r} 0 0 1 ${x + cw - r} ${y + ch}` : ''}`
    + `H${x + r}${r ? `A${r} ${r} 0 0 1 ${x} ${y + ch - r}` : ''}`
    + `V${y + top}${top ? `A${top} ${top} 0 0 1 ${x + top} ${y}` : ''}Z`;
}

/** The stage page: background with a hole for the page, window shadow, window bar, and optional headline. */
function stageHtml(layout) {
  const { output, content, background, chrome, titleBar, radius, scale } = layout;
  const gradient = background?.gradient ?? (background && !background.color ? { from: '#6366f1', to: '#a855f7' } : null);
  const fill = gradient ? 'url(#fill)' : escapeHtml(background?.color ?? '#000000');
  const windowTop = content.y - titleBar;
  const hole = holePath(layout);
  // Inline SVG draws synchronously, so the screenshot never races an image load. The shadow is clipped to the area
  // outside the window, so the page shows through the hole untouched.
  const shadow = background ? `<g clip-path="url(#outside)"><rect x="${content.x}" y="${windowTop + 18 * scale}"
    width="${content.width}" height="${content.height + titleBar}" rx="${radius}" fill="rgba(0,0,0,.45)" filter="url(#blur)"/></g>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${output.width}" height="${output.height}"
    style="position:absolute;left:0;top:0"><defs>
    ${gradient ? `<linearGradient id="fill" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${escapeHtml(gradient.from)}"/>`
      + `<stop offset="1" stop-color="${escapeHtml(gradient.to)}"/></linearGradient>` : ''}
    <clipPath id="outside"><path clip-rule="evenodd" d="${hole}"/></clipPath>
    <filter id="blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${Math.round(25 * scale)}"/></filter>
    </defs><path fill-rule="evenodd" fill="${fill}" d="${hole}"/>${shadow}</svg>`;
  const bar = chrome ? `<div style="position:absolute;left:${content.x}px;top:${windowTop}px;width:${content.width}px;height:${titleBar}px;
    background:${escapeHtml(chrome.titleBarColor ?? '#e8e8e8')};border-radius:${radius}px ${radius}px 0 0;display:flex;align-items:center;
    font:${Math.round(13 * scale)}px system-ui,'Segoe UI',sans-serif;color:#4b5563">
    ${chrome.trafficLights === false ? '' : ['#ff5f57', '#febc2e', '#28c840'].map((color, index) =>
      `<span style="position:absolute;left:${Math.round((14 + index * 20) * scale)}px;width:${Math.round(12 * scale)}px;`
      + `height:${Math.round(12 * scale)}px;border-radius:50%;background:${color}"></span>`).join('')}
    <span style="margin:0 auto;max-width:60%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${escapeHtml(chrome.url ?? chrome.title ?? '')}</span>
  </div>` : '';
  const headline = layout.headline && layout.band.top > 0 ? `<div style="position:absolute;left:6%;right:6%;top:${Math.round(output.height * layout.band.top * 0.18)}px;
    height:${Math.round(output.height * layout.band.top * 0.72)}px;display:flex;align-items:center;justify-content:center;text-align:center;
    color:#fff;font:800 ${Math.round(Math.min(output.width, output.height) * 0.062)}px/1.12 system-ui,'Segoe UI',sans-serif;
    text-shadow:0 3px 14px rgba(0,0,0,.5)">${escapeHtml(layout.headline)}</div>` : '';
  return `<!doctype html><html><body style="margin:0;width:${output.width}px;height:${output.height}px;background:transparent;overflow:hidden">
    ${svg}${bar}${headline}</body></html>`;
}

/** Render the stage once as a PNG whose content box is transparent. */
export async function renderStage(browser, layout, outputPath) {
  const page = await browser.newPage({ viewport: { width: layout.output.width, height: layout.output.height } });
  try {
    await page.setContent(stageHtml(layout), { waitUntil: 'load' });
    await page.screenshot({ path: outputPath, omitBackground: true });
  } finally {
    await page.close();
  }
  return outputPath;
}

/**
 * Start capturing a page through Chromium's screencast into `outputPath` (Matroska, H.264). Frames arrive when the
 * page repaints; each is held until the next arrives, so the written video runs at a constant 30 fps on the
 * frames' own timestamps. Returns { stop } which flushes the last frame and waits for FFmpeg.
 */
export async function startCapture(context, page, layout, stagePng, outputPath) {
  const session = await context.newCDPSession(page);
  const { output, content } = layout;
  let encoder = null;
  let encoderDone = null;
  let encoderError = null;
  let firstTime = null;
  let written = 0;
  let current = null;
  let queue = Promise.resolve();

  const startEncoder = () => {
    const filter = `[0:v]scale=${content.width}:${content.height}:flags=lanczos,`
      + `pad=${output.width}:${output.height}:${content.x}:${content.y}:color=black[page];`
      + '[page][1:v]overlay=0:0:shortest=1:format=auto,format=yuv420p[v]';
    encoder = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'image2pipe', '-framerate', String(CAPTURE_FPS), '-c:v', 'png', '-i', '-',
      '-loop', '1', '-framerate', String(CAPTURE_FPS), '-i', stagePng,
      '-filter_complex', filter, '-map', '[v]', ...INTERMEDIATE_ARGS, '-r', String(CAPTURE_FPS), outputPath],
    { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    encoder.stderr.on('data', (chunk) => { stderr += chunk; });
    encoder.stdin.on('error', (error) => { encoderError ??= error; });
    encoderDone = new Promise((resolve) => encoder.once('close', (code) => {
      if (code !== 0) encoderError ??= new Error(`capture encoder exited with ${code}: ${stderr.trim().slice(-400)}`);
      resolve();
    }));
  };

  // A full pipe waits for 'drain', which never comes if FFmpeg has exited, so the encoder's exit also releases it.
  const write = (frame) => {
    if (encoderError || encoder.stdin.destroyed) return Promise.resolve();
    if (encoder.stdin.write(frame)) return Promise.resolve();
    return Promise.race([new Promise((resolve) => encoder.stdin.once('drain', resolve)), encoderDone]);
  };

  /** Hold the current frame for every slot up to `slot`, then make `frame` current. */
  const advance = async (slot, frame) => {
    while (written < slot && current) {
      await write(current);
      written += 1;
    }
    if (frame) current = frame;
  };

  session.on('Page.screencastFrame', (event) => {
    session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
    const time = event.metadata?.timestamp ?? Date.now() / 1000;
    const frame = Buffer.from(event.data, 'base64');
    if (firstTime === null) {
      firstTime = time;
      startEncoder();
    }
    const slot = Math.round((time - firstTime) * CAPTURE_FPS);
    queue = queue.then(() => advance(slot, frame));
  });
  await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });

  return {
    async stop() {
      const endTime = Date.now() / 1000;
      await session.send('Page.stopScreencast').catch(() => {});
      await queue;
      if (!encoder) throw new Error('The page sent no frames; nothing was captured.');
      await advance(Math.round((endTime - firstTime) * CAPTURE_FPS) + 1, null);
      encoder.stdin.end();
      await encoderDone;
      await session.detach().catch(() => {});
      if (encoderError) throw encoderError;
      if (!fs.existsSync(outputPath)) throw new Error(`Capture produced no video at ${outputPath}.`);
      return { video: outputPath, frames: written };
    },
  };
}

/** Why a definition cannot use sharp capture, or null when it can. */
export function sharpCaptureBlocker(definition, cursorMode) {
  if (definition.quality?.capture === 'standard') return 'quality.capture is "standard"';
  if (cursorMode.enabled && !cursorMode.human) return 'cursor.motion "linear" needs testreel\'s composited cursor';
  if ((definition.speed ?? 1) !== 1 || hasStepSpeed(definition.steps)) return 'recording speed changes use testreel\'s speed pass';
  if (definition.outputFormat === 'gif') return 'GIF output uses testreel\'s converter';
  return null;
}

function hasStepSpeed(steps = []) {
  return steps.some((step) => (step.speed !== undefined && step.speed !== 1) || hasStepSpeed(step.then) || hasStepSpeed(step.else));
}

/** Path of the capture intermediate for a definition name. */
export function capturePathFor(outputDir, name) {
  return path.join(outputDir, `${name}-capture.mkv`);
}
