"""Voice-cloning worker: load one engine and one voice profile, then speak narration lines over JSON lines.

Modes:
  serve <engine> <device> <profile_dir> <models_dir>   JSON-lines server, like kokoro-worker.py
  embed <models_dir> <file>...                         print speaker embeddings and pairwise similarity as JSON

Every take is checked before it is accepted: a take much longer than its text needs (a cloning model that runs on
or babbles) is retaken at a lower temperature, and a take whose voice drifts from the profile is retaken too. The
best take is kept and its similarity reported. Engines without their own watermark get Resemble's Perth
watermark, so cloned narration stays machine-detectable as synthetic.
"""
import io
import json
import os
import sys
import time

import numpy as np
import soundfile

SPEAKER_REPO = ("microsoft/wavlm-base-plus-sv", "feb593a6c23c1cc3d9510425c29b0a14d2b07b1e")
REPOS = {
    "qwen3-tts": [("Qwen/Qwen3-TTS-12Hz-0.6B-Base", "5d83992436eae1d760afd27aff78a71d676296fc")],
    "neutts-air": [("neuphonic/neutts-air-q4-gguf", "0f54a5513ee49708713e49c5122c274df2737047"),
                   ("neuphonic/neucodec", "a940021324df13a07f44185f0a17c6dac3698179")],
    "xtts": [("coqui/XTTS-v2", "6c2b0d75eae4b7047358e3b6bd9325f857d43f77")],
    "omnivoice": [("k2-fsa/OmniVoice", "c5fdb5ccb189668d56333f77ba2629f4cd7535f4")],
}
# Seconds of speech per character, from CC-Gen's dubbing guard; a take past 1.8x this plus half a second ran on.
SECONDS_PER_CHAR = 0.09
TEMPERATURES = (None, 0.5, 0.3)
# Qwen3-TTS names its languages in English.
QWEN_LANGUAGES = {"en": "English", "zh": "Chinese", "ja": "Japanese", "ko": "Korean", "de": "German", "fr": "French",
                  "ru": "Russian", "pt": "Portuguese", "es": "Spanish", "it": "Italian"}


def answer(reply: dict) -> None:
    """Write one JSON reply line; stdout carries nothing else."""
    sys.stdout.write(json.dumps(reply) + "\n")
    sys.stdout.flush()


def log(message: str) -> None:
    """Progress for the user goes to stderr, which the caller shows."""
    print(f"[clone] {message}", file=sys.stderr, flush=True)


# Files each engine reads; NeuCodec also ships a duplicate PyTorch checkpoint that would add 1.2 GB.
ALLOW = {"neuphonic/neutts-air-q4-gguf": ["*.gguf", "*.json"], "neuphonic/neucodec": ["*.json", "model.safetensors"],
         "coqui/XTTS-v2": ["config.json", "model.pth", "vocab.json"],
         "k2-fsa/OmniVoice": ["*.json", "*.safetensors", "*.jinja", "audio_tokenizer/*"]}


def fetch(repo: str, revision: str, models_dir: str) -> str:
    """Download a pinned model snapshot once into its own folder; a gated repository explains how to get access.

    Files go straight into the folder (no Hugging Face cache symlinks, which Windows refuses without Developer
    Mode), and a marker records a finished download so later runs skip the network entirely."""
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import GatedRepoError, RepositoryNotFoundError
    folder = os.path.join(models_dir, repo.replace("/", "--"), revision[:12])
    marker = os.path.join(folder, ".complete")
    if os.path.exists(marker):
        return folder
    log(f"downloading {repo} (one time) ...")
    try:
        snapshot_download(repo_id=repo, revision=revision, local_dir=folder, allow_patterns=ALLOW.get(repo))
    except (GatedRepoError, RepositoryNotFoundError) as error:
        raise RuntimeError(f"{repo} needs a free Hugging Face account: run `hf auth login`, accept the terms at "
                           f"https://huggingface.co/{repo}, then retry. ({type(error).__name__})") from error
    with open(marker, "w", encoding="utf-8") as handle:
        handle.write(revision)
    return folder


