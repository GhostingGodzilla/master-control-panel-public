"""Master Control Panel - Video Manager processing worker.

Run by the panel as:  python -I scripts/video_worker.py
It reads ONE JSON request from stdin and writes JSON lines to stdout:
  {"type": "progress", "value": 0.42, "message": "..."}
  {"type": "log", "message": "..."}
  {"type": "result", ...}
Errors are reported as {"type": "error", "message": "..."} with exit code 1.

Commands: check, transcribe, scenes, frames, crop.
Only the input file named in the request is read. Outputs are written to the job folder the panel
gives (write to a temporary name, then rename). Nothing is downloaded unless the request sets
allowDownload (Faster Whisper models, only when you turn that on in AI models).
"""
import json
import math
import os
import subprocess
import sys
import threading
import time

CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
DLL_HANDLES = []


def emit(kind, **data):
    data["type"] = kind
    sys.stdout.write(json.dumps(data) + "\n")
    sys.stdout.flush()


def progress(value, message=""):
    emit("progress", value=None if value is None else max(0.0, min(0.999, float(value))), message=message)


def clock(seconds):
    seconds = int(max(0, seconds or 0))
    h, m, s = seconds // 3600, (seconds // 60) % 60, seconds % 60
    return "%d:%02d:%02d" % (h, m, s) if h else "%d:%02d" % (m, s)


def write_json(path, value):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(value, handle)
    os.replace(tmp, path)


def add_cuda_dll_dirs():
    """The pip packages nvidia-cublas-cu12 and nvidia-cudnn-cu12 keep their DLLs in
    site-packages/nvidia/<name>/bin. Add those folders for this process only (no system PATH change)."""
    added = []
    try:
        import importlib.util
        spec = importlib.util.find_spec("nvidia")
        roots = list(spec.submodule_search_locations) if spec and spec.submodule_search_locations else []
    except Exception:
        roots = []
    for root in roots:
        try:
            names = os.listdir(root)
        except OSError:
            continue
        for name in names:
            folder = os.path.join(root, name, "bin")
            if os.path.isdir(folder):
                try:
                    DLL_HANDLES.append(os.add_dll_directory(folder))
                except (AttributeError, OSError):
                    pass
                os.environ["PATH"] = folder + os.pathsep + os.environ.get("PATH", "")
                added.append(folder)
    return added


# ---------------------------------------------------------------- check
def cmd_check(req):
    out = {"python": sys.version.split()[0], "executable": sys.executable, "venv": sys.prefix != getattr(sys, "base_prefix", sys.prefix)}
    for module, key in (("faster_whisper", "fasterWhisper"), ("ctranslate2", "ctranslate2"), ("scenedetect", "scenedetect"), ("cv2", "opencv"), ("numpy", "numpy")):
        try:
            mod = __import__(module)
            out[key] = {"ok": True, "version": str(getattr(mod, "__version__", ""))}
        except Exception as error:  # noqa: BLE001 - report any import problem
            out[key] = {"ok": False, "error": str(error)[:200]}
    out["cudaDllDirs"] = len(add_cuda_dll_dirs())
    if out["ctranslate2"]["ok"]:
        try:
            import ctranslate2
            out["ctranslate2"]["cudaDevices"] = int(ctranslate2.get_cuda_device_count())
        except Exception as error:  # noqa: BLE001
            out["ctranslate2"]["cudaDevices"] = 0
            out["ctranslate2"]["cudaError"] = str(error)[:200]
    emit("result", **out)


