// Demo page for Solar Transcribe: the try-it box (keyless demo endpoint, or the visitor's own key against the
// public API) and the lecture samples with raw vs corrected transcripts.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
  const stamp = (t) => { const ms = Math.round(t * 1000), p = (n, w = 2) => String(n).padStart(w, "0");
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };

  // decorative waveform in the hero
  const wave = $("wave");
  for (let i = 0; i < 64; i++) {
    const b = document.createElement("i");
    b.style.setProperty("--h", `${Math.round(22 + 70 * Math.abs(Math.sin(i * 0.41) * Math.cos(i * 0.13)))}%`);
    b.style.animationDelay = `${-(i * 0.09).toFixed(2)}s`;
    wave.appendChild(b);
  }

  // Word-level diff (longest common subsequence): fills `rawEl` with the raw text, marking words that were
  // replaced, and `fixEl` with the corrected text, marking the new words.
  function renderDiff(rawEl, fixEl, raw, fixed) {
    const a = raw.split(/\s+/).filter(Boolean), b = fixed.split(/\s+/).filter(Boolean);
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const put = (parent, word, cls) => {
      if (parent.childNodes.length) parent.append(" ");
      if (cls) parent.append(el("mark", cls, word)); else parent.append(word);
    };
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { put(rawEl, a[i++]); put(fixEl, b[j++]); }
      else if (j < b.length && (i === a.length || dp[i][j + 1] >= dp[i + 1][j])) put(fixEl, b[j++], "add");
      else put(rawEl, a[i++], "del");
    }
  }

  // The three-column comparison: time, raw, corrected. Returns the row elements.
  function renderCompare(box, segs, onPick) {
    box.textContent = "";
    box.append(el("div", "h", ""), el("div", "h", "인식 원본"), el("div", "h", "Solar 보정"));
    return segs.map((s) => {
      const row = el("div", "row"), raw = el("div", "raw"), fix = el("div", "fix");
      row.append(el("div", "t", clock(s.start)), raw, fix);
      renderDiff(raw, fix, s.raw ?? s.text, s.text);
      if (onPick) row.addEventListener("click", () => onPick(s));
      box.append(row);
      return row;
    });
  }

  // ---- try it ----
  let blob = null, name = "", last = null, recorder = null, chunks = [], left = null, demoOn = true;
  const keyOf = () => $("key").value.trim();
  try { $("key").value = sessionStorage.getItem("upstageKey") || ""; } catch {}
  $("key").addEventListener("input", () => { try { sessionStorage.setItem("upstageKey", keyOf()); } catch {} ready(); });

  const status = (msg, err) => { $("status").textContent = msg; $("status").className = err ? "status error" : "status"; };
  function ready() {
    const q = $("quota");
    q.textContent = "";
    if (keyOf()) q.append("내 키로 호출합니다");
    else if (!demoOn) q.append("지금은 무료 체험이 꺼져 있습니다. 아래에 키를 넣어 주세요.");
    else if (left != null) { q.append("무료 체험 오늘 "); q.append(el("b", "", `${left}회`)); q.append(" 남음"); }
    $("go").disabled = !(blob && (keyOf() || (demoOn && left !== 0)));
  }
  fetch("/v1/demo/quota").then((r) => r.json()).then((q) => { demoOn = q.enabled; left = q.remaining; ready(); }).catch(() => {});

  function setAudio(b, n) {
    const cap = keyOf() ? 25 : 10;
    if (b.size > cap * 1024 * 1024) return status(`파일이 ${cap}MB를 넘습니다.`, true);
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
      $("rec").textContent = "마이크로 녹음"; $("rec").classList.remove("recording");
      setAudio(new Blob(chunks, { type }), "녹음." + (type.includes("mp4") ? "m4a" : "webm"));
    };
    recorder.start();
    $("rec").textContent = "녹음 끝내기"; $("rec").classList.add("recording");
    status("녹음 중…");
  });

  function show(view) {
    document.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === view)));
    $("text").hidden = view !== "text"; $("cmp").hidden = view !== "cmp";
  }
  document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));

  $("go").addEventListener("click", async () => {
    if (!blob) return;
    const key = keyOf(), fd = new FormData();
    fd.append("file", blob, name || "audio.webm");
    fd.append("model", "solar-transcribe");
    fd.append("response_format", "verbose_json");
    if ($("lang").value) fd.append("language", $("lang").value);
    if ($("hints").value.trim()) fd.append("prompt", $("hints").value.trim());
    if (!$("fix").checked) fd.append("correction", "false");
    $("go").disabled = true;
    $("status").className = "status"; $("status").textContent = "";
    $("status").append(el("span", "spinner"), "전사하는 중…");
    const t0 = performance.now();
    try {
      const r = key
        ? await fetch("/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + key }, body: fd })
        : await fetch("/v1/demo/transcriptions", { method: "POST", headers: { "X-Demo": "1" }, body: fd });
      const rem = r.headers.get("x-demo-remaining");
      if (rem != null) left = Number(rem);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 429 && !key) left = d.error?.code === "demo_quota_exceeded" ? 0 : left;
        const ko = { demo_quota_exceeded: "오늘 무료 체험 10회를 모두 썼습니다. 아래에 Upstage API 키를 넣으면 계속 쓸 수 있습니다.",
          audio_too_long: "무료 체험은 10분까지 받습니다. 더 긴 녹음은 Upstage API 키로 써 주세요.",
          invalid_api_key: "Upstage API 키가 올바르지 않습니다.", too_many_requests: "지금 요청이 많습니다. 잠시 뒤 다시 해 주세요.",
          payload_too_large: "파일이 너무 큽니다.", service_unavailable: "전사 서버가 잠시 쉬고 있습니다. 조금 뒤 다시 해 주세요." };
        throw new Error(ko[d.error?.code] || d.error?.message || `요청 실패 (${r.status})`);
      }
      last = d;
      const took = (performance.now() - t0) / 1000, segs = d.segments.map((s) => ({ start: s.start, end: s.end, text: s.text, raw: s.raw_text }));
      $("text").textContent = d.text || "(말소리를 찾지 못했습니다)";
      renderCompare($("cmp"), segs);
      const meta = $("meta");
      meta.textContent = "";
      const item = (k, v) => { const s = el("span"); s.append(k + " ", el("b", "", v)); meta.append(s); };
      item("길이", clock(d.duration)); item("걸린 시간", `${took.toFixed(1)}초`); item("속도", `${Math.round(d.duration / took)}×`);
      item("보정", d.correction.applied ? `${d.correction.segments_changed}개 구간` : "끔");
      meta.hidden = false;
      $("empty").hidden = true; $("result").hidden = false;
      show(d.correction.segments_changed ? "cmp" : "text");
      status("");
    } catch (e) {
      status(e.message || "요청에 실패했습니다.", true);
    }
    ready();
  });

  $("copy").addEventListener("click", async () => {
    if (!last) return;
    try { await navigator.clipboard.writeText(last.text); $("copy").textContent = "복사됨"; } catch { $("copy").textContent = "복사 실패"; }
    setTimeout(() => { $("copy").textContent = "복사"; }, 1400);
  });
  $("srt").addEventListener("click", () => {
    if (!last) return;
    const srt = last.segments.map((s, i) => `${i + 1}\n${stamp(s.start)} --> ${stamp(s.end)}\n${s.text}\n`).join("\n");
    const a = el("a");
    a.href = URL.createObjectURL(new Blob([srt], { type: "application/x-subrip" }));
    a.download = (name.replace(/\.[^.]+$/, "") || "transcript") + ".srt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  // ---- lecture samples ----
  const audio = new Audio(), PLAY = "M7 4.5v15l13-7.5z", PAUSE = "M6.5 4.5h4v15h-4zM13.5 4.5h4v15h-4z";
  let cur = null, rows = [], urls = {};
  audio.preload = "none";
  const setIcon = () => { $("ppIcon").setAttribute("d", audio.paused ? PLAY : PAUSE); $("pp").setAttribute("aria-label", audio.paused ? "재생" : "멈춤"); };
  ["play", "pause", "ended"].forEach((t) => audio.addEventListener(t, setIcon));
  audio.addEventListener("timeupdate", () => {
    if (!cur) return;
    const t = audio.currentTime;
    $("barFill").style.width = `${Math.min(100, (t / cur.duration) * 100)}%`;
    $("tNow").textContent = clock(t);
    let on = -1;
    cur.segments.forEach((s, i) => { if (t >= s.start - 0.05) on = i; });
    rows.forEach((r, i) => r.classList.toggle("on", i === on));
  });

  // Audio is fetched whole and played from a blob URL, so seeking works without byte-range requests.
  async function load(s) {
    if (!urls[s.id]) urls[s.id] = URL.createObjectURL(await (await fetch(s.audio)).blob());
    if (audio.dataset.id !== s.id) { audio.src = urls[s.id]; audio.dataset.id = s.id; }
  }
  async function playFrom(t) {
    if (!cur) return;
    try { await load(cur); if (t != null) audio.currentTime = t; await audio.play(); } catch {}
  }
  $("pp").addEventListener("click", () => (audio.paused ? playFrom(null) : audio.pause()));
  $("bar").addEventListener("click", (e) => { if (cur) playFrom(((e.clientX - $("bar").getBoundingClientRect().left) / $("bar").clientWidth) * cur.duration); });

  function pick(data, s) {
    audio.pause(); audio.removeAttribute("src"); audio.dataset.id = "";
    cur = s;
    document.querySelectorAll("#samplePills button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.id === s.id)));
    $("sTitle").textContent = s.title;
    $("sSub").textContent = s.source;
    $("tNow").textContent = "0:00"; $("tEnd").textContent = clock(s.duration); $("barFill").style.width = "0";
    const chips = $("sChips");
    chips.textContent = "";
    const chip = (k, v) => { const c = el("span", "chip"); c.append(k + " ", el("b", "", v)); chips.append(c); };
    chip("길이", `${Math.round(s.duration)}초`); chip("고친 구간", `${s.segments.filter((x) => x.raw).length}개`); chip("힌트", data.hint);
    rows = renderCompare($("sCmp"), s.segments, (seg) => playFrom(seg.start));
    setIcon();
  }
  fetch("/static/samples/samples.json").then((r) => r.json()).then((data) => {
    const pills = $("samplePills");
    data.samples.forEach((s) => {
      const b = el("button", "", s.short);
      b.type = "button"; b.dataset.id = s.id; b.setAttribute("role", "tab");
      b.addEventListener("click", () => pick(data, s));
      pills.append(b);
    });
    pick(data, data.samples[0]);
  }).catch(() => { $("sTitle").textContent = "샘플을 불러오지 못했습니다."; });
})();
