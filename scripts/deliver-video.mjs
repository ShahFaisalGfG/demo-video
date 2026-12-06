import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import ffprobe from 'ffprobe-static';
import { parseSrt, formatSrt, formatAss } from './lib/captions.mjs';
import { editTimeline, mapTime, retimeCues } from './lib/edit-timeline.mjs';
import { applyDeliveryPreset } from './lib/presets.mjs';
import { readChapters, readWords, readWordsFile, retimeWords } from './lib/word-timings.mjs';

// Integrated loudness and true-peak targets. YouTube and most social platforms play back near -14 LUFS;
// podcasts and course platforms sit near -16; broadcast uses -23.
const LOUDNESS = { youtube: { I: -14, TP: -1 }, podcast: { I: -16, TP: -1 }, broadcast: { I: -23, TP: -2 } };
// Narration is mastered near -18 LUFS before delivery; music sits this far under it before ducking.
const NARRATION_LUFS = -18;
const FORMATS = { '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350], '16:9': [1920, 1080] };

/** Read the source streams without relying on a filename extension. */
function probeMedia(file) {
  return JSON.parse(execFileSync(ffprobe.path, ['-v', 'error', '-show_streams', '-show_format',
    '-of', 'json', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

function clock(seconds) {
  // Description timestamps round down, so a chapter link never jumps past its start.
  const whole = Math.max(0, Math.floor(seconds + 0.001));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${String(minutes).padStart(2, '0')}:${rest}`;
}

/** The loudness target for a spec value: a platform name, a number of LUFS, or null to keep the narration level. */
function loudnessTarget(value) {
  if (value === undefined || value === null || value === false) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value < 0) return { I: value, TP: -1 };
  if (LOUDNESS[value]) return LOUDNESS[value];
  throw new Error(`loudness must be one of ${Object.keys(LOUDNESS).join(', ')}, a negative LUFS number, or null.`);
}

/**
 * Chapters in source time from the spec: an array, a JSON path, or true for the caption file's sidecar.
 * A missing sidecar is not an error for `true` (presets ask for chapters by default), but it is reported.
 */
function sourceChapters(value, subtitle, resolve, warnings) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (value === true) {
    const chapters = subtitle ? readChapters(subtitle) : null;
    if (!chapters) warnings.push('chapters: true found no <captions>.chapters.json; add "chapter" to steps or pass a chapter list');
    return chapters ?? [];
  }
  const file = resolve(value);
  if (!fs.existsSync(file)) throw new Error(`Chapters file not found: ${file}`);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(parsed) ? parsed : parsed.chapters ?? [];
}

/** YouTube's description chapters need 00:00 first, three or more chapters, and ten seconds or more each. */
function chapterProblems(chapters, duration) {
  const problems = [];
  if (chapters.length < 3) problems.push('YouTube needs at least three chapters');
  chapters.forEach((chapter, index) => {
    const end = chapters[index + 1]?.start ?? duration;
    if (end - chapter.start < 10) problems.push(`"${chapter.title}" is shorter than 10 seconds`);
  });
  return problems;
}

/** Filters that fit a video into a new aspect ratio over a blurred, darkened copy of itself. */
function blurFill(input, output, width, height) {
  return [`[${input}]split[bfbg][bffg]`,
    `[bfbg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=40:2,eq=brightness=-0.12[bfb]`,
    `[bffg]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos[bff]`,
    `[bfb][bff]overlay=(W-w)/2:(H-h)*0.42,setsar=1[${output}]`];
}

/** Build delivery variants from one clean master and one caption timeline. */
async function deliverVideo(specPath) {
  const config = applyDeliveryPreset(JSON.parse(fs.readFileSync(specPath, 'utf8')));
  const base = path.dirname(path.resolve(specPath));
  const resolve = (value) => path.resolve(base, value);
  if (!config.source || !config.outputPrefix) throw new Error('source and outputPrefix are required.');
  const source = resolve(config.source);
  const prefix = resolve(config.outputPrefix);
  const audio = config.audio ? resolve(config.audio) : null;
  const subtitle = config.captions ? resolve(config.captions) : null;
  const sourceInfo = probeMedia(source);
  const video = sourceInfo.streams.find((stream) => stream.codec_type === 'video');
  const duration = Number(video?.duration ?? sourceInfo.format.duration);
  if (!video || video.codec_name !== 'h264') throw new Error('Use a clean H.264 master for delivery.');
  const audioInfo = audio ? probeMedia(audio) : sourceInfo;
  const audioStream = audioInfo.streams.find((stream) => stream.codec_type === 'audio');
  const hasAudio = Boolean(audioStream);
  if (audio && (!hasAudio || Math.abs(Number(audioInfo.format.duration) - duration) > 0.25)) {
    throw new Error('Replacement audio must match the source timeline within 0.25 seconds.');
  }
  if (audio && !subtitle && config.burnCaptions !== false) {
    throw new Error('Supply captions for the replacement narration or set burnCaptions: false.');
  }
  const cues = subtitle ? parseSrt(fs.readFileSync(subtitle, 'utf8')) : [];
  if (subtitle && !cues.length) throw new Error('Caption file contains no cues.');
  if (cues.some((cue) => cue.end > duration + 0.1)) throw new Error('Captions extend beyond the source video.');
  const words = config.words ? readWordsFile(resolve(config.words)) : subtitle ? readWords(subtitle) : null;
  if (config.words && !words) throw new Error(`Word timings not found: ${resolve(config.words)}`);

  const timeline = editTimeline(duration, config.cuts ?? [], config.speed ?? 1);
  const loudness = loudnessTarget(config.loudness);
  const channels = config.audioChannels ?? null;
  if (channels !== null && ![1, 2].includes(channels)) throw new Error('audioChannels must be 1 or 2.');
  const reframe = config.format ? FORMATS[config.format.aspect ?? config.format] : null;
  if (config.format && !reframe) throw new Error(`format.aspect must be one of ${Object.keys(FORMATS).join(', ')}.`);
  const [width, height] = reframe ?? [video.width, video.height];
  const fps = video.r_frame_rate && /^\d+\/\d+$/.test(video.r_frame_rate) ? video.r_frame_rate : '30/1';
  const cards = ['intro', 'outro'].filter((key) => config[key]).map((key) => ({ key, ...config[key],
    seconds: config[key].seconds ?? (key === 'intro' ? 2.5 : 4), logo: config[key].logo ? resolve(config[key].logo) : undefined }));
  for (const card of cards) {
    if (!Number.isFinite(card.seconds) || card.seconds < 0.5 || card.seconds > 20) {
      throw new Error(`${card.key}.seconds must be between 0.5 and 20 (YouTube end screens use the last 5 to 20 seconds).`);
    }
  }
  const introSeconds = cards.find((card) => card.key === 'intro')?.seconds ?? 0;
  const music = config.music ? { underVoiceDb: 20, fadeSeconds: 1.5, ...config.music, file: resolve(config.music.file) } : null;
  if (music && !fs.existsSync(music.file)) throw new Error(`Music file not found: ${music.file}`);
  const warnings = [];
  const syntheticVoice = /synthetic voice/i.test(sourceInfo.format.tags?.comment ?? '') ? sourceInfo.format.tags.comment : null;
  const disclosure = syntheticVoice ? ['-metadata', `comment=${syntheticVoice}`] : [];
  if (syntheticVoice) {
    warnings.push('the narration is a cloned voice: turn on YouTube\'s "altered or synthetic content" setting, '
      + 'or the platform\'s AI label, when you upload');
  }
  if (music && !music.license) warnings.push('music.license is empty; record where the track comes from and its terms');

  const finalCues = retimeCues(cues, timeline, config.allowCutSpeech === true)
    .map((cue) => ({ ...cue, start: cue.start + introSeconds, end: cue.end + introSeconds }));
  const finalWords = retimeWords(words, (time) => {
    const mapped = mapTime(timeline, time);
    return mapped === null ? null : mapped + introSeconds;
  });
  const outputDuration = introSeconds + timeline.duration + (cards.find((card) => card.key === 'outro')?.seconds ?? 0);
  const chapters = sourceChapters(config.chapters, subtitle, resolve, warnings)
    .map((chapter) => ({ title: String(chapter.title), start: mapTime(timeline, Number(chapter.start)) }))
    .filter((chapter) => chapter.start !== null)
    .map((chapter) => ({ ...chapter, start: chapter.start + introSeconds }))
    .sort((left, right) => left.start - right.start);
  // YouTube needs a first chapter at 00:00 and ten seconds or more per chapter. A first chapter within ten seconds
  // (always, after an intro card) moves to 00:00; only a later one gets an Intro chapter before it.
  if (chapters.length && chapters[0].start >= 10) {
    chapters.unshift({ title: cards[0]?.key === 'intro' ? cards[0].title ?? 'Intro' : 'Intro', start: 0 });
  } else if (chapters.length) {
    chapters[0].start = 0;
  }
  if (chapters.length) warnings.push(...chapterProblems(chapters, outputDuration).map((problem) => `chapters: ${problem}`));
  if (config.maxDurationSeconds && outputDuration > config.maxDurationSeconds + 0.05) {
    warnings.push(`the video runs ${outputDuration.toFixed(1)} s; this format allows ${config.maxDurationSeconds} s`);
  }
  if (config.minDurationSeconds && outputDuration < config.minDurationSeconds - 0.05) {
    warnings.push(`the video runs ${outputDuration.toFixed(1)} s; this format needs at least ${config.minDurationSeconds} s`);
  }

  const burn = config.burnCaptions !== false && finalCues.length > 0;
  const outputs = { clean: `${prefix}.mp4`, report: `${prefix}.delivery.json` };
  if (subtitle) Object.assign(outputs, { srt: `${prefix}.srt`, ass: `${prefix}.ass` });
  if (subtitle && finalWords?.length) outputs.words = `${prefix}.words.json`;
  if (burn) outputs.captioned = `${prefix}_subtitled.mp4`;
  if (chapters.length) outputs.chapters = `${prefix}.chapters.txt`;
  if (config.thumbnail) outputs.thumbnail = `${prefix}.thumbnail.jpg`;
  const inputs = [source, audio, subtitle, music?.file, path.resolve(specPath)].filter(Boolean).map((file) => file.toLowerCase());
  for (const file of Object.values(outputs)) {
    if (inputs.includes(file.toLowerCase())) throw new Error('Output paths must not overwrite inputs.');
    if (fs.existsSync(file)) throw new Error(`Output exists: ${file}. Use a new outputPrefix for this revision.`);
  }
  fs.mkdirSync(path.dirname(prefix), { recursive: true });
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-delivery-'));
  const staged = Object.fromEntries(Object.entries(outputs).map(([key, file]) => [key, path.join(stage, path.basename(file))]));
  const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    cwd: stage, stdio: ['ignore', 'inherit', 'inherit'],
  });
  /** Run FFmpeg and return what it logs, where filters such as loudnorm print their measurements. */
  const measure = (args) => {
    const result = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-nostdin', ...args], { cwd: stage, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`FFmpeg measurement failed: ${result.stderr.trim().slice(-400)}`);
    return result.stderr;
  };
  let renderer = null;
  try {
    // Inputs: the source, the replacement audio, the cards, the music, and the chapter metadata, in that order.
    const inputArgs = ['-i', source, ...(audio ? ['-i', audio] : [])];
    const audioIndex = audio ? 1 : 0;
    let nextInput = audio ? 2 : 1;
    if (cards.length || config.thumbnail) renderer = await (await import('./lib/cards.mjs')).openRenderer();
    const { cardHtml } = cards.length ? await import('./lib/cards.mjs') : {};
    for (const card of cards) {
      const png = path.join(stage, `${card.key}.png`);
      await renderer.render(cardHtml(card, width, height), width, height, png);
      card.input = nextInput++;
      inputArgs.push('-loop', '1', '-framerate', fps, '-t', String(card.seconds), '-i', png);
    }
    if (music) {
      music.input = nextInput++;
      inputArgs.push('-stream_loop', '-1', '-i', music.file);
    }
    let chapterInput = null;
    if (chapters.length) {
      const meta = [';FFMETADATA1', ...chapters.flatMap((chapter, index) => ['[CHAPTER]', 'TIMEBASE=1/1000',
        `START=${Math.round(chapter.start * 1000)}`,
        `END=${Math.round((chapters[index + 1]?.start ?? outputDuration) * 1000)}`,
        `title=${chapter.title.replace(/[=;#\\\n]/g, (char) => (char === '\n' ? ' ' : `\\${char}`))}`])].join('\n');
      fs.writeFileSync(path.join(stage, 'chapters.txt'), meta + '\n');
      chapterInput = nextInput++;
      inputArgs.push('-f', 'ffmetadata', '-i', 'chapters.txt');
      fs.writeFileSync(staged.chapters, chapters.map((chapter) => `${clock(chapter.start)} ${chapter.title}`).join('\n') + '\n');
    }

    const edited = timeline.cuts.length > 0 || timeline.speed !== 1;
    const videoChanged = edited || Boolean(reframe) || cards.length > 0;
    const sourceChannels = audioStream?.channels ?? 1;
    const targetChannels = channels ?? sourceChannels;
    const audioChanged = hasAudio && (Boolean(audio) || audioStream.codec_name !== 'aac' || edited || cards.length > 0
      || Boolean(music) || Boolean(loudness) || targetChannels !== sourceChannels);
    const layout = targetChannels === 2 ? 'stereo' : 'mono';
    const filters = [];
    let videoLabel = '0:v';
    if (videoChanged) {
      const count = timeline.segments.length;
      if (edited) {
        filters.push(`[0:v]split=${count}${timeline.segments.map((_, i) => `[vs${i}]`).join('')}`);
        timeline.segments.forEach((segment, i) => filters.push(
          `[vs${i}]trim=start=${segment.start}:end=${segment.end},setpts=(PTS-STARTPTS)/${timeline.speed}[v${i}]`));
        filters.push(`${timeline.segments.map((_, i) => `[v${i}]`).join('')}concat=n=${count}:v=1:a=0[vedit]`);
        videoLabel = 'vedit';
      }
      if (reframe) {
        filters.push(...blurFill(videoLabel, 'vframe', width, height));
        videoLabel = 'vframe';
      }
      if (cards.length) {
        filters.push(`[${videoLabel}]fps=${fps},format=yuv420p,setsar=1[vbody]`);
        for (const card of cards) {
          const fade = Math.min(0.4, card.seconds / 4);
          filters.push(`[${card.input}:v]scale=${width}:${height},fps=${fps},format=yuv420p,setsar=1,`
            + `fade=t=in:st=0:d=${fade},fade=t=out:st=${card.seconds - fade}:d=${fade}[v${card.key}]`);
        }
        const order = [...(cards.some((c) => c.key === 'intro') ? ['vintro'] : []), 'vbody', ...(cards.some((c) => c.key === 'outro') ? ['voutro'] : [])];
        filters.push(`${order.map((label) => `[${label}]`).join('')}concat=n=${order.length}:v=1:a=0[vcards]`);
        videoLabel = 'vcards';
      }
    }
    // The audio graph is built twice: once to measure loudness, then with the measured values applied.
    const audioGraph = (loudnessFilter) => {
      if (!audioChanged) return [];
      const graph = [];
      let label = `${audioIndex}:a`;
      if (edited) {
        const count = timeline.segments.length;
        graph.push(`[${label}]asplit=${count}${timeline.segments.map((_, i) => `[as${i}]`).join('')}`);
        timeline.segments.forEach((segment, i) => graph.push(
          `[as${i}]atrim=start=${segment.start}:end=${segment.end},asetpts=PTS-STARTPTS,atempo=${timeline.speed}[a${i}]`));
        graph.push(`${timeline.segments.map((_, i) => `[a${i}]`).join('')}concat=n=${count}:v=0:a=1[aedit]`);
        label = 'aedit';
      }
      // Dual mono keeps a mono narration on both channels, as course platforms require.
      const pan = targetChannels === 2 && sourceChannels === 1 ? 'pan=stereo|c0=c0|c1=c0,'
        : targetChannels === 1 && sourceChannels !== 1 ? 'pan=mono|c0=0.5*c0+0.5*c1,' : '';
      graph.push(`[${label}]${pan}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=${layout}[abody]`);
      label = 'abody';
      if (cards.length) {
        for (const card of cards) {
          graph.push(`anullsrc=r=48000:cl=${layout},atrim=0:${card.seconds},aformat=sample_fmts=fltp:channel_layouts=${layout}[a${card.key}]`);
        }
        const order = [...(cards.some((c) => c.key === 'intro') ? ['aintro'] : []), 'abody', ...(cards.some((c) => c.key === 'outro') ? ['aoutro'] : [])];
        graph.push(`${order.map((item) => `[${item}]`).join('')}concat=n=${order.length}:v=0:a=1[acards]`);
        label = 'acards';
      }
      if (music) {
        const fadeOut = Math.max(0, outputDuration - music.fadeSeconds);
        graph.push(`[${music.input}:a]atrim=0:${outputDuration.toFixed(3)},asetpts=PTS-STARTPTS,`
          + `loudnorm=I=${NARRATION_LUFS - music.underVoiceDb}:TP=-3:LRA=11,aresample=48000,`
          + `aformat=sample_fmts=fltp:channel_layouts=${layout},afade=t=in:d=${music.fadeSeconds},`
          + `afade=t=out:st=${fadeOut.toFixed(3)}:d=${music.fadeSeconds}[mus]`);
        graph.push(`[${label}]asplit[avoice][akey]`);
        // The narration keys a compressor on the music, so the music dips under speech and returns in pauses.
        graph.push('[mus][akey]sidechaincompress=threshold=0.03:ratio=6:attack=40:release=600[mduck]');
        graph.push('[avoice][mduck]amix=inputs=2:duration=first:normalize=0[amix]');
        label = 'amix';
      }
      graph.push(`[${label}]${loudnessFilter ?? 'anull'}[aout]`);
      return graph;
    };
    let loudnessFilter = null;
    let measured = null;
    if (audioChanged && loudness) {
      const probeGraph = audioGraph(`loudnorm=I=${loudness.I}:TP=${loudness.TP}:LRA=11:print_format=json`);
      fs.writeFileSync(path.join(stage, 'measure.txt'), probeGraph.join(';\n'));
      const log = measure([...inputArgs, '-filter_complex_script', 'measure.txt', '-map', '[aout]', '-f', 'null', '-']);
      const json = log.slice(log.lastIndexOf('{'), log.lastIndexOf('}') + 1);
      measured = json ? JSON.parse(json) : null;
      if (!measured) throw new Error('Loudness measurement failed.');
      if (Number.isFinite(Number(measured.input_i))) {
        loudnessFilter = `loudnorm=I=${loudness.I}:TP=${loudness.TP}:LRA=11:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}`
          + `:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true,`
          + 'aresample=48000';
      } else {
        // A silent soundtrack (no narration and no music) measures as -inf and has nothing to normalize.
        warnings.push('the soundtrack is silent, so the loudness target was not applied');
      }
    }
    filters.push(...audioGraph(loudnessFilter));
    const mapArgs = [...(videoChanged ? ['-map', `[${videoLabel}]`] : ['-map', '0:v:0']),
      ...(hasAudio ? (audioChanged ? ['-map', '[aout]'] : ['-map', `${audioIndex}:a:0`]) : [])];
    const videoArgs = videoChanged ? ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p'] : ['-c:v', 'copy'];
    const audioArgs = hasAudio ? (audioChanged ? ['-c:a', 'aac', '-b:a', config.audioBitrate ?? '192k'] : ['-c:a', 'copy']) : [];
    if (filters.length) fs.writeFileSync(path.join(stage, 'edit.txt'), filters.join(';\n'));
    run([...inputArgs, ...(filters.length ? ['-filter_complex_script', 'edit.txt'] : []), ...mapArgs, ...videoArgs, ...audioArgs,
      '-map_metadata:g', '-1', '-map_chapters', chapterInput === null ? '-1' : String(chapterInput), ...disclosure,
      '-movflags', '+faststart', staged.clean]);

    const captionStyle = config.captionStyle ?? {};
    if (subtitle) {
      fs.writeFileSync(staged.srt, formatSrt(finalCues));
      const ass = formatAss(finalCues, width, height, captionStyle, finalWords);
      fs.writeFileSync(staged.ass, ass);
      fs.writeFileSync(path.join(stage, 'captions.ass'), ass);
      if (staged.words) fs.writeFileSync(staged.words, JSON.stringify({ version: 1, words: finalWords }, null, 1) + '\n');
    }
    if (burn) {
      run(['-i', staged.clean, '-vf', 'ass=filename=captions.ass', '-map', '0:v:0', '-map', '0:a?',
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy',
        '-map_metadata:g', '-1', '-map_chapters', chapters.length ? '0' : '-1', ...disclosure, '-movflags', '+faststart',
        staged.captioned]);
    }
    if (config.thumbnail) {
      const { thumbnailHtml, thumbnailSize } = await import('./lib/cards.mjs');
      const thumb = thumbnailSize(width, height);
      const at = Math.min(Math.max(0, config.thumbnail.time ?? outputDuration * 0.3), Math.max(0, outputDuration - 0.1));
      run(['-ss', at.toFixed(3), '-i', staged.clean, '-frames:v', '1', 'thumbnail-frame.png']);
      await renderer.render(thumbnailHtml(path.join(stage, 'thumbnail-frame.png'), config.thumbnail, thumb.width, thumb.height),
        thumb.width, thumb.height, staged.thumbnail, 'jpeg');
    }
    const fastCues = finalCues.filter((cue) => cue.text.replace(/\s/g, '').length / (cue.end - cue.start) > 22).length;
    for (const warning of warnings) console.warn(`⚠ ${warning}`);
    fs.writeFileSync(staged.report, JSON.stringify({ source, audio, captions: subtitle, preset: config.preset ?? null,
      sourceDuration: duration, outputDuration, speed: timeline.speed, cuts: timeline.cuts, segments: timeline.segments,
      size: { width, height }, format: config.format ?? null, captionStyle: captionStyle.preset ?? 'clean',
      wordTimings: Boolean(finalWords?.length), loudness: loudness ? { target: loudness, measured } : null, audioChannels: targetChannels,
      music: music ? { file: music.file, license: music.license ?? null, underVoiceDb: music.underVoiceDb } : null,
      cards: cards.map(({ key, title, subtitle: cardSubtitle, seconds }) => ({ key, title, subtitle: cardSubtitle, seconds })),
      chapters, syntheticVoice, outputs, captionCount: finalCues.length, fastCaptionCount: fastCues, warnings,
      note: 'Timing is transformed from supplied captions. Speech alignment is not inferred.' }, null, 2));
    for (const [key, destination] of Object.entries(outputs)) fs.copyFileSync(staged[key], destination, fs.constants.COPYFILE_EXCL);
    console.log(`[delivery] ${outputDuration.toFixed(2)}s at ${width}x${height}; ${finalCues.length} captions; ${fastCues} fast cues.\n`
      + JSON.stringify(outputs, null, 2));
  } finally {
    await renderer?.close();
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const specPath = process.argv[2];
if (!specPath || specPath === '--help') {
  console.log('Usage: node deliver-video.mjs <delivery.json>\nFields: source, outputPrefix, preset, captions, words, audio, speed, cuts, '
    + 'burnCaptions, captionStyle, loudness, audioChannels, audioBitrate, music, intro, outro, chapters, format, thumbnail, '
    + 'minDurationSeconds, maxDurationSeconds. Paths are relative to the JSON file.');
  if (!specPath) process.exitCode = 1;
} else {
  await deliverVideo(specPath);
}