# ---------------------------------------------------------------- transcribe
def cmd_transcribe(req):
    add_cuda_dll_dirs()
    from faster_whisper import WhisperModel

    device = req.get("device") or "auto"
    compute = req.get("computeType") or "auto"
    threads = int(req.get("threads") or 8)
    if device == "auto":
        try:
            import ctranslate2
            device = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
        except Exception:  # noqa: BLE001
            device = "cpu"
    if compute == "auto":
        compute = "float16" if device == "cuda" else "int8"

    def load(dev, ct):
        return WhisperModel(req["model"], device=dev, compute_type=ct, cpu_threads=threads, num_workers=1,
                            download_root=req.get("modelDir"), local_files_only=not req.get("allowDownload", False))

    try:
        model = load(device, compute)
    except Exception as error:  # noqa: BLE001
        text = str(error)
        lowered = text.lower()
        if not req.get("allowDownload") and ("local_files_only" in text or "snapshot" in lowered or "not found" in lowered or "cannot find" in lowered):
            raise RuntimeError("The Faster Whisper model '%s' is not on this PC. Turn on 'Allow model download' on Video Manager > AI models, or copy the model into the models folder." % req["model"])
        if device == "cuda" and req.get("cpuFallback", True):
            emit("log", message="CUDA could not load (%s). Using the CPU instead." % text[:200])
            device, compute = "cpu", "int8"
            model = load(device, compute)
        else:
            raise

    progress(0.01, "Model loaded on %s (%s)" % (device.upper(), compute))
    language = req.get("language") or None
    def transcribe_all():
        segments, info = model.transcribe(req["input"], language=language, beam_size=int(req.get("beam") or 5),
                                         vad_filter=bool(req.get("vad", True)), word_timestamps=True,
                                         condition_on_previous_text=False)
        duration = float(info.duration or 0)
        out = []
        for seg in segments:
            words = [{"start": round(w.start, 3), "end": round(w.end, 3), "word": w.word, "p": round(w.probability, 3)} for w in (seg.words or [])]
            out.append({"start": round(seg.start, 3), "end": round(seg.end, 3), "text": seg.text.strip(), "words": words,
                        "avgLogprob": round(seg.avg_logprob, 3), "noSpeech": round(seg.no_speech_prob, 3)})
            if duration:
                progress(seg.end / duration, "Transcribed %s of %s" % (clock(seg.end), clock(duration)))
        return info, duration, out

    try:
        info, duration, out = transcribe_all()
    except RuntimeError as error:
        cuda_error = any(word in str(error).lower() for word in ("cuda", "cudnn", "cublas", "out of memory"))
        if device != "cuda" or not cuda_error or not req.get("cpuFallback", True):
            raise
        emit("log", message="CUDA failed during transcription (%s). Restarting this step on CPU int8." % str(error)[:160])
        del model
        device, compute = "cpu", "int8"
        model = load(device, compute)
        info, duration, out = transcribe_all()
    write_json(req["output"], {"language": info.language, "languageProbability": round(info.language_probability or 0, 3),
                               "duration": duration, "model": req["model"], "device": device, "computeType": compute, "segments": out})
    emit("result", language=info.language, duration=duration, segments=len(out), device=device, computeType=compute)


# ---------------------------------------------------------------- scenes
def secs(value):
    getter = getattr(value, "get_seconds", None)
    return float(getter()) if getter else float(value)


def gray_frames(ffmpeg, source, fps, width, height, threads=8):
    """Small grey frames from FFmpeg at a fixed rate: much faster than seeking with OpenCV."""
    import numpy as np
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-threads", str(threads), "-filter_threads", str(threads), "-i", source,
           "-vf", "fps=%s,scale=%d:%d,format=gray" % (fps, width, height), "-f", "rawvideo", "-"]
    priority = subprocess.BELOW_NORMAL_PRIORITY_CLASS if os.name == "nt" else 0
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW | priority)
    size = width * height
    try:
        while True:
            buffer = proc.stdout.read(size)
            if len(buffer) < size:
                break
            yield np.frombuffer(buffer, np.uint8).reshape(height, width)
    finally:
        proc.kill()
        proc.wait()


