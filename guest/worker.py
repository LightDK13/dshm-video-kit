#!/usr/bin/env python3
"""DSHM local video worker.

Reads a request JSON, prepares the cached static ffmpeg inside the guest, samples
frames into the shared workspace, and prints one JSON result to stdout.
Only Python's standard library and the downloaded ffmpeg are used.
"""

import hashlib
import json
import math
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import traceback
import urllib.request


USER_AGENT = "DSHM video-kit/1.0"
FFMPEG_SOURCES = {
    "aarch64": "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz",
    "x86_64": "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz",
}
TEXT_SUBTITLE_CODECS = {
    "subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text",
    "microdvd", "jacosub", "sami", "realtext", "stl", "subviewer",
    "subviewer1", "vplayer", "pjs",
}
GRIDS = {
    1: (1, 1), 2: (2, 1), 3: (3, 1), 4: (2, 2), 5: (3, 2), 6: (3, 2),
    7: (3, 3), 8: (4, 2), 9: (3, 3), 10: (4, 3), 11: (4, 3), 12: (4, 3),
}
CELL = 512
RUNTIME_DIR = "/tmp/dsh-video-kit"
RUNTIME_FFMPEG = os.path.join(RUNTIME_DIR, "ffmpeg")


def log(message):
    print(message, file=sys.stderr, flush=True)


def fail(message):
    raise RuntimeError(message)


def run(argv, timeout):
    return subprocess.run(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
    )


def tail(text, limit=4000):
    text = (text or "").strip()
    return text[-limit:]


def md5_file(path):
    digest = hashlib.md5()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url, destination, timeout=120):
    partial = destination + ".part"
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response, open(partial, "wb") as output:
        shutil.copyfileobj(response, output, length=1024 * 1024)
    os.replace(partial, destination)


def ensure_cache_binary(cache_bin):
    if os.path.isfile(cache_bin) and os.path.getsize(cache_bin) > 5_000_000:
        return
    machine = platform.machine()
    if machine == "arm64":
        machine = "aarch64"
    elif machine == "amd64":
        machine = "x86_64"
    url = FFMPEG_SOURCES.get(machine)
    if url is None:
        fail("no static ffmpeg source is configured for this guest architecture: " + machine)
    os.makedirs(os.path.dirname(cache_bin), exist_ok=True)
    archive = cache_bin + ".tar.xz"
    log("Preparing local ffmpeg (first use)...")
    try:
        request = urllib.request.Request(url + ".md5", headers={"User-Agent": USER_AGENT})
        expected = urllib.request.urlopen(request, timeout=30).read().decode("utf-8", "replace").strip().split()[0].lower()
        download(url, archive)
        actual = md5_file(archive)
        if actual != expected:
            fail(f"ffmpeg archive checksum mismatch: got {actual}, expected {expected}")
        partial = cache_bin + ".part"
        found = False
        with tarfile.open(archive, "r:xz") as bundle:
            for member in bundle.getmembers():
                if not member.isfile() or os.path.basename(member.name) != "ffmpeg":
                    continue
                source = bundle.extractfile(member)
                if source is None:
                    continue
                with open(partial, "wb") as output:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
                found = True
                break
        if not found:
            fail("the downloaded ffmpeg archive did not contain an ffmpeg binary")
        os.replace(partial, cache_bin)
        log("Local ffmpeg is ready.")
    finally:
        for path in (archive, archive + ".part", cache_bin + ".part"):
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass


def runtime_copy(cache_bin):
    os.makedirs(RUNTIME_DIR, exist_ok=True)
    if os.path.isfile(RUNTIME_FFMPEG) and os.path.getsize(RUNTIME_FFMPEG) == os.path.getsize(cache_bin):
        try:
            os.chmod(RUNTIME_FFMPEG, 0o755)
        except OSError:
            pass
        return RUNTIME_FFMPEG
    partial = RUNTIME_FFMPEG + ".part"
    shutil.copyfile(cache_bin, partial)
    os.chmod(partial, 0o755)
    os.replace(partial, RUNTIME_FFMPEG)
    return RUNTIME_FFMPEG


