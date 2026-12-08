// Demo page for Solar Transcribe: pick or record audio, call /v1/audio/transcriptions, show the result.
(() => {
  const $ = (id) => document.getElementById(id);
  let blob = null, name = "", last = null, recorder = null, chunks = [];

  // The key lives in this tab only (sessionStorage); it is sent to this site's API and nowhere else.
  try { $("key").value = sessionStorage.getItem("upstageKey") || ""; } catch {}
  $("key").addEventListener("input", () => { try { sessionStorage.setItem("upstageKey", $("key").value.trim()); } catch {} ready(); });

  const status = (msg, err) => { $("status").textContent = msg; $("status").className = err ? "error" : ""; };
  const ready = () => { $("go").disabled = !(blob && $("key").value.trim()); };

  function setAudio(b, n) {
    if (b.size > 25 * 1024 * 1024) return status("파일이 25MB를 넘습니다.", true);
    blob = b; name = n;
    $("dropText").textContent = `${n} · ${(b.size / 1048576).toFixed(1)}MB`;
    $("player").src = URL.createObjectURL(b); $("player").hidden = false;
    status(""); ready();
  }

  const drop = $("drop");
  drop.addEventListener("click", () => $("file").click());
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file").click(); } });
  $("file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) setAudio(f, f.name); });
  ["dragover", "dragenter"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) setAudio(f, f.name); });

  $("rec").addEventListener("click", async () => {
    if (recorder) return recorder.stop();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { return status("마이크를 쓸 수 없습니다. 브라우저 권한을 확인해 주세요.", true); }
    chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const type = recorder.mimeType || "audio/webm";
      recorder = null;
      $("rec").textContent = "● 마이크로 녹음"; $("rec").classList.remove("recording");
      setAudio(new Blob(chunks, { type }), "녹음." + (type.includes("mp4") ? "m4a" : "webm"));
    };
    recorder.start();
    $("rec").textContent = "■ 녹음 끝내기"; $("rec").classList.add("recording");
    status("녹음 중…");
  });

  const fmt = (t) => { const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}:${String(s).padStart(2, "0")}`; };
  const stamp = (t) => { const ms = Math.round(t * 1000); const p = (n, w = 2) => String(n).padStart(w, "0");
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };

  // Mark the words of `fixed` that are not in `raw` (word-level longest common subsequence).
  function markChanges(el, raw, fixed) {
    const a = raw.split(/\s+/), b = fixed.split(/\s+/);
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (j < b.length) {
      if (i < a.length && a[i] === b[j]) { el.append(b[j] + " "); i++; j++; }
      else if (i < a.length && dp[i + 1][j] >= dp[i][j + 1]) i++;
      else { const m = document.createElement("mark"); m.textContent = b[j]; el.append(m, " "); j++; }
    }
  }

  function show(d, secs) {
    last = d;
    $("result").hidden = false;
    $("text").textContent = d.text || "(인식된 말이 없습니다)";
    const c = d.correction || {};
    $("meta").textContent = `음성 ${fmt(d.duration || 0)} · ${secs.toFixed(1)}초 걸림`;
    $("changed").textContent = c.applied ? `· Solar가 ${c.segments_changed}개 구간을 고쳤습니다` : "· 보정 없음";
    const ol = $("segs"); ol.replaceChildren();
    for (const s of d.segments || []) {
      const li = document.createElement("li");
      const t = document.createElement("time"); t.textContent = `${fmt(s.start)} – ${fmt(s.end)}`;
      const p = document.createElement("div");
      if (s.raw_text) markChanges(p, s.raw_text, s.text); else p.textContent = s.text;
      li.append(t, p);
      if (s.raw_text) { const r = document.createElement("div"); r.className = "raw"; r.textContent = "보정 전: " + s.raw_text; li.append(r); }
      ol.append(li);
    }
    $("segBox").open = !!(c.applied && c.segments_changed);
  }

  $("go").addEventListener("click", async () => {
    const fd = new FormData();
    fd.append("file", blob, name);
    fd.append("model", "solar-transcribe");
    fd.append("response_format", "verbose_json");
    if ($("lang").value) fd.append("language", $("lang").value);
    if ($("hints").value.trim()) fd.append("prompt", $("hints").value.trim());
    if (!$("correct").checked) fd.append("correction", "false");
    $("go").disabled = true; status("전사하는 중…");
    const t0 = performance.now();
    try {
      const r = await fetch("/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + $("key").value.trim() }, body: fd });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((d.error && d.error.message) || `요청이 실패했습니다 (${r.status})`);
      show(d, (performance.now() - t0) / 1000); status("");
    } catch (e) { status(e.message || "요청이 실패했습니다.", true); }
    ready();
  });

  $("copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(last ? last.text : ""); status("복사했습니다."); } catch { status("복사하지 못했습니다.", true); }
  });
  $("srt").addEventListener("click", () => {
    if (!last) return;
    const srt = (last.segments || []).map((s, i) => `${i + 1}\n${stamp(s.start)} --> ${stamp(s.end)}\n${s.text}\n`).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([srt], { type: "application/x-subrip" }));
    a.download = (name.replace(/\.[^.]+$/, "") || "transcript") + ".srt";
    a.click(); URL.revokeObjectURL(a.href);
  });
})();
