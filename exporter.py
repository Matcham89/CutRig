#!/usr/bin/env python3
"""
Apple Silicon hardware-accelerated (VideoToolbox) FFmpeg exporter for CutRig.
Handles:
  - Coalesced multi-segment cuts & front/back trims (seamless audio+video concat)
  - Aspect ratio crop (16:9, 9:16, 4:5, 1:1, Original) + video zoom & pan reframe
  - Optional DJI Osmo Pocket 3 D-Log M -> Rec.709 color polish (or custom .cube/.3dl LUT)
  - Photo & Video B-Roll overlays (cropped, resized, positioned, rounded corners, opacity, muted B-roll)
  - Pixel-identical transparent PNG caption plates via ffconcat
  - SubRip (.srt) sidecar generation
"""

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path


ASPECT_RATIOS = {
    "9:16": 9.0 / 16.0,
    "16:9": 16.0 / 9.0,
    "4:5": 4.0 / 5.0,
    "1:1": 1.0,
}

OVERLAY_CROP_RATIOS = {
    "original": None,
    "1:1": 1.0,
    "16:9": 16.0 / 9.0,
    "9:16": 9.0 / 16.0,
}


def compute_output_dimensions(src_w: int, src_h: int, aspect: str) -> tuple[int, int]:
    """Preserve native source quality: 1080p -> 1080p, 3K -> 3K, 4K -> 4K."""
    sw = max(2, int(round(src_w / 2.0)) * 2)
    sh = max(2, int(round(src_h / 2.0)) * 2)
    target_ratio = ASPECT_RATIOS.get(aspect)
    if not target_ratio:
        return sw, sh

    src_ratio = sw / float(sh)
    if abs(src_ratio - target_ratio) < 0.015:
        w, h = sw, sh
    elif src_ratio > target_ratio:
        h = sh
        w = sh * target_ratio
        if min(sw, sh) >= 1080 and w < 1080:
            w = 1080.0
            h = 1080.0 / target_ratio
    else:
        w = sw
        h = sw / target_ratio

    return max(2, int(round(w / 2.0)) * 2), max(2, int(round(h / 2.0)) * 2)


def choose_target_bitrate_mbps(out_w: int, out_h: int, src_bitrate_bps: int) -> tuple[int, int]:
    """Scale VideoToolbox bitrate to preserve full 4K/3K/1080p detail."""
    pixels = out_w * out_h
    src_mbps = (src_bitrate_bps / 1_000_000.0) if src_bitrate_bps > 0 else 0.0
    if pixels >= 6_000_000:  # 4K (e.g. 2160x3840 or 3840x2160)
        target = int(round(max(45.0, min(80.0, src_mbps if src_mbps >= 35.0 else 45.0))))
    elif pixels >= 3_200_000:  # 3K / 1440p (e.g. 1728x3072)
        target = int(round(max(28.0, min(55.0, src_mbps if src_mbps >= 24.0 else 28.0))))
    elif pixels >= 1_500_000:  # 1080p (e.g. 1080x1920)
        target = int(round(max(16.0, min(35.0, src_mbps if src_mbps >= 14.0 else 16.0))))
    else:
        target = int(round(max(10.0, min(20.0, src_mbps if src_mbps >= 8.0 else 10.0))))
    maxrate = int(round(target * 1.4))
    return target, maxrate


def probe_video(path: str) -> dict:
    cmd = [
        "ffprobe", "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height,r_frame_rate,bit_rate:stream_tags=rotate:format=duration,bit_rate",
        "-show_entries", "stream_side_data=rotation",
        "-of", "json",
        path,
    ]
    raw = json.loads(subprocess.check_output(cmd, text=True))
    stream = (raw.get("streams") or [{}])[0]
    w = int(stream.get("width") or 1080)
    h = int(stream.get("height") or 1920)
    rot = 0
    tags = stream.get("tags") or {}
    if "rotate" in tags:
        rot = int(round(float(tags["rotate"])))
    for sd in stream.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(round(float(sd["rotation"])))
    if abs(rot) in (90, 270):
        w, h = h, w
    fmt = raw.get("format") or {}
    dur_s = float(fmt.get("duration") or 0.0)
    bit_rate = int(float(stream.get("bit_rate") or fmt.get("bit_rate") or 0))
    has_audio = bool(
        subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "csv=p=0", path],
            text=True,
        ).strip()
    )
    return {
        "width": w,
        "height": h,
        "durationMs": int(round(dur_s * 1000)),
        "bitRate": bit_rate,
        "hasAudio": has_audio,
    }


