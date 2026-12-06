/** Parse ordered SRT cues with strict timestamps and non-overlapping intervals. */
export function parseSrt(contents) {
  const source = contents.replace(/^\uFEFF/, '').trim();
  if (!source) return [];
  let previous = 0;
  return source.split(/\r?\n\s*\r?\n/).map((block, index) => {
    const lines = block.split(/\r?\n/);
    const timing = lines.findIndex((line) => line.includes('-->'));
    const match = timing < 0 ? null : lines[timing].match(
      /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})\s+-->\s+(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/);
    if (!match) throw new Error(`Invalid SRT timing in cue ${index + 1}.`);
    const seconds = (offset) => Number(match[offset]) * 3600 + Number(match[offset + 1]) * 60
      + Number(match[offset + 2]) + Number(match[offset + 3]) / 1000;
    const start = seconds(1);
    const end = seconds(5);
    const text = lines.slice(timing + 1).join('\n').trim();
    if (!text || end <= start || start < previous) throw new Error(`Invalid or overlapping SRT cue ${index + 1}.`);
    previous = end;
    return { start, end, text };
  });
}

/** Format timestamps in SRT milliseconds or ASS centiseconds. */
function timestamp(seconds, ass = false) {
  const units = ass ? 100 : 1000;
  const value = Math.max(0, Math.round(seconds * units));
  const hours = Math.floor(value / (3600 * units));
  const minutes = Math.floor(value / (60 * units)) % 60;
  const whole = Math.floor(value / units) % 60;
  return `${String(hours).padStart(ass ? 1 : 2, '0')}:${String(minutes).padStart(2, '0')}:`
    + `${String(whole).padStart(2, '0')}${ass ? '.' : ','}${String(value % units).padStart(ass ? 2 : 3, '0')}`;
}

/** Serialize captions without changing their wording or cue boundaries. */
export function formatSrt(cues) {
  return cues.map((cue, index) => `${index + 1}\n${timestamp(cue.start)} --> ${timestamp(cue.end)}\n${cue.text}`)
    .join('\n\n') + '\n';
}

const STYLE_FORMAT = 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, '
  + 'Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding';
export const CAPTION_PRESETS = ['clean', 'creator', 'minimal'];
const POSITIONS = { bottom: 2, middle: 5, top: 8 };

/** Convert #RRGGBB to the BBGGRR order of an ASS override colour tag. */
function assColour(hex) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(hex));
  if (!match) throw new Error(`Caption colours use #RRGGBB, not ${hex}.`);
  const [r, g, b] = [0, 2, 4].map((offset) => match[1].slice(offset, offset + 2).toUpperCase());
  return `${b}${g}${r}`;
}

/** Strip markup and escape the characters libass would read as override tags. */
function escapeText(text) {
  return text.replace(/<[^>]+>/g, '').replaceAll('\\', '＼').replaceAll('{', '｛').replaceAll('}', '｝').replace(/\r?\n/g, '\\N');
}

/** The style each preset starts from; explicit options override it. Sizes scale with the frame. */
function presetStyle(preset, width, height) {
  const portrait = height > width;
  if (preset === 'creator') {
    const size = Math.round(portrait ? width * 0.07 : height * 0.055);
    return { font: 'Arial', size, bold: true, uppercase: true, borderStyle: 1, outline: Math.max(2, Math.round(size * 0.09)),
      shadow: Math.max(1, Math.round(size * 0.04)), position: 'bottom',
      margin: Math.round(portrait ? height * 0.21 : height * 0.08), sideMargin: Math.round(width * 0.08),
      highlight: '#FDE047', wordsPerLine: portrait ? 3 : 4, back: '&H80000000' };
  }
  if (preset === 'minimal') {
    const size = Math.round(portrait ? width * 0.045 : height * 0.032);
    return { font: 'Arial', size, bold: false, uppercase: false, borderStyle: 1, outline: Math.max(1, Math.round(size / 24)),
      shadow: Math.max(1, Math.round(size / 18)), position: 'bottom', margin: Math.round(height * 0.05),
      sideMargin: Math.round(width * 0.06), back: '&H96000000' };
  }
  return { font: 'Arial', size: Math.round(height * 0.035), bold: true, uppercase: false, borderStyle: 3,
    outline: Math.max(2, Math.round(height / 360)), shadow: 0, position: 'bottom', margin: Math.round(height * 0.06),
    sideMargin: Math.round(width * 0.06), back: '&H00000000' };
}

