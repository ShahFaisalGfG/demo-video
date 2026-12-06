# Narrate in your own voice

Use this reference when a user wants narration in their own voice, or in a voice they hold written permission to use, instead of Kokoro or Piper. Cloning is optional: nothing below installs until the first profile is created.

## Rules for the agent

- Clone only the user's own voice, or a voice they hold written permission to use, such as a hired voice actor. Ask the user to confirm which it is before creating a profile.
- Never build a profile from a public figure's voice, from a downloaded video or podcast, or from any recording the user did not make or license.
- The person whose voice it is must record the consent sentence themselves. Do not synthesize, edit, or splice a consent recording.
- Ask before turning on the microphone. Ask the user to close noisy apps and to keep the room quiet while recording.
- Tell the user to label the video as synthetic or AI-altered when they upload it. The delivery report repeats this.

## Engines

| `cloneModel` | Runs best on | Weights license | Commercial use | Languages | First download |
|---|---|---|---|---|---|
| `qwen3-tts` | NVIDIA GPU (CUDA); works on CPU, slowly | Apache-2.0 | Allowed | 10 | About 2.5 GB, plus PyTorch |
| `neutts-air` | CPU (llama.cpp, Q4 GGUF) | Apache-2.0 | Allowed | English | About 3 GB, plus PyTorch; needs a free Hugging Face login |
| `xtts` | NVIDIA GPU | Coqui Public Model License | **Not allowed** | 17 | About 1.9 GB, plus PyTorch |
| `omnivoice` | NVIDIA GPU | CC BY-NC 4.0 | **Not allowed** | 600+ | About 3.3 GB, plus PyTorch |

`cloneModel: "auto"` (the default) picks Qwen3-TTS when an NVIDIA GPU answers and NeuTTS Air everywhere else. XTTS-v2 and OmniVoice are fallbacks for personal and non-commercial work: every run prints a warning that their weights forbid commercial use, and the user decides how to use the result.

Each engine installs into its own environment under `~/.demo_video` the first time it is used (`.demovideo_clone_<engine>_venv`), with CUDA PyTorch on NVIDIA machines and CPU PyTorch elsewhere. Model files download at pinned revisions into `~/.demo_video/.demovideo_clone_models`. The speaker check also downloads `microsoft/wavlm-base-plus-sv` (about 400 MB), and `create` transcribes with faster-whisper `large-v3-turbo` (about 1.6 GB, shared with narration verification).

NeuTTS Air's model repositories are gated on Hugging Face with automatic approval. The user runs `hf auth login` once and accepts the terms at <https://huggingface.co/neuphonic/neutts-air-q4-gguf> and <https://huggingface.co/neuphonic/neucodec>. Never enter or handle the user's Hugging Face token yourself.

## Create a profile

```bash
# 1. The passage to read for the reference (about 25 seconds).
node ~/.demo_video/scripts/voice-profile.mjs script

# 2. The consent sentence, with a one-time code. The speaker reads exactly this.
node ~/.demo_video/scripts/voice-profile.mjs consent my-voice --speaker "Full Name"

# 3. Record both clips (ask first), or let the user record them in any app as WAV, FLAC, or MP3.
node ~/.demo_video/scripts/voice-profile.mjs record reference.wav --seconds 30
node ~/.demo_video/scripts/voice-profile.mjs record consent.wav --seconds 12

# 4. Check both clips and create the profile.
node ~/.demo_video/scripts/voice-profile.mjs create my-voice --clip reference.wav --consent-clip consent.wav
```

For a voice the user holds permission for, add `--rights licensed --evidence permission.pdf`. The profile keeps the evidence file's SHA-256, not the file itself. The licensed speaker still records the consent sentence.

`create` refuses the reference and asks for another take when:

- it has less than 6 seconds of speech after trimming (10 to 20 seconds is best; the first 15 are used, cut inside a pause),
- it was recorded below 16 kHz,
- more than 0.1% of it clips at full scale,
- background noise sits less than 20 dB under the voice, or
- its two halves sound like different speakers.

It warns, without refusing, about noise 20 to 30 dB under the voice and about pauses longer than 1.5 seconds, which cloned speech copies.

The consent recording must contain the sentence and every digit of the code, and its voice must match the reference above the profile's similarity floor. The floor comes from the reference itself: the similarity of its two halves minus 0.15, kept between 0.70 and 0.90, so a voice is compared with its own natural variation.

`create` prints the transcript of the reference. Cloning models follow the reference transcript word for word, so check it. If speech recognition got a word wrong, run `create` again with `--transcript "the exact words"`.

`check <profile>` shows a profile's checks, `list` lists profiles, and `delete <profile>` removes the profile and every cached copy of audio made with it, in every project: shared clips, each recording's narration clips and tracks, and its narration manifest (narrate those recordings again before compiling). Videos already exported into a project stay where they are; the command lists those projects so the user can delete them.

## Use it

```json
"narrationConfig": {
  "engine": "clone",
  "cloneVoice": "my-voice",
  "cloneModel": "auto",
  "cloneDevice": "auto",
  "cloneLanguage": "en",
  "fallbackEngine": null,
  "strictNarration": true
}
```

`cloneDevice` is `auto`, `gpu`, or `cpu`. With `auto`, an NVIDIA GPU with 8 GB or more of memory, compute capability 7.0 or newer, and 4 GB free is used directly; any other GPU is timed against the CPU on a probe sentence and the faster one is kept. Every run also times a probe sentence first and prints the measured seconds of work per second of speech, with an estimate for a 5-minute narration, so the user knows the wait before it starts. On a low-end PC, keep Kokoro for drafts and switch to the cloned voice for the final render: clips are cached, so only changed lines are synthesized again.

On a 4-core desktop CPU from 2015 (Intel Core i7-6700), Qwen3-TTS measured 9.1 seconds of work per second of speech, so a 5-minute narration takes about 45 minutes; that is why `auto` picks it only with an NVIDIA GPU. Qwen3-TTS prints "SoX could not be found" when it loads; the model this skill uses does not need SoX.

Narration text for cloned voices keeps abbreviation plurals as written ("IDs"); the hyphenated spellings that Kokoro and Piper need stay available through `pronunciations`.

## Checks on every clip

The worker checks every take before keeping it:

1. **Run-on.** A take longer than 1.8 times the length its text needs, plus half a second, is taken again at a lower temperature.
2. **Voice.** The take's WavLM speaker vector is compared with the profile. A take under the profile's floor is taken again.
3. **Best take.** Up to three takes are made; the best one is kept, and the manifest records its similarity, the number of takes, and whether it still ran long or fell under the floor.
4. **Watermark.** Every clip carries Resemble's Perth watermark (NeuTTS Air applies its own), which marks the audio as synthetic for detection tools. `--no-watermark` on `create` turns it off for a profile.

`verify-narration.mjs` then runs as for every engine: it transcribes each clip and the final soundtrack, compares the words with the captions, and fails clips whose voice fell under the floor or that still run long. Whisper can fill in a word the voice skipped, so listen to every line the report marks.

Cloning engines do not report word timings, so align the captions to speech with `align-subtitles.mjs` before word-highlight captions.

## Disclosure

`compile-video.mjs` writes a metadata comment into the MP4 naming the cloned voice, and `merge-videos.mjs` keeps it when joining parts. `deliver-video.mjs` keeps it in every export, records it in the delivery report, and reminds the user to turn on YouTube's "altered or synthetic content" setting or the platform's AI label. Article 50 of the EU AI Act asks for machine-readable marking of synthetic audio; the watermark and the metadata comment mark these files that way.