class Speaker:
    """WavLM x-vectors, the speaker check CC-Gen uses: cosine similarity near 0.86 or more means the same voice."""

    def __init__(self, models_dir: str) -> None:
        import torch
        from transformers import AutoFeatureExtractor, WavLMForXVector
        folder = fetch(*SPEAKER_REPO, models_dir)
        self.torch = torch
        self.extractor = AutoFeatureExtractor.from_pretrained(folder)
        self.model = WavLMForXVector.from_pretrained(folder).eval()

    def embed(self, audio: np.ndarray, rate: int) -> np.ndarray:
        """Unit-length speaker vector of one clip."""
        import librosa
        if rate != 16000:
            audio = librosa.resample(audio.astype(np.float32), orig_sr=rate, target_sr=16000)
        inputs = self.extractor(audio, sampling_rate=16000, return_tensors="pt")
        with self.torch.inference_mode():
            vector = self.model(**inputs).embeddings[0].numpy()
        return vector / (np.linalg.norm(vector) or 1.0)


def to_numpy(audio) -> np.ndarray:
    """Mono float32 samples from a NumPy array or a tensor on any device."""
    if hasattr(audio, "detach"):
        audio = audio.detach().float().cpu().numpy()
    return np.asarray(audio, dtype=np.float32).reshape(-1)


def load_audio(path: str) -> tuple[np.ndarray, int]:
    """Mono float audio and its sample rate."""
    audio, rate = soundfile.read(path, dtype="float32", always_2d=True)
    return audio.mean(axis=1), rate


def pick_device(requested: str) -> str:
    """cuda for a GPU that can hold the engine, else cpu; "auto" times a weak GPU against the CPU on first use."""
    import torch
    if requested == "cpu" or not torch.cuda.is_available():
        return "cpu"
    if requested == "gpu":
        return "cuda"
    free, total = torch.cuda.mem_get_info()
    major, _ = torch.cuda.get_device_capability()
    if total >= 8 * 1024 ** 3 and major >= 7 and free >= 4 * 1024 ** 3:
        return "cuda"
    return "probe"