/** Words of one cue with times: its timed words when they match the cue text, else spread by word length. */
function cueWords(cue, words) {
  const texts = cue.text.split(/\s+/).filter(Boolean);
  const inside = (words ?? []).filter((word) => {
    const middle = (word.start + word.end) / 2;
    return middle >= cue.start - 0.05 && middle <= cue.end + 0.05;
  });
  if (inside.length === texts.length) return inside.map((word, index) => ({ ...word, text: texts[index] }));
  const total = texts.reduce((sum, text) => sum + text.length, 0);
  let cursor = cue.start;
  return texts.map((text) => {
    const end = cursor + (cue.end - cue.start) * (text.length / total);
    const word = { text, start: cursor, end };
    cursor = end;
    return word;
  });
}

/** One event per spoken word: the line of up to wordsPerLine words, the spoken word coloured and briefly enlarged. */
function highlightEvents(cues, words, style) {
  const events = [];
  const highlight = assColour(style.highlight);
  for (const cue of cues) {
    const timed = cueWords(cue, words);
    for (let first = 0; first < timed.length; first += style.wordsPerLine) {
      const line = timed.slice(first, first + style.wordsPerLine);
      const lineEnd = timed[first + style.wordsPerLine]?.start ?? cue.end;
      line.forEach((word, index) => {
        const end = index + 1 < line.length ? line[index + 1].start : lineEnd;
        if (end - word.start < 0.01) return;
        const text = line.map((item, itemIndex) => {
          const shown = escapeText(style.uppercase ? item.text.toUpperCase() : item.text);
          return itemIndex === index
            ? `{\\c&H${highlight}&\\fscx112\\fscy112\\t(0,90,\\fscx100\\fscy100)}${shown}{\\r}`
            : shown;
        }).join(' ');
        events.push({ start: word.start, end, text });
      });
    }
  }
  return events;
}

/**
 * Write captions as ASS. Presets: "clean" (white bold text on opaque black boxes, the default), "creator" (bold
 * outlined words a few at a time, the spoken word highlighted, from `words` timings when supplied), and "minimal"
 * (small shadowed text). Options override the preset: font, fontSize, margin, position (top, middle, bottom),
 * highlightColor, wordsPerLine, and uppercase.
 */
export function formatAss(cues, width, height, options = {}, words = null) {
  const preset = options.preset ?? 'clean';
  if (!CAPTION_PRESETS.includes(preset)) throw new Error(`Caption preset must be one of ${CAPTION_PRESETS.join(', ')}.`);
  const base = presetStyle(preset, width, height);
  const style = {
    ...base,
    font: options.font ?? base.font,
    size: options.fontSize ?? base.size,
    margin: options.margin ?? base.margin,
    position: options.position ?? base.position,
    highlight: options.highlightColor ?? base.highlight,
    wordsPerLine: options.wordsPerLine ?? base.wordsPerLine,
    uppercase: options.uppercase ?? base.uppercase,
  };
  if (/[\r\n,]/.test(style.font) || !Number.isFinite(style.size) || style.size <= 0
    || !Number.isFinite(style.margin) || style.margin < 0) throw new Error('Invalid caption font, size, or margin.');
  if (!(style.position in POSITIONS)) throw new Error('Caption position must be top, middle, or bottom.');
  if (preset === 'creator' && !(Number.isInteger(style.wordsPerLine) && style.wordsPerLine > 0)) {
    throw new Error('wordsPerLine must be a positive whole number.');
  }
  const events = preset === 'creator'
    ? highlightEvents(cues, words, style)
    : cues.map((cue) => ({ start: cue.start, end: cue.end,
      text: escapeText(style.uppercase ? cue.text.toUpperCase() : cue.text) }));
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n`
    + `[V4+ Styles]\n${STYLE_FORMAT}\n`
    + `Style: Default,${style.font},${style.size},&H00FFFFFF,&H00FFFFFF,&H00000000,${style.back},${style.bold ? -1 : 0},0,0,0,100,100,0,0,`
    + `${style.borderStyle},${style.outline},${style.shadow},${POSITIONS[style.position]},${style.sideMargin},${style.sideMargin},${style.margin},1\n\n`
    + '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    + events.map((event) => `Dialogue: 0,${timestamp(event.start, true)},${timestamp(event.end, true)},Default,,0,0,0,,${event.text}`)
      .join('\n') + '\n';
}
