# Demo Video Studio v1.7.1 - Release Notes

**Released:** December 2026 · **Status:** Stable · **Platform:** Windows, Linux and macOS · **Agents:** Claude Code, Codex, Cursor and other Agent Skills hosts

---

Demo Video Studio is an Agent Skill that turns a website or desktop workflow into a narrated tutorial, product demo, short, or course lesson, and proves that the final video shows what the narration promises. v1.7.1 finishes the rename that 1.7.0 started: the skill name, its folder, its release files, and its repository are now `demo-video-studio`.

---

## Breaking Changes

- The skill is now `demo-video-studio`. Ask for it as `$demo-video-studio` in Codex or `/demo-video-studio` in Claude Code.
- The repository moved to https://github.com/ShahFaisalGfG/demo-video-studio. GitHub redirects the old address.

Nothing changes for recording definitions, delivery specifications, voice profiles, or the runtime in `~/.demo_video`.

---

## Moving from demo-video

Copies installed as `demo-video` (1.7.0 and earlier) see this release through their usual update check. When you agree to the update, it installs `demo-video-studio` into each agent's skill folder and moves the old `demo-video` folder to `~/.demo_video/backups/<host>/`, so each agent loads one copy. Browsers, models, voice profiles, and caches stay where they are. Run bootstrap from the new folder afterward:

```bash
node ~/.claude/skills/demo-video-studio/scripts/bootstrap.mjs
```

To move by hand, download `demo-video-studio_1.7.1_skill.zip` and run `node demo-video-studio/scripts/install-skill.mjs --host all --force`; it moves any `demo-video` copy it finds the same way.

---

## Changed

- Releases publish `demo-video-studio_<version>_skill.zip` with `skill-manifest.json` and its signature. They also publish `demo-video_<version>_skill.zip` with `release-manifest.json` for copies installed under the former name; both are signed and checked by the release workflow.
- `update-skill.mjs` finds copies under either name and replaces a `demo-video` copy even at the same version, so it moves to the new name.
- Backups keep their timestamps under either name, and each host still keeps only its newest backup.

---

## Requirements

- Node.js 20 or newer
- Python 3.10 or newer for Kokoro, Piper, subtitle alignment, narration verification, OCR, desktop automation, or updates
- Internet access for the first browser and model download, and for update checks
- At least 4 GB of free cache space; more when using local VLMs
- For voice cloning: Python 3.10 to 3.13 and 4 to 8 GB of free space per engine. NeuTTS Air needs a free Hugging Face login to download.