def prepare_ffmpeg(cache_bin):
    last_error = None
    for _ in range(2):
        try:
            ensure_cache_binary(cache_bin)
            runtime = runtime_copy(cache_bin)
            checked = run([runtime, "-version"], timeout=30)
            if checked.returncode == 0:
                return runtime
            last_error = tail(checked.stderr.decode("utf-8", "replace"))
        except Exception as error:  # noqa: BLE001 - reported to the caller
            last_error = str(error)
        for path in (cache_bin, RUNTIME_FFMPEG):
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass
    fail("the local ffmpeg could not be prepared: " + (last_error or "unknown error"))


def probe(ffmpeg, video):
    process = run([ffmpeg, "-hide_banner", "-i", video], timeout=60)
    text = process.stderr.decode("utf-8", "replace")
    if "Stream #" not in text:
        fail("ffmpeg could not read the video: " + tail(text))
    duration = None
    match = re.search(r"Duration:\s*(\d+):(\d+):([\d.]+)", text)
    if match:
        hours, minutes, seconds = match.groups()
        duration = int(hours) * 3600 + int(minutes) * 60 + float(seconds)
    video_line = next((line for line in text.splitlines() if re.search(r"Stream #.*:\s*Video:", line)), None)
    if video_line is None:
        fail("this file has no video stream; read_video only reads video frames")
    codec = re.search(r"Video:\s*([^\s,(]+)", video_line)
    resolution = re.search(r"(\d{2,5})x(\d{2,5})(?=[\s,\[\]])", video_line)
    fps = re.search(r"(\d+(?:\.\d+)?)\s*fps", video_line)
    audio_line = next((line for line in text.splitlines() if re.search(r"Stream #.*:\s*Audio:", line)), None)
    audio_codec = re.search(r"Audio:\s*([^\s,(]+)", audio_line) if audio_line else None
    subtitles = []
    for line in text.splitlines():
        match = re.search(
            r"Stream #0:(\d+)(?:\[[^\]]+\])?(?:\(([^)]*)\))?:\s*Subtitle:\s*([^\s,(]+)",
            line,
        )
        if match:
            subtitles.append({
                "index": int(match.group(1)),
                "language": match.group(2) or None,
                "codec": match.group(3),
            })
    return {
        "duration": duration,
        "width": int(resolution.group(1)) if resolution else None,
        "height": int(resolution.group(2)) if resolution else None,
        "videoCodec": codec.group(1) if codec else None,
        "fps": float(fps.group(1)) if fps else None,
        "audio": audio_line is not None,
        "audioCodec": audio_codec.group(1) if audio_codec else None,
        "subtitleStreams": subtitles,
    }


def safe_time(value, duration):
    value = max(0.0, float(value))
    if duration is not None and duration > 0:
        margin = 0.2 if duration > 0.2 else 0.0
        value = min(value, max(0.0, duration - margin))
    return round(value, 3)


def choose_times(request, duration, limit):
    raw = request.get("timestamps")
    notes = []
    if isinstance(raw, list) and len(raw) > 0:
        values = []
        for item in raw:
            if isinstance(item, bool) or not isinstance(item, (int, float)):
                fail("timestamps must be numbers")
            if math.isfinite(float(item)):
                values.append(float(item))
        if not values:
            fail("timestamps must contain at least one finite number")
        values = sorted(set(safe_time(value, duration) for value in values))
        if len(values) > limit:
            notes.append(
                f"{len(values)} timestamps were given but this mode returns at most {limit}; "
                f"the first {limit} after sorting were used."
            )
            values = values[:limit]
        return values, notes

    frames = int(request.get("frames") or 6)
    frames = max(1, min(limit, frames))
    start = float(request.get("start") or 0.0)
    end_raw = request.get("end")
    if duration is not None and duration > 0:
        start = max(0.0, min(start, duration))
        end = duration if end_raw is None else max(0.0, min(float(end_raw), duration))
    else:
        start = max(0.0, start)
        end = start if end_raw is None else max(start, float(end_raw))
    if end <= start:
        if duration is not None and duration > 0:
            fail("the sampling window is empty: end must be greater than start")
        return [start], notes
    if frames == 1:
        values = [(start + end) / 2.0]
    else:
        values = [start + (index + 0.5) * (end - start) / frames for index in range(frames)]
    values = sorted(set(safe_time(value, duration) for value in values))
    if len(values) < frames:
        notes.append(
            f"{frames} moments were requested but only {len(values)} distinct moment(s) were sampled; "
            "the clip is too short or the requested range is very small."
        )
    return values, notes


