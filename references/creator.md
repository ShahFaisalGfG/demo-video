# Creator formats

Use this reference for YouTube tutorials, Shorts, TikTok and Reels clips, social feed posts, course lessons, and app previews. One `preset` in the recording definition and one in `delivery.json` set the defaults below; every value stays overridable.

## Presets

| Preset | Output | Page (CSS) | Captions | Audio | Use for |
|---|---|---|---|---|---|
| `product-demo` | 2560x1440 | 1920x1080 | `clean` | -14 LUFS, stereo | Product demos and feature launches, 60 to 120 s |
| `youtube-tutorial` | 2560x1440 | 1600x900 | `clean`, chapters | -14 LUFS, stereo | Long-form how-to videos |
| `short-vertical` | 1080x1920 | 1080x960 | `creator` | -14 LUFS, stereo, 180 s limit | YouTube Shorts, TikTok, Instagram Reels |
| `square-social` | 1080x1080 | 1200x900 | `creator`, 4 words | -14 LUFS, stereo, 140 s limit | LinkedIn and X feed posts |
| `course-lesson` | 1920x1080 | 1600x900 | `clean` sidecar only, chapters | -16 LUFS, stereo | Udemy, Teachable, and training lessons |
| `app-preview` | 886x1920 | 443x960 | `minimal` | -14 LUFS, 256 kbps, 15 to 30 s | App Store style previews of web apps |

A smaller CSS page renders the same interface larger on screen, which is how screen tutorials keep text readable on phones; pick the page size the product's layout supports. Start from [template.short.recording.json](../template.short.recording.json) or [template.course.recording.json](../template.course.recording.json).

## Vertical and square videos

Tall and square outputs are recorded natively: the stage places the browser window between a headline band at the top and a caption band at the bottom, so nothing important sits under TikTok, Shorts, or Reels buttons (about the top 15% and the bottom 25% of the frame). Set the headline with `"stage": { "headline": "Export a report in 10 seconds" }`, a short promise of the outcome.

For these formats:

- Show the result in the first 3 seconds, state the promise, then take one step per beat (3 to 5 seconds each) and end with one call to action.
- Zoom to 1.5x or 1.6x on every control; the window is narrower than on a desktop video.
- Keep one task per short. Split longer flows into a series.
- Compact silences at 3x with `compact-silence.mjs`; short-form pacing is faster than tutorial pacing.

`deliver-video.mjs` can also fit an existing 16:9 master into 9:16, 1:1, or 4:5 over a blurred copy of itself (`"format": "9:16"`). Recording natively looks sharper; use the conversion for videos that are already finished.

## Captions

`captionStyle.preset` chooses the look:

- `clean`: white bold text on black boxes, two lines. Best for tutorials and courses.
- `creator`: bold outlined capitals, three or four words at a time, with the spoken word in yellow and briefly enlarged. Best for Shorts, Reels, TikTok, and feed posts, which most people watch muted.
- `minimal`: small shadowed text without a box.

The `creator` style uses exact word timings. Kokoro narration provides them automatically (`<name>.words.json` beside the SRT from `generate-subtitles.mjs`); for Piper, cloned voices, or recorded audio, run `align-subtitles.mjs`, which writes the same file. Without word timings the highlight moves word by word in proportion to word length.

Options: `font`, `fontSize`, `margin`, `position` (`top`, `middle`, `bottom`), `highlightColor`, `wordsPerLine`, and `uppercase`. The font must be installed on the delivery machine.

## Music

Add a music bed with `"music": { "file": "music/bed.mp3", "license": "Track name, source, and license" }`. The narration keys a compressor on the music, so the music dips while someone speaks and returns in pauses. `underVoiceDb` (default 20) sets how far the music sits under the narration before that dip; tutorials sound best with 20 to 30, promos with 15 to 20. `fadeSeconds` (default 1.5) fades it in and out. Course lessons usually skip music.

The skill never ships or downloads music. Use a track the user owns or licenses for this use, and record its source in `license`; the delivery report keeps it. Many free libraries forbid redistributing tracks inside tools or require credit, so read the track's own license.

## Intro, outro, and end screens

```json
"intro": { "title": "Export a report", "subtitle": "In 10 seconds", "seconds": 2.5 },
"outro": { "title": "Follow for more", "subtitle": "New tips every week", "seconds": 4, "logo": "brand/logo.png" }
```

Cards render at the video's size on a dark navy gradient that matches the default stage (override with `background`, any CSS background, plus `color` and `accent`). Keep intros under 3 seconds or skip them: viewers decide within seconds whether to stay. A YouTube end screen needs the last 5 to 20 seconds of a video that runs 25 seconds or more, so give long-form videos a 10 to 20 second outro.

## Chapters and descriptions

Add `"chapter": "Create the report"` to the step where a chapter starts. `generate-subtitles.mjs` writes `<name>.chapters.json`, and `deliver-video.mjs` (with `"chapters": true`, the default for the tutorial and course presets) writes chapter markers into the MP4 and `<prefix>.chapters.txt` for the YouTube description. YouTube shows chapters only when the first starts at 00:00, there are three or more, and each lasts 10 seconds or longer; the delivery report lists any rule a chapter list breaks.

## Thumbnails

`"thumbnail": { "title": "Export reports fast", "subtitle": "10 SECONDS", "time": 12.5 }` writes `<prefix>.thumbnail.jpg`: a frame at `time` seconds (default: 30% in) behind a darkened gradient with a large outlined title. Landscape videos get YouTube's 1280x720; vertical and square videos get a thumbnail of their own shape. Pick a frame that shows the result.

## App Store style previews

The `app-preview` preset follows Apple's preview rules: 15 to 30 seconds, app footage only (no window frame or background), no zooms (the recorder refuses zoom steps), and text that works with the sound off. Apple accepts App Store previews only for apps in its stores; use this preset for web apps and PWAs that ship as store apps, and check Apple's current specifications for the exact device size.

## Courses

Udemy asks for audio on both channels, so the `course-lesson` preset exports mono narration as dual-mono stereo. Keep lectures between 2 and 10 minutes, one learning goal each, with a recap and the next step at the end. Upload the SRT as the lecture's captions instead of burning them in.
