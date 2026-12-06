# Delivery and focused revisions

Run `node <runtime>/scripts/deliver-video.mjs <delivery.json>` after the clean master and aligned captions are ready. The script uses local FFmpeg; it never opens the website or repeats recorded actions.

```json
{
  "source": "output/tutorial-master.mp4",
  "captions": "output/tutorial-aligned.srt",
  "outputPrefix": "output/tutorial-final",
  "speed": 1,
  "cuts": [],
  "burnCaptions": true,
  "captionStyle": {
    "font": "Arial",
    "position": "bottom"
  }
}
```

Paths resolve relative to the JSON file. The source must be H.264 without burned captions. Use a fresh output prefix per revision; the script refuses to overwrite existing outputs or its inputs. It stages processing in a temporary directory and publishes files after encoding finishes.

With captions, the outputs are `<prefix>.mp4`, `<prefix>_subtitled.mp4`, `<prefix>.ass`, `<prefix>.srt`, and `<prefix>.delivery.json`, plus `<prefix>.words.json` when word timings exist. Without captions, it produces the clean MP4 and delivery report. `burnCaptions: false` produces sidecars without the burned version.

`captionStyle.preset` is `clean` (white bold text on opaque black boxes, the default), `creator` (bold outlined words a few at a time with the spoken word highlighted), or `minimal` (small shadowed text). Font size defaults to 3.5% of video height for `clean`, with 6% safe margins. `captionStyle.fontSize` and `captionStyle.margin` accept pixels in output-video coordinates. `position` accepts `top`, `middle`, or `bottom`; `creator` also takes `highlightColor`, `wordsPerLine`, and `uppercase`. Word timings come from the `<captions>.words.json` sidecar beside the caption file, or from `words` when the file is elsewhere. A selected font must be installed on the delivery machine; inspect the rendered result for font substitutions.

## Creator delivery

```json
{
  "preset": "short-vertical",
  "source": "output/export-report.mp4",
  "captions": "output/export-report.srt",
  "outputPrefix": "output/export-report-short",
  "music": { "file": "music/bed.mp3", "license": "Track, source, and license", "underVoiceDb": 20 },
  "intro": { "title": "Export a report", "subtitle": "In 10 seconds", "seconds": 2.5 },
  "outro": { "title": "Follow for more", "seconds": 3 },
  "chapters": true,
  "thumbnail": { "title": "Export reports fast", "subtitle": "10 SECONDS" }
}
```

| Field | Default | Meaning |
|---|---|---|
| `preset` | none | `product-demo`, `youtube-tutorial`, `short-vertical`, `square-social`, `course-lesson`, or `app-preview`; fills the fields below that the spec leaves out |
| `loudness` | keep the narration level | `youtube` (-14 LUFS, -1 dBTP), `podcast` (-16), `broadcast` (-23), or a negative LUFS number; measured in a first pass and applied linearly in the second |
| `audioChannels` | keep | `2` writes stereo; mono narration becomes dual mono, which course platforms require |
| `audioBitrate` | `192k` | AAC bitrate when audio is encoded |
| `music` | none | `file`, `license`, `underVoiceDb` (20), `fadeSeconds` (1.5); the narration ducks the music while it speaks |
| `intro`, `outro` | none | `title`, `subtitle`, `seconds` (2.5 and 4), `logo`, `background`, `color`, `accent`; cards render at the video size |
| `chapters` | none | `true` reads `<captions>.chapters.json`, a path reads that file, an array gives `{ start, title }` in source seconds |
| `format` | keep | `9:16`, `1:1`, `4:5`, or `16:9`: fits the master over a blurred copy of itself |
| `thumbnail` | none | `title`, `subtitle`, `time` (output seconds), `accent`; landscape gets 1280x720, vertical and square their own shape |
| `minDurationSeconds`, `maxDurationSeconds` | per preset | length limits the report warns about |

