# Third-party notices

This skill downloads or invokes optional third-party components. They are not bundled in the release archive unless their own files already appear in the skill directory.

| Component | Purpose | License / notice |
|---|---|---|
| Playwright | Browser automation | Apache-2.0 |
| testreel | Cursor animation and video post-processing | MIT |
| FFmpeg static npm build | Media encoding and inspection | GPL-3.0-or-later in the currently tested package |
| Kokoro-82M v1.0 model and voices | Default speech synthesis | Apache-2.0 |
| kokoro-onnx | Kokoro ONNX runtime wrapper | MIT |
| espeak-ng (through espeakng-loader and phonemizer) | Phonemization for Kokoro | GPL-3.0 (espeak-ng); phonemizer GPL-3.0 |
| soundfile | Writing narration WAV files | BSD-3-Clause |
| Piper maintained fork | Second speech synthesis engine | GPL-3.0; individual voice-data licenses vary |
| faster-whisper | Speech alignment, voice scoring, and narration verification | MIT |
| Whisper model weights | Optional speech recognition | Review selected model card |
| RapidOCR / ONNX Runtime | OCR evidence | Apache-2.0 / MIT components; review package notices |
| PyAutoGUI | Native desktop automation | BSD-3-Clause |
| OpenCV (headless) and NumPy | Image matching and desktop deglitching | Apache-2.0 / BSD-3-Clause |
| Qwen3-VL model weights | Optional semantic evidence | Apache-2.0 for the recommended 2B and 4B repositories |
| TinyTTS | Emergency local narration fallback | Apache-2.0 |
| Qwen3-TTS 0.6B Base (`qwen-tts` package and weights) | Optional voice cloning, GPU path | Apache-2.0 |
| NeuTTS Air and NeuCodec (`neutts` package and weights) | Optional voice cloning, CPU path | Apache-2.0; gated download that needs a Hugging Face login |
| llama-cpp-python | Runs NeuTTS Air's GGUF model on the CPU | MIT |
| XTTS-v2 (`coqui-tts` package) | Optional voice-cloning fallback | Code MPL-2.0; weights under the Coqui Public Model License, non-commercial use only |
| OmniVoice | Optional voice-cloning fallback | Code Apache-2.0; weights CC BY-NC 4.0, non-commercial use only |
| WavLM Base Plus SV (`microsoft/wavlm-base-plus-sv`) | Speaker similarity for voice profiles and cloned clips | Review the model card |
| Resemble Perth (`resemble-perth`) | Watermark on cloned narration | MIT |
| PyTorch, Transformers, Hugging Face Hub | Runtime for the cloning engines | BSD-3-Clause / Apache-2.0 / Apache-2.0 |

Before distributing client deliverables, review the model card for every selected voice and model. A tool license and its generated media license are separate questions. XTTS-v2 and OmniVoice weights forbid commercial use of what they generate; the skill warns every time they run.
