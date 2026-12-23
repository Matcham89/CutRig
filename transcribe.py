#!/usr/bin/env python3
"""
Local word-aligned transcriber + silence detector for CutRig.
Uses WhisperX on CPU int8 (Apple Silicon / x86_64 compatible) and FFmpeg silencedetect.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def detect_silences_and_speech(video_path: str, duration_ms: int, min_silence_s: float = 0.55, noise_db: str = "-34dB", pad_ms: int = 130):
    """Uses FFmpeg silencedetect to compute voiced speech ranges for Auto-Cut Silences."""
    cmd = [
        "ffmpeg", "-hide_banner", "-nostats",
        "-i", video_path,
        "-vn", "-af", f"silencedetect=noise={noise_db}:d={min_silence_s}",
        "-f", "null", "-"
    ]
    proc = subprocess.run(cmd, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)
    silences = []
    cur_start = None
    for line in proc.stderr.splitlines():
        m_start = re.search(r"silence_start:\s*([0-9.]+)", line)
        if m_start:
            cur_start = int(round(float(m_start.group(1)) * 1000))
        m_end = re.search(r"silence_end:\s*([0-9.]+)", line)
        if m_end and cur_start is not None:
            end_ms = int(round(float(m_end.group(1)) * 1000))
            if end_ms > cur_start:
                silences.append((cur_start, end_ms))
            cur_start = None
    if cur_start is not None and duration_ms > cur_start:
        silences.append((cur_start, duration_ms))

    if not silences:
        return [{"startMs": 0, "endMs": duration_ms}]

    # Invert silences into padded speech ranges
    speech = []
    cursor = 0
    for s_start, s_end in silences:
        seg_start = max(0, cursor - pad_ms) if speech else max(0, cursor)
        seg_end = min(duration_ms, s_start + pad_ms)
        if seg_end - seg_start >= 180:
            if speech and seg_start <= speech[-1]["endMs"] + 250:
                speech[-1]["endMs"] = max(speech[-1]["endMs"], seg_end)
            else:
                speech.append({"startMs": seg_start, "endMs": seg_end})
        cursor = s_end

    if cursor < duration_ms:
        seg_start = max(0, cursor - pad_ms)
        if duration_ms - seg_start >= 180:
            if speech and seg_start <= speech[-1]["endMs"] + 250:
                speech[-1]["endMs"] = duration_ms
            else:
                speech.append({"startMs": seg_start, "endMs": duration_ms})

    if not speech:
        return [{"startMs": 0, "endMs": duration_ms}]

    kept_total = sum(r["endMs"] - r["startMs"] for r in speech)
    if duration_ms - kept_total < 400:
        return [{"startMs": 0, "endMs": duration_ms}]
    return speech


def probe_duration_ms(video_path: str) -> int:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        video_path,
    ]
    out = subprocess.check_output(cmd, text=True).strip()
    return max(0, int(round(float(out) * 1000)))


def extract_wav_16k(video_path: str, wav_path: str):
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-i", video_path,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        wav_path,
    ]
    subprocess.run(cmd, check=True)


def run_whisperx(wav_path: str, model_name: str = "base.en", language: str = "en"):
    import whisperx

    device = "cpu"
    compute_type = "int8"
    lang_arg = None if (not language or language.lower() == "auto" or model_name.endswith(".en")) else language
    if model_name.endswith(".en"):
        lang_arg = "en"

    print(json.dumps({"stage": "loading_model", "progress": 0.15}), flush=True)
    model = whisperx.load_model(model_name, device, compute_type=compute_type, language=lang_arg)

    print(json.dumps({"stage": "transcribing", "progress": 0.35}), flush=True)
    audio = whisperx.load_audio(wav_path)
    tx_kwargs = {"batch_size": 8}
    if lang_arg:
        tx_kwargs["language"] = lang_arg
    result = model.transcribe(audio, **tx_kwargs)
    align_lang = result.get("language") or lang_arg or "en"

    print(json.dumps({"stage": "aligning", "progress": 0.72}), flush=True)
    try:
        model_a, metadata = whisperx.load_align_model(language_code=align_lang, device=device)
        result = whisperx.align(
            result["segments"], model_a, metadata, audio, device,
            return_char_alignments=False,
        )
    except Exception as exc:
        print(f"Alignment fallback (using segment interpolation): {exc}", file=sys.stderr, flush=True)

    words = []
    word_idx = 0
    for seg in result.get("segments", []):
        seg_start_ms = int(round(float(seg.get("start", 0.0)) * 1000))
        seg_end_ms = int(round(float(seg.get("end", seg_start_ms / 1000.0 + 0.5)) * 1000))
        seg_words = seg.get("words") or []

        if seg_words:
            # Fill any missing word timestamps smoothly from neighbors
            for i, w in enumerate(seg_words):
                text = str(w.get("word", "")).strip()
                if not text:
                    continue
                ws = w.get("start")
                we = w.get("end")
                if ws is None:
                    prev_end = words[-1]["endMs"] if words else seg_start_ms
                    ws_ms = prev_end
                else:
                    ws_ms = int(round(float(ws) * 1000))
                if we is None:
                    we_ms = min(seg_end_ms, ws_ms + 220)
                else:
                    we_ms = int(round(float(we) * 1000))
                we_ms = max(we_ms, ws_ms + 70)
                words.append({
                    "id": f"w_{word_idx}",
                    "text": text,
                    "startMs": max(0, ws_ms),
                    "endMs": max(ws_ms + 70, we_ms),
                    "emphasized": False,
                })
                word_idx += 1
        else:
            raw_tokens = str(seg.get("text", "")).strip().split()
            if not raw_tokens:
                continue
            span = max(200, seg_end_ms - seg_start_ms)
            total_chars = sum(max(1, len(t)) for t in raw_tokens)
            cursor = float(seg_start_ms)
            for idx, tok in enumerate(raw_tokens):
                share = span * (max(1, len(tok)) / total_chars)
                w_start = int(round(cursor))
                w_end = seg_end_ms if idx == len(raw_tokens) - 1 else max(w_start + 70, int(round(cursor + share)))
                cursor += share
                words.append({
                    "id": f"w_{word_idx}",
                    "text": tok,
                    "startMs": max(0, w_start),
                    "endMs": w_end,
                    "emphasized": False,
                })
                word_idx += 1

    # Normalize monotonic timings and close micro-gaps <= 110ms
    for i in range(len(words)):
        if i > 0:
            prev = words[i - 1]
            cur = words[i]
            if cur["startMs"] < prev["startMs"]:
                cur["startMs"] = prev["startMs"]
            if cur["startMs"] > prev["endMs"] and (cur["startMs"] - prev["endMs"]) <= 110:
                prev["endMs"] = cur["startMs"]
            elif cur["startMs"] < prev["endMs"]:
                mid = max(prev["startMs"] + 50, (prev["endMs"] + cur["startMs"]) // 2)
                prev["endMs"] = mid
                cur["startMs"] = mid
            if cur["endMs"] <= cur["startMs"] + 50:
                cur["endMs"] = cur["startMs"] + 160

    return words


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--language", default=os.environ.get("CUTRIG_LANGUAGE", "en"))
    args = parser.parse_args()

    duration_ms = probe_duration_ms(args.input)
    print(json.dumps({"stage": "extracting_audio", "progress": 0.08}), flush=True)
    speech_ranges = detect_silences_and_speech(args.input, duration_ms)

    with tempfile.TemporaryDirectory(prefix="cutrig_wx_") as tmpdir:
        wav_path = os.path.join(tmpdir, "audio16k.wav")
        extract_wav_16k(args.input, wav_path)
        words = run_whisperx(wav_path, model_name=args.model, language=args.language)

    payload = {
        "durationMs": duration_ms,
        "model": args.model,
        "words": words,
        "speechRanges": speech_ranges,
    }
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(json.dumps({"stage": "done", "progress": 1.0, "wordCount": len(words)}), flush=True)


if __name__ == "__main__":
    main()
