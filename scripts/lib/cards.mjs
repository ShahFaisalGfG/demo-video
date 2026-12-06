// Title cards and thumbnails rendered as HTML in the isolated Chromium, so text is crisp at any output size.

import fs from 'node:fs';
import path from 'node:path';
import { browsersDir, demoVideoHome } from './npm-env.mjs';

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const FONT = "system-ui,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";

function dataUrl(file) {
  const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp' }
    [path.extname(file).toLowerCase()];
  if (!type) throw new Error(`Card images must be PNG, JPEG, SVG, or WebP: ${file}`);
  return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
}

/** Launch the isolated Chromium once for a batch of renders. */
export async function openRenderer() {
  process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH ?? browsersDir(demoVideoHome());
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const render = async (html, width, height, output, type = 'png') => {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      await page.screenshot({ path: output, type, ...(type === 'jpeg' ? { quality: 90 } : {}) });
    } finally {
      await page.close();
    }
    return output;
  };
  return { render, close: () => browser.close() };
}

/**
 * Render an intro or outro card: an optional logo, a title, and a subtitle on the stage background.
 * `card` accepts title, subtitle, background (CSS), color, accent, and logo (image path, resolved by the caller).
 */
export function cardHtml(card, width, height) {
  const unit = Math.min(width, height);
  const background = card.background ?? 'linear-gradient(135deg, #0b1020, #1e293b)';
  return `<!doctype html><html><body style="margin:0;width:${width}px;height:${height}px;background:${escapeHtml(background)};
    display:flex;flex-direction:column;align-items:center;justify-content:center;gap:${Math.round(unit * 0.03)}px;
    color:${escapeHtml(card.color ?? '#ffffff')};font-family:${FONT};text-align:center;overflow:hidden">
    ${card.logo ? `<img src="${dataUrl(card.logo)}" style="max-width:${Math.round(width * 0.3)}px;max-height:${Math.round(unit * 0.18)}px">` : ''}
    ${card.title ? `<div style="font-weight:800;font-size:${Math.round(unit * 0.075)}px;line-height:1.1;max-width:84%">${escapeHtml(card.title)}</div>` : ''}
    <div style="width:${Math.round(unit * 0.08)}px;height:${Math.max(3, Math.round(unit * 0.006))}px;border-radius:9px;
      background:${escapeHtml(card.accent ?? '#38bdf8')}"></div>
    ${card.subtitle ? `<div style="font-weight:500;font-size:${Math.round(unit * 0.036)}px;opacity:.82;max-width:80%">${escapeHtml(card.subtitle)}</div>` : ''}
    </body></html>`;
}

/** Thumbnail size for a video: YouTube's 1280x720 for landscape, the video's own shape for vertical and square posts. */
export function thumbnailSize(width, height) {
  if (height > width * 1.3) return { width: 1080, height: 1920 };
  if (height > width * 0.85) return { width: 1080, height: 1080 };
  return { width: 1280, height: 720 };
}

/**
 * Render a thumbnail: a video frame behind a darkening gradient and a large outlined title, with an optional
 * highlighted subtitle. Landscape puts the text on the left; vertical and square put it in the upper part.
 */
export function thumbnailHtml(framePath, thumbnail, width, height) {
  const landscape = width > height;
  const unit = Math.min(width, height);
  const titleSize = Math.round(unit * (thumbnail.title?.length > 32 ? 0.1 : 0.128));
  const shade = landscape
    ? 'linear-gradient(90deg,rgba(0,0,0,.78) 0%,rgba(0,0,0,.45) 55%,rgba(0,0,0,0) 100%)'
    : 'linear-gradient(180deg,rgba(0,0,0,.8) 0%,rgba(0,0,0,.5) 45%,rgba(0,0,0,0) 75%)';
  const box = landscape
    ? `left:${Math.round(width * 0.05)}px;top:0;bottom:0;width:62%;justify-content:center`
    : `left:7%;right:7%;top:${Math.round(height * 0.08)}px;height:${Math.round(height * 0.38)}px;justify-content:center;align-items:center;text-align:center`;
  return `<!doctype html><html><body style="margin:0;width:${width}px;height:${height}px;overflow:hidden;font-family:${FONT};
    background:#000 url('${dataUrl(framePath)}') center/cover no-repeat">
    <div style="position:absolute;inset:0;background:${shade}"></div>
    <div style="position:absolute;${box};display:flex;flex-direction:column;gap:${Math.round(unit * 0.025)}px">
      <div style="color:#fff;font-weight:900;font-size:${titleSize}px;line-height:1.02;text-transform:uppercase;
        -webkit-text-stroke:${Math.max(2, Math.round(unit / 360))}px #000;text-shadow:0 6px 24px rgba(0,0,0,.6)">${escapeHtml(thumbnail.title)}</div>
      ${thumbnail.subtitle ? `<div style="align-self:${landscape ? 'flex-start' : 'center'};background:${escapeHtml(thumbnail.accent ?? '#FDE047')};
        color:#111;font-weight:800;font-size:${Math.round(unit * 0.053)}px;padding:${Math.round(unit * 0.011)}px ${Math.round(unit * 0.025)}px;
        border-radius:10px">${escapeHtml(thumbnail.subtitle)}</div>` : ''}
    </div></body></html>`;
}