def extract_frame(ffmpeg, video, timestamp, output, duration):
    filter_graph = (
        f"scale={CELL}:{CELL}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        f"pad={CELL}:{CELL}:(ow-iw)/2:(oh-ih)/2"
    )
    requested = max(0.0, timestamp)
    candidates = [requested] + [max(0.0, requested - back) for back in (0.25, 0.75, 1.5)] + [0.0]
    seen = set()
    last_error = ""
    for candidate in candidates:
        seek = round(candidate, 3)
        if seek in seen:
            continue
        seen.add(seek)
        process = run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-ss", f"{seek:.3f}", "-i", video, "-map", "0:v:0",
            "-frames:v", "1", "-an", "-vf", filter_graph, "-q:v", "3", output,
        ], timeout=60)
        if process.returncode == 0 and os.path.isfile(output) and os.path.getsize(output) > 0:
            return seek
        last_error = tail(process.stderr.decode("utf-8", "replace"))
    fail(f"ffmpeg could not extract a frame near {requested:.2f}s: {last_error}")


def create_sheet(ffmpeg, frames_dir, count, out_dir):
    columns, rows = GRIDS.get(count, GRIDS[12])
    total = columns * rows
    if total > count:
        blank = os.path.join(frames_dir, "blank.jpg")
        process = run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-f", "lavfi", "-i", f"color=c=black:s={CELL}x{CELL}",
            "-frames:v", "1", "-q:v", "3", blank,
        ], timeout=30)
        if process.returncode != 0 or not os.path.isfile(blank):
            fail("ffmpeg could not create the contact-sheet padding: " + tail(process.stderr.decode("utf-8", "replace")))
        for index in range(count + 1, total + 1):
            shutil.copyfile(blank, os.path.join(frames_dir, f"frame-{index:02d}.jpg"))
        os.remove(blank)
    sheet = os.path.join(out_dir, "sheet.jpg")
    process = run([
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-framerate", "1", "-start_number", "1",
        "-i", os.path.join(frames_dir, "frame-%02d.jpg"),
        "-vf", f"tile={columns}x{rows}", "-frames:v", "1", "-q:v", "3", sheet,
    ], timeout=60)
    if process.returncode != 0 or not os.path.isfile(sheet) or os.path.getsize(sheet) == 0:
        fail("ffmpeg could not create the contact sheet: " + tail(process.stderr.decode("utf-8", "replace")))
    return {"path": sheet, "columns": columns, "rows": rows}


def extract_subtitles(ffmpeg, video, streams, enabled, max_chars):
    if not enabled:
        return None, []
    text_streams = [stream for stream in streams if stream["codec"] in TEXT_SUBTITLE_CODECS]
    if not text_streams:
        if streams:
            codecs = ", ".join(sorted({stream["codec"] for stream in streams}))
            return None, [
                f"Subtitle streams are present ({codecs}) but none is a text track this tool can read; "
                "image-based subtitles are not OCRed.",
            ]
        return None, []
    selected = text_streams[0]
    process = run([
        ffmpeg, "-v", "error", "-nostdin", "-i", video,
        "-map", f"0:{selected['index']}", "-f", "srt", "-",
    ], timeout=60)
    text = process.stdout.decode("utf-8-sig", "replace").replace("\r\n", "\n").strip()
    if process.returncode != 0 or not text:
        return None, [
            f"Embedded subtitle extraction failed for stream {selected['index']} ({selected['codec']}); "
            "frames are still available.",
        ]
    cues = text.count("-->")
    truncated = len(text) > max_chars
    if truncated:
        text = text[:max_chars].rstrip() + "\n…"
    return {
        "text": text,
        "truncated": truncated,
        "cues": cues,
        "codec": selected["codec"],
        "language": selected["language"],
    }, []


