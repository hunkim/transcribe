"""Speech-recognition GPU worker (loopback only): Cohere Transcribe 2 behind a tiny HTTP API.

Only the model lives here (it is PyTorch-only). Auth, the OpenAI-compatible API, output formats and the LLM
correction pass are in the Rust server (web/src/stt.rs).

  GET  /health
  POST /transcribe?language=ko   body = the audio file bytes (any common container)
       -> {"duration": s, "language": "ko"|null, "segments": [{"start": s, "end": s, "text": "..."}]}

The audio is decoded with ffmpeg, cut at pauses into chunks of at most CHUNK_S seconds (so every segment has a
start/end time and stays inside the model's 35 s window) and transcribed in batches.

run: HF_HOME=~/voice/hf ~/voice/envs/cohere/bin/python worker/asr_worker.py --port 8623
"""
import argparse
import json
import os
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np

MODEL = "CohereLabs/cohere-transcribe-2.0"
LANGS = {"ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"}
SR = 16000
CHUNK_S = 28.0  # longest chunk sent to the model (its window is 35 s)
MAX_S = 2 * 3600  # longest audio accepted
MAX_BYTES = 26 << 20
BATCH = 16
GPU = threading.Lock()


def decode(data):
    """Any audio/video container -> float32 mono 16 kHz. Local files only; playlists cannot pull in other files."""
    import imageio_ffmpeg
    with tempfile.NamedTemporaryFile(suffix=".bin") as f:
        f.write(data)
        f.flush()
        r = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
                            "-format_whitelist", "wav,mp3,flac,ogg,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aac,aiff,caf",
                            "-i", f.name, "-t", str(MAX_S), "-vn", "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                           capture_output=True, timeout=300)
    if r.returncode != 0 or not r.stdout:
        raise ValueError("could not decode the audio file")
    return np.frombuffer(r.stdout, dtype=np.float32)


def chunks(x):
    """[(start_sample, end_sample)] cut at pauses, each at most CHUNK_S long; silence is dropped."""
    import librosa
    lim = int(CHUNK_S * SR)
    out = []
    for s, e in librosa.effects.split(x, top_db=35, frame_length=1024, hop_length=256):
        while e - s > lim:  # one unbroken stretch longer than the window: hard cut
            out.append([s, s + lim])
            s += lim
        if out and e - out[-1][0] <= lim and s - out[-1][1] < int(1.5 * SR):
            out[-1][1] = e  # extend the current chunk across a short pause
        else:
            out.append([s, e])
    return [(s, e) for s, e in out if e - s >= int(0.2 * SR)]


class Asr:
    def __init__(self):
        import torch
        from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
        self.torch = torch
        self.proc = AutoProcessor.from_pretrained(MODEL)
        self.model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL, device_map="cuda", dtype=torch.bfloat16).eval()

    def transcribe(self, data, language):
        x = decode(data)
        segs = []
        cs = chunks(x)
        for i in range(0, len(cs), BATCH):
            part = cs[i:i + BATCH]
            with GPU:
                inp = self.proc.apply_transcription_request([x[s:e] for s, e in part], language=language)
                inp = inp.to(self.model.device, dtype=self.model.dtype)
                with self.torch.inference_mode():
                    out = self.model.generate(**inp)
                texts = self.proc.decode(out, skip_special_tokens=True, audio_chunk_index=inp["audio_chunk_index"])
            for (s, e), t in zip(part, texts):
                if t.strip():
                    segs.append({"start": round(s / SR, 2), "end": round(e / SR, 2), "text": t.strip()})
        return {"duration": round(len(x) / SR, 2), "language": language, "segments": segs}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8623)
    port = ap.parse_args().port
    asr = Asr()

    class H(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _json(self, code, obj):
            b = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        def do_GET(self):
            self._json(200, {"ok": True, "backend": "cohere-transcribe-2.0"}) if self.path == "/health" else self._json(404, {})

        def do_POST(self):
            u = urlparse(self.path)
            if u.path != "/transcribe":
                return self._json(404, {})
            try:
                n = int(self.headers.get("Content-Length") or 0)
                if not 0 < n <= MAX_BYTES:
                    raise ValueError("audio must be between 1 byte and 25 MB")
                lang = (parse_qs(u.query).get("language") or [""])[0].lower() or None
                if lang and lang not in LANGS:
                    raise ValueError("unsupported language")
                t0 = time.time()
                res = asr.transcribe(self.rfile.read(n), lang)
                print(f"asr: {res['duration']:.1f}s audio, {len(res['segments'])} segments, {time.time() - t0:.2f}s", flush=True)
                self._json(200, res)
            except ValueError as e:
                self._json(400, {"error": str(e)})
            except Exception as e:  # noqa: BLE001
                print(f"asr error: {e!r}", flush=True)
                self._json(500, {"error": "transcription failed"})

    print(f"asr worker ready on 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()


if __name__ == "__main__":
    main()