def coalesce_ranges(ranges: list) -> list:
    cleaned = sorted([r for r in ranges if r["endMs"] > r["startMs"]], key=lambda x: x["startMs"])
    merged = []
    for r in cleaned:
        if merged and r["startMs"] <= merged[-1]["endMs"] + 20:
            merged[-1]["endMs"] = max(merged[-1]["endMs"], r["endMs"])
        else:
            merged.append({"startMs": int(r["startMs"]), "endMs": int(r["endMs"])})
    return merged


def compute_crop_geometry(src_w: int, src_h: int, out_w: int, out_h: int, zoom: float = 1.0, pan_x: float = 0.0, pan_y: float = 0.0) -> dict:
    """
    Computes exact post-scale dimensions and center-anchored crop coordinates.
    Works across cross-aspect reframes (e.g. 16:9 -> 9:16) even at zoom=1.0.
    """
    z = max(1.0, min(2.5, float(zoom)))
    px = max(-0.45, min(0.45, float(pan_x)))
    py = max(-0.45, min(0.45, float(pan_y)))

    target_w = max(out_w, int(round(out_w * z / 2.0)) * 2)
    target_h = max(out_h, int(round(out_h * z / 2.0)) * 2)

    factor = max(target_w / float(max(1, src_w)), target_h / float(max(1, src_h)))
    actual_w = max(out_w, int(round(src_w * factor / 2.0)) * 2)
    actual_h = max(out_h, int(round(src_h * factor / 2.0)) * 2)

    # Positive pan_x shifts the visible image right -> crop window moves left
    max_x = max(0, actual_w - out_w)
    max_y = max(0, actual_h - out_h)
    crop_x = int(round((actual_w - out_w) / 2.0 - px * out_w))
    crop_y = int(round((actual_h - out_h) / 2.0 - py * out_h))
    crop_x = max(0, min(max_x, crop_x))
    crop_y = max(0, min(max_y, crop_y))

    return {
        "actualW": actual_w,
        "actualH": actual_h,
        "cropX": crop_x,
        "cropY": crop_y,
        "zoom": z,
        "panX": px,
        "panY": py,
    }


def build_base_frame_filter(src_w: int, src_h: int, out_w: int, out_h: int, cut_config: dict) -> str:
    """Scale-to-fill (or 1:1 native pass-through), center-crop, zoom/pan reframe, and optional DJI color polish."""
    geom = compute_crop_geometry(
        src_w,
        src_h,
        out_w,
        out_h,
        float(cut_config.get("videoZoom", 1.0)),
        float(cut_config.get("videoPanX", 0.0)),
        float(cut_config.get("videoPanY", 0.0)),
    )
    actual_w = geom["actualW"]
    actual_h = geom["actualH"]
    crop_x = geom["cropX"]
    crop_y = geom["cropY"]

    # Avoid unnecessary resampling when source already matches output 1:1 with no zoom/pan
    if src_w == out_w and src_h == out_h and actual_w == out_w and actual_h == out_h and crop_x == 0 and crop_y == 0:
        parts = ["setsar=1"]
    else:
        parts = [
            f"scale={actual_w}:{actual_h}:flags=lanczos",
            f"crop={out_w}:{out_h}:{crop_x}:{crop_y}",
            "setsar=1",
        ]

    color_mode = str(cut_config.get("colorMode", "normal"))
    lut_path = cut_config.get("lutPath")
    if color_mode == "lut" and lut_path and os.path.isfile(lut_path) and str(lut_path).lower().endswith((".cube", ".3dl")):
        safe_lut = (
            os.path.realpath(str(lut_path))
            .replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace(":", "\\:")
            .replace("[", "\\[")
            .replace("]", "\\]")
            .replace(",", "\\,")
            .replace(";", "\\;")
        )
        parts.append(f"lut3d=file='{safe_lut}'")
    elif color_mode == "dlogm":
        # Clean calibrated Rec.709 punch for DJI Osmo Pocket 3 10-bit D-Log M footage
        parts.append("eq=contrast=1.18:brightness=0.015:saturation=1.24:gamma=0.96")
    elif color_mode == "vivid":
        parts.append("eq=contrast=1.08:saturation=1.14")

    return ",".join(parts)