def main():
    if len(sys.argv) != 2:
        fail("worker expects one request JSON path")
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        request = json.load(handle)
    video = request.get("video")
    out_dir = request.get("outDir")
    cache_bin = request.get("cacheBin")
    mode = request.get("mode") if request.get("mode") in ("quick", "detail") else "quick"
    limit = int(request.get("maxFrames") or (8 if mode == "detail" else 12))
    with_subtitles = bool(request.get("withSubtitles", True))
    max_subtitle_chars = int(request.get("maxSubtitleChars") or 6000)
    if not isinstance(video, str) or not video:
        fail("video path is required")
    if not os.path.isfile(video):
        fail("the video is not readable inside the guest: " + video)
    if not isinstance(out_dir, str) or not out_dir:
        fail("output directory is required")
    if not isinstance(cache_bin, str) or not cache_bin:
        fail("ffmpeg cache path is required")

    os.makedirs(out_dir, exist_ok=True)
    ffmpeg = prepare_ffmpeg(cache_bin)
    metadata = probe(ffmpeg, video)
    times, notes = choose_times(request, metadata.get("duration"), limit)

    frames_dir = os.path.join(out_dir, "frames")
    if os.path.isdir(frames_dir):
        shutil.rmtree(frames_dir)
    os.makedirs(frames_dir, exist_ok=True)
    sheet_path = os.path.join(out_dir, "sheet.jpg")
    if os.path.exists(sheet_path):
        os.remove(sheet_path)

    frames = []
    for index, timestamp in enumerate(times, 1):
        output = os.path.join(frames_dir, f"frame-{index:02d}.jpg")
        actual = extract_frame(ffmpeg, video, timestamp, output, metadata.get("duration"))
        frames.append({"index": index, "timestamp": round(actual, 3), "path": output})

    sheet = None
    if mode == "quick":
        sheet = create_sheet(ffmpeg, frames_dir, len(frames), out_dir)

    subtitles = None
    if with_subtitles:
        subtitles, subtitle_notes = extract_subtitles(
            ffmpeg,
            video,
            metadata.get("subtitleStreams", []),
            with_subtitles,
            max_subtitle_chars,
        )
        notes.extend(subtitle_notes)
    if with_subtitles and metadata.get("audio") and subtitles is None:
        notes.append("No readable embedded text subtitle track was found; spoken audio is not transcribed.")

    subtitle_streams = metadata.get("subtitleStreams", [])
    result = {
        "ok": True,
        "mode": mode,
        "video": video,
        "outDir": out_dir,
        "framesDir": frames_dir,
        "metadata": {
            "duration": metadata.get("duration"),
            "width": metadata.get("width"),
            "height": metadata.get("height"),
            "videoCodec": metadata.get("videoCodec"),
            "fps": metadata.get("fps"),
            "audio": bool(metadata.get("audio")),
            "audioCodec": metadata.get("audioCodec"),
            "subtitleCodecs": [stream["codec"] for stream in subtitle_streams],
        },
        "moments": [{"index": frame["index"], "timestamp": frame["timestamp"]} for frame in frames],
        "frames": frames,
        "sheet": sheet,
        "subtitles": subtitles,
        "notes": notes,
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # noqa: BLE001 - a single JSON line is the tool's error contract
        traceback.print_exc(file=sys.stderr)
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        sys.exit(1)
