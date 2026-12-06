# Demo Video Studio v1.7.0 - Release Notes

**Released:** December 2026 · **Status:** Stable · **Platform:** Windows, Linux and macOS · **Agents:** Claude Code, Codex, Cursor and other Agent Skills hosts

---

Demo Video Studio is an Agent Skill that turns a website or desktop workflow into a polished, narrated MP4 with synchronized captions, and proves that the final video shows what the narration promises. v1.7.0 opens the skill to content creators. One preset turns the same workflow into a YouTube tutorial, a vertical short for Shorts, TikTok, and Reels, a square feed post, a course lesson, or an app preview. Browser recordings are sharper, captions can follow the voice word by word, and narration can use your own voice.

---

## Breaking Changes

None for recording definitions. The skill keeps its name, `demo-video`, so installs and updates work as before; "Demo Video Studio" is its new display name.

- Browser recordings with the human cursor now use sharp capture by default. Set `quality.capture: "standard"` to keep the previous recorder.
- Kokoro downloads its model once more, from the timed `model-files-v1.1` export of the same v1.0 voices, and resynthesizes narration clips on the next run.
- `generate-subtitles.mjs` writes phrase-level cues instead of one cue per step when the narration has word timings (Kokoro). Pass `--per-step` for the previous behavior.

---

## Added

- **Sharp capture.** The page renders at the scale that fills the stage, Chromium's lossless frames go into one near-lossless intermediate, and the stage is drawn in the same pass. On a text-heavy page, the final frames scored SSIM 0.998 against a native QHD capture, against 0.90 before, and the final encode ran 2.4x faster.
- **Creator presets.** `product-demo`, `youtube-tutorial`, `short-vertical`, `square-social`, `course-lesson`, and `app-preview` set the viewport, output size, stage, captions, loudness, and length limits. Vertical and square videos are recorded natively, with a headline above the window (`stage.headline`) and a caption band below it, clear of the platforms' own buttons.
- **Word timings from Kokoro.** Every clip reports when each word is spoken. Captions are cut from those timings without a speech-alignment pass, and the exact times are saved as `<name>.words.json`, which silence compaction, reflowing, and delivery carry through every timing change. `align-subtitles.mjs` writes the same file for other voices.
- **Caption styles.** `clean` (white on black boxes), `creator` (bold outlined words with the spoken word highlighted), and `minimal`.
- **Creator delivery.** Loudness targets measured in two passes (`youtube` is -14 LUFS), dual-mono stereo for course platforms, a music bed that ducks under the narration, intro and outro cards, chapters in the MP4 and for the YouTube description, thumbnails in the video's own shape, 9:16, 1:1, or 4:5 conversion of finished masters, and length checks per platform.
- **Chapters from steps.** A step's `chapter` title starts a chapter; `generate-subtitles.mjs` lists them in `<name>.chapters.json`.
- **Voice cloning (optional).** `engine: "clone"` narrates in your own voice from a voice profile. `voice-profile.mjs` checks the reference recording (length, sample rate, clipping, noise, long pauses, one speaker) and accepts a profile only when the consent recording contains the generated consent sentence and its one-time code in the same voice. Qwen3-TTS (GPU) and NeuTTS Air (CPU), both Apache-2.0, are the primary engines; XTTS-v2 and OmniVoice are fallbacks that warn on every run that their weights forbid commercial use. Every take is checked for run-on and voice similarity, up to three takes are made, every clip carries a Perth watermark, and the video's metadata names the synthetic voice.
- **Templates** for a vertical short (`template.short.recording.json`) and a course lesson (`template.course.recording.json`), and guides in `references/creator.md` and `references/voice-cloning.md`.
- **Upload checks** in `verify-video.mjs`: warnings for a missing faststart index, edit lists that change playback, and audio rates other than 44.1 or 48 kHz.

## Changed

- `SKILL.md` describes the skill for content creators as well as developers: Shorts, TikTok, Reels, LinkedIn, course lessons, and your own voice.
- Kokoro requires kokoro-onnx 0.6.1 or newer, and an older install upgrades itself in place.
- Piper installs are limited to versions below 2.0, since Piper 1.9 renamed its module and keeps the old name only until 2.0.
- Automatic voice selection scores voices on each step's `spokenNarration` when it has one.
- `doctor.mjs` reports the cloning engines and voice profiles.
- `package-skill.py` leaves the maintainers' `research/` folder out of release archives.
- Releases are published as **Demo Video Studio v\<version\>**.

---

## Requirements

- Node.js 20 or newer
- Python 3.10 or newer for Kokoro, Piper, subtitle alignment, narration verification, OCR, desktop automation, or updates
- Internet access for the first browser and model download, and for update checks
- At least 4 GB of free cache space; more when using local VLMs
- For voice cloning: Python 3.10 to 3.13 and 4 to 8 GB of free space per engine. NeuTTS Air needs a free Hugging Face login to download.
