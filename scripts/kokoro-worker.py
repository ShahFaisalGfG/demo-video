"""Serve Kokoro narration over JSON lines: load the model once, then write one WAV clip per request."""
import difflib
import io
import json
import sys

import soundfile
from kokoro_onnx import Kokoro

# Phonemes that end or join words without being spoken sounds of their own.
MARKS = set(" ,.;:!?\u2014\u2026\"'()")
# Stress marks move between words when espeak-ng phonemizes in context, so matching ignores them.
STRESS = set("\u02c8\u02cc")


def answer(reply: dict) -> None:
    """Write one JSON reply line; stdout carries nothing else."""
    sys.stdout.write(json.dumps(reply) + "\n")
    sys.stdout.flush()


def token_words(kokoro: Kokoro, text: str, lang: str, timings: list) -> list[dict] | None:
    """Time each whitespace token of the text from the phoneme timings, or None when they cannot be matched.

    espeak-ng phonemizes words in context: it can merge "That's it" into one word or spell "2026" as four, so
    tokens are matched to the timed phonemes character by character (stress marks aside) rather than by count."""
    timed = [timing for timing in timings if timing.phoneme not in MARKS and timing.phoneme not in STRESS]
    if not timed:
        return None
    tokens = text.split()
    spellings = ["".join(char for char in kokoro.tokenizer.phonemize(token, lang) if char not in MARKS and char not in STRESS)
                 for token in tokens]
    owners = [index for index, spelling in enumerate(spellings) for _ in spelling]
    sequence = "".join(timing.phoneme for timing in timed)
    matcher = difflib.SequenceMatcher(None, "".join(spellings), sequence, autojunk=False)
    if matcher.ratio() < 0.6:
        return None
    spans: dict[int, list[int]] = {}
    for left, right, size in matcher.get_matching_blocks():
        for offset in range(size):
            span = spans.setdefault(owners[left + offset], [right + offset, right + offset])
            span[1] = right + offset
    words, previous_end = [], timed[0].start
    for index, token in enumerate(tokens):
        if index in spans:
            start = max(timed[spans[index][0]].start, words[-1]["start"] if words else 0.0)
            end = max(timed[spans[index][1]].end, start)
        else:
            start = end = previous_end
        words.append({"text": token, "start": round(start, 3), "end": round(end, 3)})
        previous_end = end
    return words


def main() -> None:
    """Read requests with id, text, output, voice, speed, and lang until stdin closes."""
    for stream in (sys.stdin, sys.stdout):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    model, voices = sys.argv[1], sys.argv[2]
    kokoro = Kokoro(model, voices)
    known = set(kokoro.get_voices())
    answer({"ready": True, "voices": sorted(known), "timed": bool(getattr(kokoro, "has_timings", False))})
    for line in sys.stdin:
        if not line.strip():
            continue
        request: dict = {}
        try:
            request = json.loads(line)
            if request["voice"] not in known:
                raise ValueError(f"unknown Kokoro voice {request['voice']!r}")
            samples, rate, timings = kokoro.create_timed(request["text"], voice=request["voice"],
                                                         speed=float(request["speed"]), lang=request["lang"])
            soundfile.write(request["output"], samples, rate, subtype="PCM_16")
            words = token_words(kokoro, request["text"], request["lang"], timings) if timings else None
            answer({"id": request["id"], "ok": True, "seconds": len(samples) / rate, "words": words})
        except (KeyError, TypeError, IndexError, ValueError, RuntimeError, OSError) as error:
            answer({"id": request.get("id"), "ok": False, "error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    main()
