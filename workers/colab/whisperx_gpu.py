#!/usr/bin/env python3
"""
CutRig Remote Colab GPU Worker: Fast Word-Aligned Transcription (faster-whisper on CUDA).

Runs inside an ephemeral Google Colab GPU VM provisioned by `workers/colab-worker.mjs`.
Uses lightweight `faster-whisper` (~6s install on Colab vs ~90s for full whisperx+pyannote)
with native `word_timestamps=True` and Silero VAD on NVIDIA CUDA float16.

Expects:
  - `/content/audio.mp3` (tiny 16 kHz mono audio extracted locally by CutRig)
  - Env vars:
      WHISPER_MODEL  (default: "large-v3-turbo" or "large-v3")
      INPUT_AUDIO    (default: "/content/audio.mp3")
      OUTPUT_JSON    (default: "/content/words.json")

Outputs `/content/words.json` matching CutRig's exact word-timestamp schema.
"""

import json
import os
import subprocess
import sys
from pathlib import Path


def emit(stage: str, progress: float):
    print(json.dumps({"stage": stage, "progress": round(progress, 3)}), flush=True)


def ensure_faster_whisper():
    import ctypes
    import glob
    import site

    def preload_cu12_libs():
        # Preload CUDA 12 cublas/cudnn shared libraries globally so ctranslate2 finds them
        # even on Colab images whose system CUDA toolkit is CUDA 13+.
        search_roots = list(site.getsitepackages()) + ["/usr/local/lib", "/usr/lib/x86_64-linux-gnu"]
        patterns = [
            "nvidia/cublas/lib/libcublasLt.so.12*",
            "nvidia/cublas/lib/libcublas.so.12*",
            "nvidia/cudnn/lib/libcudnn_ops.so.9*",
            "nvidia/cudnn/lib/libcudnn_cnn.so.9*",
            "nvidia/cudnn/lib/libcudnn.so.9*",
        ]
        loaded_cublas = False
        for root in search_roots:
            for pat in patterns:
                for lib_path in sorted(glob.glob(os.path.join(root, pat))):
                    if not os.path.isfile(lib_path):
                        continue
                    try:
                        ctypes.CDLL(lib_path, mode=ctypes.RTLD_GLOBAL)
                        if "libcublas.so.12" in os.path.basename(lib_path):
                            loaded_cublas = True
                    except OSError:
                        pass
        return loaded_cublas

    need_pkgs = []
    try:
        import faster_whisper  # noqa: F401
    except ImportError:
        need_pkgs.append("faster-whisper==1.2.1")

    if not preload_cu12_libs():
        need_pkgs.extend([
            "nvidia-cublas-cu12==12.9.3.13",
            "nvidia-cudnn-cu12==9.29.0.40",
        ])

    if need_pkgs:
        emit("colab_installing_faster_whisper", 0.34)
        has_uv = subprocess.run(["which", "uv"], capture_output=True).returncode == 0
        if has_uv:
            cmd = ["uv", "pip", "install", "--system", "-q", *need_pkgs]
        else:
            cmd = [sys.executable, "-m", "pip", "install", "-q", *need_pkgs]
        subprocess.run(cmd, check=True)
        preload_cu12_libs()


def normalize_words(raw_words):
    words = []
    for idx, w in enumerate(raw_words):
        text = str(w.get("text", "")).strip()
        if not text:
            continue
        ws_ms = max(0, int(w["startMs"]))
        we_ms = max(ws_ms + 70, int(w["endMs"]))
        words.append({
            "id": f"w_{len(words)}",
            "text": text,
            "startMs": ws_ms,
            "endMs": we_ms,
            "emphasized": False,
        })

    # Normalize monotonic timings and close micro-gaps <= 110ms
    for i in range(1, len(words)):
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
    input_audio = os.environ.get("INPUT_AUDIO", "/content/audio.mp3")
    output_json = os.environ.get("OUTPUT_JSON", "/content/words.json")
    model_name = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
    raw_lang = os.environ.get("CUTRIG_LANGUAGE", "en").strip()
    lang_arg = "en" if model_name.endswith(".en") else (None if (not raw_lang or raw_lang.lower() == "auto") else raw_lang)

    if not os.path.isfile(input_audio):
        raise FileNotFoundError(f"Uploaded audio file missing: {input_audio}")

    ensure_faster_whisper()

    import numpy as np
    import torch
    from faster_whisper import WhisperModel

    has_cuda = torch.cuda.is_available()
    device = "cuda" if has_cuda else "cpu"
    compute_type = "float16" if has_cuda else "int8"
    gpu_name = torch.cuda.get_device_name(0) if has_cuda else "CPU"

    # Decode via ffmpeg directly into a 16 kHz mono float32 numpy array so we never
    # depend on PyAV API differences across Colab Python images.
    pcm_bytes = subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", input_audio,
        "-f", "f32le", "-ac", "1", "-ar", "16000", "pipe:1",
    ])
    audio_np = np.frombuffer(pcm_bytes, dtype=np.float32)

    emit(f"colab_loading_{model_name}_{device}", 0.45)
    model = WhisperModel(model_name, device=device, compute_type=compute_type)

    emit("colab_transcribing_gpu", 0.58)
    segments_gen, info = model.transcribe(
        audio_np,
        language=lang_arg,
        beam_size=5,
        vad_filter=True,
        word_timestamps=True,
    )
    total_dur = float(getattr(info, "duration", 0.0) or 0.0)

    raw_words = []
    last_emit_pct = 0.58
    for seg in segments_gen:
        seg_words = getattr(seg, "words", None) or []
        if seg_words:
            for w in seg_words:
                text = str(getattr(w, "word", "")).strip()
                if not text:
                    continue
                ws_ms = int(round(float(getattr(w, "start", seg.start)) * 1000))
                we_ms = int(round(float(getattr(w, "end", seg.end)) * 1000))
                raw_words.append({"text": text, "startMs": ws_ms, "endMs": we_ms})
        else:
            tokens = str(getattr(seg, "text", "")).strip().split()
            if tokens:
                seg_start_ms = int(round(float(seg.start) * 1000))
                seg_end_ms = int(round(float(seg.end) * 1000))
                span = max(200, seg_end_ms - seg_start_ms)
                total_chars = sum(max(1, len(t)) for t in tokens)
                cursor = float(seg_start_ms)
                for i, tok in enumerate(tokens):
                    share = span * (max(1, len(tok)) / total_chars)
                    w_start = int(round(cursor))
                    w_end = seg_end_ms if i == len(tokens) - 1 else max(w_start + 70, int(round(cursor + share)))
                    cursor += share
                    raw_words.append({"text": tok, "startMs": w_start, "endMs": w_end})

        if total_dur > 0:
            pct = 0.58 + min(0.28, (float(seg.end) / total_dur) * 0.28)
            if pct - last_emit_pct >= 0.05:
                last_emit_pct = pct
                emit("colab_transcribing_gpu", pct)

    words = normalize_words(raw_words)
    payload = {
        "engine": "colab",
        "device": device,
        "gpuName": gpu_name,
        "model": model_name,
        "words": words,
    }
    Path(output_json).parent.mkdir(parents=True, exist_ok=True)
    Path(output_json).write_text(json.dumps(payload, indent=2), encoding="utf-8")
    emit("colab_whisperx_done", 0.88)


if __name__ == "__main__":
    main()