def cmd_scenes(req):
    import cv2
    import numpy as np
    from scenedetect import SceneManager, open_video
    from scenedetect.detectors import ContentDetector

    cv2.setNumThreads(int(req.get("threads") or 8))
    duration = float(req.get("duration") or 0)
    video = open_video(req["input"])
    manager = SceneManager()
    manager.add_detector(ContentDetector(threshold=float(req.get("threshold") or 27.0), min_scene_len=int(req.get("minSceneFrames") or 15)))
    manager.auto_downscale = True
    failure = []

    def detect():
        try:
            manager.detect_scenes(video=video, frame_skip=int(req.get("frameSkip") or 0), show_progress=False)
        except Exception as error:  # noqa: BLE001
            failure.append(error)

    worker = threading.Thread(target=detect, daemon=True)
    worker.start()
    while worker.is_alive():
        worker.join(1.0)
        try:
            done = secs(video.position)
            if duration:
                progress(0.7 * done / duration, "Finding scene changes: %s of %s" % (clock(done), clock(duration)))
        except Exception:  # noqa: BLE001
            pass
    if failure:
        raise failure[0]
    scene_list = [(secs(a), secs(b)) for a, b in manager.get_scene_list(start_in_scene=True)]
    if not scene_list and duration:
        scene_list = [(0.0, duration)]

    # Motion and brightness, 2 samples a second at 160x90, for scoring scenes and highlights.
    rate, width, height = 2, 160, 90
    samples, previous = [], None
    for index, frame in enumerate(gray_frames(req["ffmpeg"], req["input"], rate, width, height, int(req.get("threads") or 8))):
        t = index / rate
        f = frame.astype(np.float32)
        motion = float(np.mean(np.abs(f - previous))) if previous is not None else 0.0
        samples.append((t, float(f.mean()), float(f.std()), motion, frame[::10, ::10].astype(np.float32).ravel()))
        previous = f
        if duration and index % 20 == 0:
            progress(0.7 + 0.25 * t / duration, "Measuring motion: %s of %s" % (clock(t), clock(duration)))

    if not samples:
        raise RuntimeError("FFmpeg decoded no frames; scene scoring was stopped instead of flagging the whole video as blank.")
    scenes = []
    signatures = []
    for number, (start, end) in enumerate(scene_list):
        inside = [s for s in samples if start <= s[0] < end] or [min(samples, key=lambda s: abs(s[0] - start))] if samples else []
        bright = sum(s[1] for s in inside) / len(inside) if inside else 0.0
        contrast = sum(s[2] for s in inside) / len(inside) if inside else 0.0
        motion = sum(s[3] for s in inside[1:]) / max(1, len(inside) - 1) if inside else 0.0
        signature = inside[len(inside) // 2][4] if inside else None
        flags = []
        length = end - start
        if bright < 18 and contrast < 8:
            flags.append({"kind": "blank", "confidence": 0.9, "reason": "black or blank picture"})
        elif motion < 1.2 and length >= 8:
            flags.append({"kind": "static", "confidence": round(min(0.8, 0.45 + length / 120.0), 2), "reason": "almost no movement for %ds" % int(length)})
        if signature is not None and motion < 3:
            for earlier, other in signatures:
                if earlier < number - 1 and other is not None:
                    a = signature - signature.mean()
                    b = other - other.mean()
                    denom = float(np.sqrt((a * a).sum() * (b * b).sum())) or 1.0
                    if float((a * b).sum()) / denom > 0.985:
                        flags.append({"kind": "repeat", "confidence": 0.55, "reason": "looks like a repeat of scene %d" % (earlier + 1)})
                        break
        signatures.append((number, signature))
        scenes.append({"index": number, "start": round(start, 3), "end": round(end, 3), "brightness": round(bright, 1),
                       "contrast": round(contrast, 1), "motion": round(motion, 2), "flags": flags})
    series = [[round(s[0], 2), round(s[3], 2)] for s in samples]
    write_json(req["output"], {"scenes": scenes, "motion": series, "threshold": req.get("threshold") or 27.0})
    emit("result", scenes=len(scenes), flagged=sum(1 for s in scenes if s["flags"]))


# ---------------------------------------------------------------- frames (thumbnail candidates)
def fit_16x9(cv2, np, frame, width=1280, height=720):
    h, w = frame.shape[:2]
    scale = min(width / float(w), height / float(h))
    resized = cv2.resize(frame, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
    canvas = np.zeros((height, width, 3), dtype=np.uint8)
    y, x = (height - resized.shape[0]) // 2, (width - resized.shape[1]) // 2
    canvas[y:y + resized.shape[0], x:x + resized.shape[1]] = resized
    return canvas


def face_detector(cv2):
    try:
        cascade = cv2.CascadeClassifier(os.path.join(cv2.data.haarcascades, "haarcascade_frontalface_default.xml"))
        return None if cascade.empty() else cascade
    except Exception:  # noqa: BLE001
        return None


def cmd_frames(req):
    import cv2
    import numpy as np
    cv2.setNumThreads(int(req.get("threads") or 8))

    capture = cv2.VideoCapture(req["input"])
    if not capture.isOpened():
        raise RuntimeError("OpenCV could not open the video (unusual file names or codecs can cause this).")
    duration = float(req["duration"])
    count, keep = int(req.get("candidates") or 36), int(req.get("keep") or 6)
    faces = face_detector(cv2)
    found = []
    for i in range(count):
        t = duration * (0.04 + 0.92 * i / max(1, count - 1))
        capture.set(cv2.CAP_PROP_POS_MSEC, t * 1000.0)
        ok, frame = capture.read()
        if not ok or frame is None:
            continue
        picture = fit_16x9(cv2, np, frame)
        gray = cv2.cvtColor(picture, cv2.COLOR_BGR2GRAY)
        sharp = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        b, g, r = [c.astype(np.float32) for c in cv2.split(picture)]
        rg, yb = np.abs(r - g), np.abs(0.5 * (r + g) - b)
        colour = float(math.sqrt(rg.std() ** 2 + yb.std() ** 2) + 0.3 * math.sqrt(rg.mean() ** 2 + yb.mean() ** 2))
        exposure = 1.0 - min(1.0, abs(float(gray.mean()) - 120.0) / 120.0)
        people = len(faces.detectMultiScale(gray, 1.2, 5, minSize=(48, 48))) if faces is not None else 0
        found.append({"t": t, "sharp": sharp, "colour": colour, "exposure": exposure, "faces": people, "picture": picture})
        progress((i + 1) / float(count), "Scoring frame %d of %d" % (i + 1, count))
    capture.release()
    if not found:
        raise RuntimeError("No frames could be read from the video.")
    top_sharp = max(f["sharp"] for f in found) or 1.0
    top_colour = max(f["colour"] for f in found) or 1.0
    for f in found:
        f["score"] = round(0.45 * f["sharp"] / top_sharp + 0.25 * f["colour"] / top_colour + 0.2 * f["exposure"] + (0.1 if f["faces"] else 0.0), 3)
    spacing = duration / (keep * 2.0)
    chosen = []
    for f in sorted(found, key=lambda x: -x["score"]):
        if all(abs(f["t"] - c["t"]) >= spacing for c in chosen):
            chosen.append(f)
        if len(chosen) >= keep:
            break
    results = []
    for n, f in enumerate(sorted(chosen, key=lambda x: x["t"])):
        name = "frame-%02d.jpg" % (n + 1)
        ok, encoded = cv2.imencode(".jpg", f["picture"], [int(cv2.IMWRITE_JPEG_QUALITY), 92])
        if not ok:
            continue
        target = os.path.join(req["outputDir"], name)
        encoded.tofile(target + ".tmp")
        os.replace(target + ".tmp", target)
        results.append({"file": name, "t": round(f["t"], 2), "score": f["score"], "faces": f["faces"], "sharpness": round(f["sharp"], 1)})
    emit("result", frames=results, method="opencv")


# ---------------------------------------------------------------- crop (Shorts)
def cmd_crop(req):
    import cv2
    import numpy as np
    cv2.setNumThreads(int(req.get("threads") or 8))

    capture = cv2.VideoCapture(req["input"])
    if not capture.isOpened():
        raise RuntimeError("OpenCV could not open the video.")
    start, end = float(req["start"]), float(req["end"])
    faces = face_detector(cv2)
    centres, detail = [], []
    samples = 10
    for i in range(samples):
        t = start + (end - start) * (i + 0.5) / samples
        capture.set(cv2.CAP_PROP_POS_MSEC, t * 1000.0)
        ok, frame = capture.read()
        if not ok or frame is None:
            continue
        h, w = frame.shape[:2]
        small = cv2.resize(frame, (640, max(1, int(640 * h / float(w)))), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        found = faces.detectMultiScale(gray, 1.15, 5, minSize=(36, 36)) if faces is not None else []
        if len(found):
            x, y, fw, fh = max(found, key=lambda r: r[2] * r[3])
            centres.append((x + fw / 2.0) / small.shape[1])
        edges = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)).sum(axis=0)
        total = float(edges.sum()) or 1.0
        detail.append(float((edges * np.arange(edges.size)).sum()) / total / edges.size)
        progress((i + 1) / float(samples), "Looking for faces %d of %d" % (i + 1, samples))
    capture.release()
    if len(centres) >= 2:
        centres.sort()
        emit("result", centerX=round(centres[len(centres) // 2], 4), method="faces", confidence=round(len(centres) / float(samples), 2))
    elif detail:
        detail.sort()
        emit("result", centerX=round(detail[len(detail) // 2], 4), method="detail", confidence=0.3)
    else:
        emit("result", centerX=0.5, method="centre", confidence=0.0)


COMMANDS = {"check": cmd_check, "transcribe": cmd_transcribe, "scenes": cmd_scenes, "frames": cmd_frames, "crop": cmd_crop}


def main():
    try:
        request = json.loads(sys.stdin.read() or "{}")
        command = COMMANDS.get(request.get("command"))
        if command is None:
            raise RuntimeError("Unknown worker command.")
        command(request)
    except Exception as error:  # noqa: BLE001 - every failure goes back to the panel as one message
        emit("error", message=str(error)[:600] or error.__class__.__name__)
        sys.exit(1)


if __name__ == "__main__":
    main()