Cards shift every caption, word, and chapter by the intro's length. Chapters are written into both MP4s and as `<prefix>.chapters.txt` for the YouTube description; the report warns when a list breaks YouTube's rules (00:00 first, three or more, 10 seconds or longer each). When the master's metadata names a cloned voice, every export keeps that label and the report reminds you to mark the upload as synthetic.

## Speed and silent cuts

```json
{
  "source": "output/tutorial-master.mp4",
  "captions": "output/tutorial-aligned.srt",
  "outputPrefix": "output/tutorial-shorter",
  "speed": 1.25,
  "cuts": [[25, 32], [83, 88]]
}
```

Speed applies to the whole timeline, narration included. Prefer `speed: 1` and shorten silent waits with `compact-silence.mjs`, which speeds up only the gaps between captions and only by whole numbers. A fractional video speed drops frames unevenly, which shows as stutter in cursor and scroll motion.

All cut times are seconds in the supplied source, before speed adjustment. Do not mix times from earlier versions. Overlapping removal intervals are merged. Retained video, audio, and subtitles use the same time map. Audio speed changes preserve pitch. Supported delivery speeds range from 0.5x to 2x.

A cut intersecting a caption fails by default. Prefer measured silent boundaries. `allowCutSpeech: true` permits deliberate removal but does not rewrite the words in a partially cut caption; edit or regenerate those captions before delivery. Without an SRT, the script cannot protect spoken content automatically. Confirm silent boundaries by listening or using a silence detector before cutting.

The report records the source, retained intervals, speed, resulting duration, and cues above 22 visible characters per second. It supports traceable revisions; it does not replace visual or listening review.

## Replace narration without recording again

Add `"audio": "output/replacement-track.wav"` to the delivery specification. It must already align with the source master and have a matching duration within 0.25 seconds. Supply SRT captions aligned to this replacement narration. The tool does not stretch a mismatched voice track to fit or infer synchronization from duration.

At 1x with no cuts, cards, or reframing, the clean video's H.264 stream is copied without re-encoding, including when replacing audio or setting loudness. Replacement audio and source audio in other codecs are encoded as AAC at 192 kbps; existing AAC is copied. If the replacement has no captions, set `burnCaptions: false` and omit `captions`.

Timing edits use H.264 CRF 18 and AAC 192 kbps. Burning captions uses the clean output and copies its audio. Keep the original master to avoid repeatedly encoding edited copies. Short caption or highlight changes should use the existing patch helpers when they can preserve more of the original video.

## Offline capture reuse

`compile-video.mjs <definition> --reuse-video <verified-silent-capture>` skips login refresh and website availability checks. The narration manifest must match the current definition; regenerate narration after editing its text. Capture reuse preserves the visual timeline, so a changed sentence must fit its scene or the scene timing must be revised. It does not automatically retime the screen recording.

## Narration controls

Kokoro uses `am_michael` with the full-precision model by default; Piper (`en_US-ryan-medium`) is the second engine. `engine: "clone"` narrates with a voice profile in the user's own voice; see [voice-cloning.md](voice-cloning.md). `narrationConfig.speed` changes the speaking rate for every engine. Values above 1 speak faster; leave it at 1 unless a different rate is wanted. Clip durations are measured after synthesis.

Engine failures stop by default to keep voice choice consistent. `fallbackEngine: "piper"` or `"tiny-tts"` explicitly permits a fallback; `null` keeps the configured engine required. Fallback clips are recorded with their engine and voice in the manifest and are not cached as primary-engine clips, and narration within one definition that mixes voices stops the render. `cacheNarration: false` forces fresh synthesis when replacing a model file or investigating sound quality.

Unchanged speech clips are reused across recording parts in the same project. The cache key includes spoken text, engine, voice, language, speaker, speed, and model identity (the pinned digest for Kokoro downloads). Updated narration invalidates the compile manifest, preventing the final video from using stale audio by accident. After replacing narration, run `verify-narration.mjs` with `--video` and `--srt` on the delivered master to confirm the soundtrack says the script in order and each caption starts where its words are heard.