class Engine:
    """One cloning engine bound to one reference voice."""

    def __init__(self, name: str, device: str, profile_dir: str, models_dir: str) -> None:
        self.name = name
        self.device = device
        self.profile_dir = profile_dir
        self.models_dir = models_dir
        with open(os.path.join(profile_dir, "profile.json"), encoding="utf-8") as handle:
            self.profile = json.load(handle)
        self.reference = os.path.join(profile_dir, "reference.wav")
        self.transcript = self.profile["reference"]["transcript"]
        self.cache = os.path.join(profile_dir, "engines", name)
        os.makedirs(self.cache, exist_ok=True)
        self.watermark_inside = name == "neutts-air"
        getattr(self, f"_load_{name.replace('-', '_')}")()

    def _load_qwen3_tts(self) -> None:
        import torch
        from qwen_tts import Qwen3TTSModel
        folder = fetch(*REPOS["qwen3-tts"][0], self.models_dir)
        cuda = self.device == "cuda"
        self.model = Qwen3TTSModel.from_pretrained(folder, device_map="cuda:0" if cuda else "cpu",
                                                   dtype=torch.bfloat16 if cuda else torch.float32)
        cached = os.path.join(self.cache, "prompt.pt")
        if os.path.exists(cached):
            self.prompt = torch.load(cached, weights_only=False)
        else:
            self.prompt = self.model.create_voice_clone_prompt(ref_audio=self.reference, ref_text=self.transcript)
            torch.save(self.prompt, cached)

    def _load_neutts_air(self) -> None:
        import torch
        from neucodec import NeuCodec
        from neutts import NeuTTS

        class PinnedCodecNeuTTS(NeuTTS):
            """NeuTTS that loads NeuCodec from the pinned local snapshot; its own loader accepts only repository names."""

            def _load_codec(self, codec_repo, codec_device):
                self.codec = NeuCodec.from_pretrained(codec_repo)
                self.codec.eval().to(torch.device(codec_device))
                self._is_onnx_codec = False

        backbone = fetch(*REPOS["neutts-air"][0], self.models_dir)
        codec = fetch(*REPOS["neutts-air"][1], self.models_dir)
        gguf = next(os.path.join(backbone, name) for name in os.listdir(backbone) if name.endswith(".gguf"))
        self.model = PinnedCodecNeuTTS(backbone_repo=gguf, backbone_device="gpu" if self.device == "cuda" else "cpu",
                                       codec_repo=codec, codec_device=self.device, language="en-us")
        # NeuTTS watermarks inside infer(); a profile created with --no-watermark turns that off too.
        if not self.profile.get("watermark", True):
            self.model.watermarker = None
        cached = os.path.join(self.cache, "ref_codes.npy")
        if os.path.exists(cached):
            self.codes = np.load(cached)
        else:
            codes = self.model.encode_reference(self.reference)
            self.codes = codes.cpu().numpy() if hasattr(codes, "cpu") else np.asarray(codes)
            np.save(cached, self.codes)

    def _load_xtts(self) -> None:
        import torch
        from TTS.tts.configs.xtts_config import XttsConfig
        from TTS.tts.models.xtts import Xtts
        folder = fetch(*REPOS["xtts"][0], self.models_dir)
        config = XttsConfig()
        config.load_json(os.path.join(folder, "config.json"))
        self.model = Xtts.init_from_config(config)
        self.model.load_checkpoint(config, checkpoint_dir=folder, eval=True)
        self.model.to(self.device)
        cached = os.path.join(self.cache, "conditioning.pt")
        if os.path.exists(cached):
            self.latent, self.embedding = torch.load(cached, weights_only=False)
        else:
            self.latent, self.embedding = self.model.get_conditioning_latents(audio_path=[self.reference])
            torch.save((self.latent, self.embedding), cached)

    def _load_omnivoice(self) -> None:
        import torch
        from omnivoice import OmniVoice
        folder = fetch(*REPOS["omnivoice"][0], self.models_dir)
        self.model = OmniVoice.from_pretrained(folder, dtype=torch.float16 if self.device == "cuda" else torch.float32)
        self.model.to(self.device)
        audio, rate = load_audio(self.reference)
        self.prompt = self.model.create_voice_clone_prompt((torch.from_numpy(audio), rate), ref_text=self.transcript)

    def speak(self, text: str, temperature: float | None, language: str | None = None) -> tuple[np.ndarray, int]:
        """One take of the text in the profile's voice; language is a code such as en, or None to let the engine decide."""
        # Unpunctuated endings make cloning models run on, so every line ends with a stop (from CC-Gen's XTTS engine).
        text = text if text.rstrip()[-1:] in ".!?" else text.rstrip() + "."
        if self.name == "qwen3-tts":
            options: dict[str, float | str] = {"temperature": temperature} if temperature else {}
            if language:
                options["language"] = QWEN_LANGUAGES.get(language, language)
            wavs, rate = self.model.generate_voice_clone(text=text, voice_clone_prompt=self.prompt, **options)
            return to_numpy(wavs[0]), int(rate)
        if self.name == "neutts-air":
            audio = self.model.infer(text, self.codes, self.transcript, temperature=temperature or 1.0)
            return to_numpy(audio), 24000
        if self.name == "xtts":
            result = self.model.inference(text, language or "en", self.latent, self.embedding,
                                          temperature=temperature or 0.75, enable_text_splitting=False)
            return to_numpy(result["wav"]), 24000
        audio = self.model.generate(text=text, language=language, voice_clone_prompt=self.prompt)
        return to_numpy(audio[0] if isinstance(audio, list) else audio), int(self.model.sampling_rate)


def watermark(audio: np.ndarray, rate: int) -> np.ndarray:
    """Apply Resemble's Perth watermark, which survives compression and marks the audio as synthetic."""
    import perth
    return np.asarray(perth.PerthImplicitWatermarker().apply_watermark(audio, sample_rate=rate), dtype=np.float32)


