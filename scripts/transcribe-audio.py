"""Transcribe one audio file with faster-whisper and print the text and timed words as JSON."""
import argparse
import io
import json
import sys

from faster_whisper import WhisperModel


def main() -> None:
    """Transcribe the file named on the command line in the given language."""
    parser = argparse.ArgumentParser()
    parser.add_argument("audio")
    parser.add_argument("--model", default="large-v3-turbo")
    parser.add_argument("--language", default="en")
    args = parser.parse_args()
    if isinstance(sys.stdout, io.TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8")
    model = WhisperModel(args.model, device="cpu", compute_type="int8")
    segments, info = model.transcribe(args.audio, language=args.language, word_timestamps=True, beam_size=5,
                                      condition_on_previous_text=False, vad_filter=True)
    words = [{"text": word.word.strip(), "start": round(word.start, 3), "end": round(word.end, 3),
              "probability": round(word.probability, 3)}
             for segment in segments for word in segment.words or [] if word.word.strip()]
    print(json.dumps({"text": " ".join(word["text"] for word in words), "duration": round(info.duration, 3),
                      "words": words}))


if __name__ == "__main__":
    main()