def build_overlay_filter(input_idx: int, ov: dict, out_w: int, out_h: int, meta: dict) -> tuple[str, str, int, int]:
    """
    Creates the filter chain for one Photo or Video overlay:
    center-crop to target aspect, scale to dest width/height, apply rounded alpha mask + opacity,
    and return (filter_chain, out_label, dest_x, dest_y).
    """
    src_w = max(1, meta["width"])
    src_h = max(1, meta["height"])
    src_aspect = src_w / src_h
    crop_mode = str(ov.get("cropMode", "original")).lower()
    target_aspect = OVERLAY_CROP_RATIOS.get(crop_mode) or src_aspect

    width_frac = max(0.16, min(1.0, float(ov.get("widthFraction", 0.52))))
    dest_w = out_w * width_frac
    dest_h = min(dest_w / target_aspect, out_h * 0.92)
    dest_w = dest_h * target_aspect

    dw = max(2, int(round(dest_w / 2.0)) * 2)
    dh = max(2, int(round(dest_h / 2.0)) * 2)

    cx = out_w * max(0.05, min(0.95, float(ov.get("centerX", 0.5))))
    cy = out_h * max(0.05, min(0.95, float(ov.get("centerY", 0.28))))
    dx = int(round(cx - dw / 2.0))
    dy = int(round(cy - dh / 2.0))

    start_s = max(0.0, float(ov.get("startMs", 0)) / 1000.0)
    end_s = max(start_s + 0.1, float(ov.get("endMs", 1000)) / 1000.0)
    opacity = max(0.15, min(1.0, float(ov.get("opacity", 1.0))))
    corner_frac = max(0.0, min(0.35, float(ov.get("cornerRadiusFraction", 0.08))))
    radius = int(round(min(dw, dh) * corner_frac))

    chain = [
        f"scale={dw}:{dh}:force_original_aspect_ratio=increase",
        f"crop={dw}:{dh}",
        "format=rgba",
    ]

    # Shift video overlay timestamps to start cleanly at start_s
    if ov.get("mediaType") == "video":
        chain.append(f"setpts=PTS-STARTPTS+{start_s:.4f}/TB")

    # Apply rounded corners + opacity via geq alpha mask (fast on scaled overlay dimensions)
    if radius > 2 or opacity < 0.99:
        if radius > 2:
            r2 = radius * radius
            w_m = dw - radius
            h_m = dh - radius
            alpha_expr = (
                f"if(lt(X,{radius})*lt(Y,{radius}),if(gt(pow(X-{radius},2)+pow(Y-{radius},2),{r2}),0,alpha(X,Y)*{opacity:.3f}),"
                f"if(gt(X,{w_m})*lt(Y,{radius}),if(gt(pow(X-{w_m},2)+pow(Y-{radius},2),{r2}),0,alpha(X,Y)*{opacity:.3f}),"
                f"if(lt(X,{radius})*gt(Y,{h_m}),if(gt(pow(X-{radius},2)+pow(Y-{h_m},2),{r2}),0,alpha(X,Y)*{opacity:.3f}),"
                f"if(gt(X,{w_m})*gt(Y,{h_m}),if(gt(pow(X-{w_m},2)+pow(Y-{h_m},2),{r2}),0,alpha(X,Y)*{opacity:.3f}),"
                f"alpha(X,Y)*{opacity:.3f}))))"
            )
            chain.append(f"geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{alpha_expr}'")
        else:
            chain.append(f"colorchannelmixer=aa={opacity:.3f}")

    label = f"ov_{input_idx}"
    return f"[{input_idx}:v]" + ",".join(chain) + f"[{label}]", label, dx, dy


def build_caption_concat(caption_frames: list, total_dur_s: float, out_w: int, out_h: int, workdir: str) -> str:
    blank_png = os.path.join(workdir, "blank.png")
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", f"color=black@0:s={out_w}x{out_h},format=rgba",
            "-frames:v", "1", blank_png,
        ],
        check=True,
    )

    lines = ["ffconcat version 1.0"]
    cursor = 0.0

    def add_entry(path: str, dur: float):
        if dur > 0.002:
            safe = path.replace("'", "'\\''")
            lines.append(f"file '{safe}'")
            lines.append(f"duration {dur:.6f}")

    for frame in sorted(caption_frames, key=lambda x: x["startMs"]):
        f_start = max(cursor, float(frame["startMs"]) / 1000.0)
        f_end = min(total_dur_s, float(frame["endMs"]) / 1000.0)
        if f_end <= f_start + 0.004:
            continue
        if f_start > cursor + 0.004:
            add_entry(blank_png, f_start - cursor)
        add_entry(frame["file"], f_end - f_start)
        cursor = f_end

    if total_dur_s > cursor + 0.004:
        add_entry(blank_png, total_dur_s - cursor)

    # ffconcat requires a final file line without duration to flush the last frame cleanly
    safe_blank = blank_png.replace("'", "'\\''")
    lines.append(f"file '{safe_blank}'")

    concat_path = os.path.join(workdir, "captions.ffconcat")
    Path(concat_path).write_text("\n".join(lines) + "\n", encoding="utf-8")
    return concat_path