def serve(name: str, requested_device: str, profile_dir: str, models_dir: str) -> None:
    """Load the engine and the speaker check, report readiness and speed, then answer synthesis requests."""
    device = pick_device(requested_device)
    probe_text = "This short sentence measures how fast this computer speaks in your voice."

    def timed(candidate: str) -> tuple[Engine, float]:
        """Load the engine on a device and measure seconds of work per second of speech on the probe sentence."""
        loaded = Engine(name, candidate, profile_dir, models_dir)
        started = time.perf_counter()
        audio, rate = loaded.speak(probe_text, None)
        return loaded, (time.perf_counter() - started) / max(len(audio) / rate, 0.1)

    if device == "probe":
        # A small GPU can lose to the CPU, so both are timed and the faster one is kept loaded.
        gpu_engine, gpu_rtf = timed("cuda")
        cpu_engine, cpu_rtf = timed("cpu")
        log(f"measured cuda {gpu_rtf:.2f} and cpu {cpu_rtf:.2f} seconds per second of speech")
        (engine, rtf, device), slower = ((gpu_engine, gpu_rtf, "cuda"), cpu_engine) if gpu_rtf <= cpu_rtf \
            else ((cpu_engine, cpu_rtf, "cpu"), gpu_engine)
        del slower
    else:
        engine, rtf = timed(device)
    speaker = Speaker(models_dir)
    reference = np.asarray(engine.profile["embedding"], dtype=np.float32)
    floor = float(engine.profile["floor"])
    answer({"ready": True, "device": device, "rtf": round(rtf, 3), "floor": floor})
    marked = engine.profile.get("watermark", True)
    for line in sys.stdin:
        if not line.strip():
            continue
        request: dict = {}
        try:
            request = json.loads(line)
            text = request["text"]
            expected = max(0.8, SECONDS_PER_CHAR * len(text))
            best = None
            for attempt, temperature in enumerate(TEMPERATURES):
                audio, rate = engine.speak(text, temperature, request.get("language"))
                seconds = len(audio) / rate
                similarity = float(np.dot(speaker.embed(audio, rate), reference))
                ran_on = seconds > 1.8 * expected + 0.5
                score = (not ran_on, similarity >= floor, similarity)
                if best is None or score > best[0]:
                    best = (score, audio, rate, seconds, similarity, attempt + 1, ran_on)
                if not ran_on and similarity >= floor:
                    break
            assert best is not None  # TEMPERATURES always yields at least one take
            _, audio, rate, seconds, similarity, takes, ran_on = best
            if marked and not engine.watermark_inside:
                audio = watermark(audio, rate)
            soundfile.write(request["output"], audio, rate, subtype="PCM_16")
            answer({"id": request["id"], "ok": True, "seconds": seconds, "similarity": round(similarity, 3),
                    "takes": takes, "ranOn": ran_on, "belowFloor": similarity < floor})
        except (KeyError, TypeError, IndexError, ValueError, RuntimeError, OSError) as error:
            answer({"id": request.get("id"), "ok": False, "error": f"{type(error).__name__}: {error}"})


def embed(models_dir: str, files: list[str]) -> None:
    """Print each file's speaker vector and the similarity of every pair."""
    speaker = Speaker(models_dir)
    vectors = [speaker.embed(*load_audio(file)) for file in files]
    similarity = [[round(float(np.dot(left, right)), 4) for right in vectors] for left in vectors]
    answer({"embeddings": [vector.round(6).tolist() for vector in vectors], "similarity": similarity})


def main() -> None:
    """Dispatch the mode named on the command line."""
    for stream in (sys.stdin, sys.stdout):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    mode = sys.argv[1]
    if mode == "serve":
        serve(*sys.argv[2:6])
    elif mode == "embed":
        embed(sys.argv[2], sys.argv[3:])
    else:
        raise SystemExit(f"unknown mode {mode!r}")


if __name__ == "__main__":
    main()
