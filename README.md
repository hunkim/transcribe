# Solar Transcribe

An OpenAI-compatible speech-to-text API: [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)
recognizes the speech, then Upstage Solar (`solar-mini-4-5`) fixes misheard words using the preceding transcript as
context. Live at https://transcribe.toy.x.upstage.ai.

```python
from openai import OpenAI
client = OpenAI(api_key="UPSTAGE_API_KEY", base_url="https://transcribe.toy.x.upstage.ai/v1")
r = client.audio.transcriptions.create(model="solar-transcribe", file=open("talk.m4a", "rb"), language="ko")
print(r.text)
```

## API

`POST /v1/audio/transcriptions` (multipart, `Authorization: Bearer <Upstage API key>`)

| Field | Meaning |
|---|---|
| `file` | Audio or video file, up to 25 MB |
| `model` | `solar-transcribe` (`whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` are accepted as aliases) |
| `language` | `ar de el en es fr it ja ko nl pl pt vi zh`; omit to auto-detect |
| `prompt` | Optional term hints for the correction pass |
| `response_format` | `json` (default), `text`, `verbose_json` (segment times, `raw_text` before correction), `srt`, `vtt` |
| `correction` | `false` skips the Solar correction. The correction call is made with the caller's own key. |

`GET /v1/models` lists the model. Limits: 30 requests per minute per key, 3 transcriptions at a time.

Full reference: [/docs](https://transcribe.toy.x.upstage.ai/docs) for people,
[/llms.txt](https://transcribe.toy.x.upstage.ai/llms.txt) and
[/llms-full.txt](https://transcribe.toy.x.upstage.ai/llms-full.txt) for agents,
[/openapi.json](https://transcribe.toy.x.upstage.ai/openapi.json) for tools. When the API changes, update
`web/static/docs.html`, `llms.txt`, `llms-full.txt` and `openapi.json` together.

The demo page can be tried without a key: `POST /v1/demo/transcriptions` takes same-origin browser requests only,
10 per address per day (10 MB, 10 minutes), paid by the server's own key (`UPSTAGE_API_KEY` in `~/transcribe/.env`
on the GPU host, mode 600, read by `run.sh`). Without that variable the demo answers 503 and the page asks for a key.

## Layout

- `web/` — Rust server (axum): the demo page, docs and lecture samples (`static/`, compiled into the binary), auth,
  the OpenAI formats and the Solar correction (`src/stt.rs`).
- `worker/asr_worker.py` — the only Python: a loopback HTTP worker that runs the model on the GPU.
- `deploy/` — `run.sh` (keeps server and worker up), `autodeploy.sh` (pull-based deploy from `main`), the nginx
  site and the tunnel unit for the proxy host.

## Deploy

Pushing to `main` deploys: a cron job on the GPU host (`deploy/autodeploy.sh`, every 2 minutes) rebuilds the server
when `web/` changed, smoke-tests it on a spare port, swaps it in, and reinstalls and restarts the worker when
`worker/` changed. Changes to `deploy/` are installed by hand.

## Develop

```bash
cd web && cargo test && cargo run -- -addr 127.0.0.1:8630 -root /tmp/transcribe
```

The server expects the worker on `127.0.0.1:8623`.

## Hosts

- GPU host `voice`: `~/transcribe` (`bin/` installed binaries and scripts, `repo/` deploy clone, `logs/`). Server on
  `127.0.0.1:8630`, worker on `127.0.0.1:8623`; the model cache is shared with Solar Voice (`~/voice/hf`).
- Proxy host `sun`: nginx site `transcribe` and `transcribe-tunnel.service` (forward-only key to port 8630).