def export_video(spec: dict):
    input_path = spec["inputPath"]
    output_path = spec["outputPath"]
    cut_config = spec.get("cutConfig") or {}
    kept_ranges = coalesce_ranges(spec.get("keptRanges") or [])
    zoom_beats = spec.get("remappedZoomBeats") or []
    overlays = spec.get("remappedOverlays") or []
    caption_frames = spec.get("captionFrames") or []

    src_meta = probe_video(input_path)
    if not kept_ranges:
        kept_ranges = [{"startMs": 0, "endMs": src_meta["durationMs"]}]

    total_dur_s = sum((r["endMs"] - r["startMs"]) / 1000.0 for r in kept_ranges)
    aspect = str(cut_config.get("aspectPreset", "9:16"))
    out_w, out_h = compute_output_dimensions(src_meta["width"], src_meta["height"], aspect)
    target_mbps, maxrate_mbps = choose_target_bitrate_mbps(out_w, out_h, src_meta.get("bitRate", 0))

    with tempfile.TemporaryDirectory(prefix="cutrig_exp_") as workdir:
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", input_path]
        input_idx = 1

        # Add overlay inputs (loop images or short video overlays cleanly)
        overlay_inputs = []
        for ov in overlays:
            ov_path = ov.get("filePath")
            if not ov_path or not os.path.isfile(ov_path):
                continue
            ov_meta = probe_video(ov_path)
            if ov.get("mediaType") == "video":
                cmd.extend(["-stream_loop", "-1", "-i", ov_path])
            else:
                cmd.extend(["-loop", "1", "-i", ov_path])
            overlay_inputs.append((input_idx, ov, ov_meta))
            input_idx += 1

        # Add caption PNG sequence input if we have rendered caption frames
        caption_input_idx = None
        if caption_frames:
            concat_path = build_caption_concat(caption_frames, total_dur_s, out_w, out_h, workdir)
            cmd.extend(["-f", "concat", "-safe", "0", "-i", concat_path])
            caption_input_idx = input_idx
            input_idx += 1

        filters = []

        # 1. Trim & seamlessly concatenate kept ranges
        v_seg_labels = []
        a_seg_labels = []
        for i, r in enumerate(kept_ranges):
            s = r["startMs"] / 1000.0
            e = r["endMs"] / 1000.0
            filters.append(f"[0:v]trim=start={s:.4f}:end={e:.4f},setpts=PTS-STARTPTS[vseg{i}]")
            v_seg_labels.append(f"[vseg{i}]")
            if src_meta["hasAudio"]:
                filters.append(f"[0:a]atrim=start={s:.4f}:end={e:.4f},asetpts=PTS-STARTPTS[aseg{i}]")
                a_seg_labels.append(f"[aseg{i}]")

        if len(kept_ranges) == 1:
            v_concat_label = "vseg0"
            a_concat_label = "aseg0" if src_meta["hasAudio"] else None
        else:
            if src_meta["hasAudio"]:
                pairs = "".join(f"{v_seg_labels[i]}{a_seg_labels[i]}" for i in range(len(kept_ranges)))
                filters.append(f"{pairs}concat=n={len(kept_ranges)}:v=1:a=1[vcat][acat]")
                v_concat_label = "vcat"
                a_concat_label = "acat"
            else:
                v_all = "".join(v_seg_labels)
                filters.append(f"{v_all}concat=n={len(kept_ranges)}:v=1:a=0[vcat]")
                v_concat_label = "vcat"
                a_concat_label = None

        # 2. Base frame crop, zoom/pan, and DJI color grading
        base_filter = build_base_frame_filter(src_meta["width"], src_meta["height"], out_w, out_h, cut_config)
        filters.append(f"[{v_concat_label}]{base_filter}[vbase]")
        cur_v = "vbase"

        # 2b. Timed Punch-In / Smooth Push-In Zoom Beats (clamped before split so every pad connects)
        valid_zooms = []
        for zb in zoom_beats:
            s = max(0.0, float(zb.get("startMs", 0)) / 1000.0)
            e = min(total_dur_s, float(zb.get("endMs", 0)) / 1000.0)
            raw_scale = float(zb.get("scale", 1.0))
            if e - s >= 0.12 and raw_scale > 1.01:
                valid_zooms.append((
                    s,
                    e,
                    max(1.02, min(1.35, raw_scale)),
                    str(zb.get("mode", "punch")).lower(),
                ))

        if valid_zooms:
            split_labels = ["[vbase_m]"] + [f"[vz_in{i}]" for i in range(len(valid_zooms))]
            filters.append(f"[{cur_v}]split={len(split_labels)}{''.join(split_labels)}")
            cur_v = "vbase_m"
            for i, (s, e, z_scale, z_mode) in enumerate(valid_zooms):
                if z_mode == "push":
                    dur = max(0.1, e - s)
                    delta = z_scale - 1.0
                    # Smooth push-in evaluated only on the active beat window, preserving exact PTS
                    w_expr = f"trunc(iw*(1+{delta:.4f}*min(1,max(0,(t-{s:.4f})/{dur:.4f})))/2)*2"
                    h_expr = f"trunc(ih*(1+{delta:.4f}*min(1,max(0,(t-{s:.4f})/{dur:.4f})))/2)*2"
                    filters.append(
                        f"[vz_in{i}]trim=start={s:.4f}:end={e:.4f},"
                        f"scale=eval=frame:w='{w_expr}':h='{h_expr}',"
                        f"crop={out_w}:{out_h}:(iw-{out_w})/2:(ih-{out_h})/2[vz{i}]"
                    )
                else:
                    sw = max(out_w, int(round(out_w * z_scale / 2.0)) * 2)
                    sh = max(out_h, int(round(out_h * z_scale / 2.0)) * 2)
                    filters.append(
                        f"[vz_in{i}]trim=start={s:.4f}:end={e:.4f},"
                        f"scale={sw}:{sh},crop={out_w}:{out_h}:(iw-{out_w})/2:(ih-{out_h})/2[vz{i}]"
                    )
                next_v = f"vzb{i}"
                filters.append(
                    f"[{cur_v}][vz{i}]overlay=0:0:enable='between(t,{s:.4f},{e:.4f})':eof_action=pass[{next_v}]"
                )
                cur_v = next_v

        # 3. Composite Photo & Video B-Roll Overlays underneath captions
        for idx_num, (inp_i, ov, ov_meta) in enumerate(overlay_inputs):
            ov_chain, ov_label, dx, dy = build_overlay_filter(inp_i, ov, out_w, out_h, ov_meta)
            filters.append(ov_chain)
            start_s = max(0.0, float(ov.get("startMs", 0)) / 1000.0)
            end_s = max(start_s + 0.1, float(ov.get("endMs", 1000)) / 1000.0)
            next_v = f"vov{idx_num}"
            filters.append(
                f"[{cur_v}][{ov_label}]overlay={dx}:{dy}:enable='between(t,{start_s:.4f},{end_s:.4f})':shortest=0:eof_action=pass:format=auto[{next_v}]"
            )
            cur_v = next_v

        # 4. Composite pixel-identical animated captions on top of everything
        if caption_input_idx is not None:
            filters.append(f"[{cur_v}][{caption_input_idx}:v]overlay=0:0:shortest=1:format=auto,format=yuv420p[vout]")
        else:
            filters.append(f"[{cur_v}]format=yuv420p[vout]")

        Path(output_path).parent.mkdir(parents=True, exist_ok=True)
        cmd.extend(["-filter_complex", ";".join(filters), "-map", "[vout]"])
        if a_concat_label:
            cmd.extend(["-map", f"[{a_concat_label}]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000"])
        else:
            cmd.append("-an")

        # Hardware-accelerated Apple Silicon VideoToolbox encoding (bitrate matched to 4K/3K/1080p), with libx264 fallback
        vt_args = [
            "-t", f"{total_dur_s:.4f}",
            "-c:v", "h264_videotoolbox",
            "-b:v", f"{target_mbps}M",
            "-maxrate", f"{maxrate_mbps}M",
            "-profile:v", "high",
            "-pix_fmt", "yuv420p",
            "-movflags", "+faststart",
            output_path,
        ]
        x264_args = [
            "-t", f"{total_dur_s:.4f}",
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "16",
            "-pix_fmt", "yuv420p",
            "-movflags", "+faststart",
            output_path,
        ]

        print(json.dumps({"stage": "rendering", "outWidth": out_w, "outHeight": out_h, "bitrateMbps": target_mbps, "durationSec": round(total_dur_s, 2)}), flush=True)
        try:
            subprocess.run(cmd + vt_args, check=True)
        except subprocess.CalledProcessError:
            print(json.dumps({"stage": "rendering_fallback_x264"}), flush=True)
            subprocess.run(cmd + x264_args, check=True)
        print(json.dumps({"stage": "done", "outputPath": output_path}), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--spec", required=True)
    args = parser.parse_args()
    spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
    export_video(spec)


if __name__ == "__main__":
    main()
