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

  // Samples show only what the correction changed: one compact line per fix, with a few words around it.
  // Each line knows roughly when it is spoken (by its word position inside the segment).
  function renderFixes(box, segs, onPick) {
    const rows = [], CTX = 6;
    box.textContent = "";
    segs.filter((sg) => sg.raw).forEach((sg) => {
      const a = sg.raw.split(/\s+/).filter(Boolean), b = sg.text.split(/\s+/).filter(Boolean);
      const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      const ops = []; // [kind, word, index in raw]
      let i = 0, j = 0;
      while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) { ops.push(["same", b[j], i]); i++; j++; }
        else if (i < a.length && (j === b.length || dp[i + 1][j] >= dp[i][j + 1])) { ops.push(["del", a[i], i]); i++; }
        else { ops.push(["add", b[j], i]); j++; }
      }
      for (let k = 0; k < ops.length; k++) {
        if (ops[k][0] === "same") continue;
        let end = k;
        while (end + 1 < ops.length && ops[end + 1][0] !== "same") end++;
        const t = sg.start + (ops[k][2] / Math.max(1, a.length)) * (sg.end - sg.start);
        const row = el("div", "fixrow"), body = el("div", "fixbody");
        const from = Math.max(0, k - CTX), to = Math.min(ops.length, end + 1 + CTX);
        if (from > 0) body.append("… ");
        ops.slice(from, to).forEach(([kind, w], n) => { if (n) body.append(" "); body.append(kind === "same" ? w : el("mark", kind, w)); });
        if (to < ops.length) body.append(" …");
        row.append(el("div", "t", clock(t)), body);
        row.dataset.t = t;
        row.addEventListener("click", () => onPick(Math.max(sg.start, t - 2.5)));
        box.append(row); rows.push(row);
        k = end;
      }
    });
    if (!rows.length) box.append(el("p", "muted", "이 구간에서는 고친 곳이 없습니다."));
    return rows;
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
    $("go").disabled = busy || !(blob && (keyOf() || (demoOn && left !== 0)));
    $("go").hidden = !blob;
  }
  fetch("/v1/demo/quota").then((r) => r.json()).then((q) => { demoOn = q.enabled; left = q.remaining; ready(); }).catch(() => {});

  function setAudio(b, n, mic) {
    const cap = keyOf() ? 25 : 10;
    if (b.size > cap * 1024 * 1024) { status(`파일이 ${cap}MB를 넘습니다.`, true); return false; }
    blob = b; name = n;
    $("dropText").textContent = mic ? "또는 오디오 파일 올리기" : `${n} · ${(b.size / 1048576).toFixed(1)}MB`;
    $("player").src = URL.createObjectURL(b); $("player").hidden = false;
    status(""); ready();
    return true;
  }

  const drop = $("drop");
  drop.addEventListener("click", () => $("file").click());
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file").click(); } });
  $("file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f && setAudio(f, f.name)) run(); });
  ["dragover", "dragenter"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f && setAudio(f, f.name)) run(); });

  // ---- recorder: live waveform while speaking, transcription starts the moment recording stops ----
  const box = $("recbox"), scope = $("scope"), g = scope.getContext("2d");
  let actx = null, analyser = null, levels = [], raf = 0, recStart = 0, busy = false;
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  function sizeScope() {
    const dpr = window.devicePixelRatio || 1;
    scope.width = Math.round(scope.clientWidth * dpr); scope.height = Math.round(scope.clientHeight * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  // Bars scroll in from the right; each is the loudness of the last ~45 ms, mirrored around the middle.
  function draw() {
    const w = scope.clientWidth, h = scope.clientHeight, step = 5, n = Math.floor(w / step);
    g.clearRect(0, 0, w, h);
    const view = levels.slice(-n), off = n - view.length;
    for (let i = 0; i < n; i++) {
      const v = i >= off ? view[i - off] : 0, bh = Math.max(3, v * (h - 8));
      g.fillStyle = v > 0.02 ? css(i > n - 14 ? "--accent" : "--ink") : css("--line-2");
      g.beginPath(); g.roundRect(i * step, (h - bh) / 2, 3, bh, 1.5); g.fill();
    }
  }
  function tick() {
    const buf = new Uint8Array(analyser.fftSize);
    let last = 0;
    const loop = (t) => {
      raf = requestAnimationFrame(loop);
      if (t - last < 45) return;
      last = t;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (const b of buf) sum += ((b - 128) / 128) ** 2;
      levels.push(Math.min(1, Math.sqrt(sum / buf.length) * 4.5));
      if (levels.length > 400) levels.shift();
      draw();
      const sec = (performance.now() - recStart) / 1000;
      $("recLabel").textContent = clock(sec);
      if (sec > (keyOf() ? 1800 : 590)) recorder?.stop(); // stay inside the upload limits
    };
    raf = requestAnimationFrame(loop);
  }
  // ---- live preview: while recording, the audio so far is recognized every couple of seconds ----
  let liveText = "", liveTimer = 0, liveBusy = false;
  const LIVE_MAX_S = 120; // each pass re-reads the whole recording, so stop previewing long ones
  function showLive(text) {
    const old = liveText.split(/\s+/).filter(Boolean), now = text.split(/\s+/).filter(Boolean), p = $("liveText");
    let same = 0;
    while (same < old.length && same < now.length && old[same] === now[same]) same++;
    p.textContent = now.slice(0, same).join(" ");
    now.slice(same).forEach((w, i) => { // only the new or revised words fade in
      if (p.childNodes.length) p.append(" ");
      const sp = el("span", "w", w);
      sp.style.animationDelay = `${i * 40}ms`;
      p.append(sp);
    });
    liveText = text;
    $("empty").hidden = true; $("live").hidden = false;
  }
  function liveTag(msg, polish) { $("liveTag").lastChild.textContent = msg; $("liveTag").classList.toggle("polish", !!polish); }
  async function livePass() {
    const mine = recorder;
    if (!mine || liveBusy || !chunks.length) return;
    if ((performance.now() - recStart) / 1000 > LIVE_MAX_S) { if (liveText) liveTag("듣는 중 · 긴 녹음은 멈춘 뒤 전체가 나옵니다"); return; }
    liveBusy = true;
    try {
      const fd = new FormData();
      fd.append("file", new Blob(chunks, { type: mine.mimeType || "audio/webm" }), "live");
      if ($("lang").value) fd.append("language", $("lang").value);
      const r = await fetch("/v1/demo/partial", { method: "POST", headers: { "X-Demo": "1" }, body: fd });
      if (r.ok && recorder === mine) { const d = await r.json(); if (d.text) showLive(d.text); }
    } catch {}
    liveBusy = false;
  }

  function listening(msg, spin) {
    $("result").hidden = true; $("meta").hidden = true; $("empty").hidden = false; $("live").hidden = true;
    const p = $("emptyText");
    p.textContent = "";
    if (spin) p.append(el("span", "spinner"));
    p.append(msg);
  }
  async function toggleRec() {
    if (recorder) return recorder.stop();
    if (busy) return;
    if (!keyOf() && demoOn && left === 0) return status("오늘 무료 체험 10회를 모두 썼습니다. 아래에 Upstage API 키를 넣으면 계속 쓸 수 있습니다.", true);
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { return status("마이크를 쓸 수 없습니다. 브라우저의 마이크 권한을 확인해 주세요.", true); }
    chunks = []; levels = [];
    actx = new (window.AudioContext || window.webkitAudioContext)();
    analyser = actx.createAnalyser(); analyser.fftSize = 1024;
    actx.createMediaStreamSource(stream).connect(analyser);
    try { recorder = new MediaRecorder(stream, { audioBitsPerSecond: 32000 }); } catch { recorder = new MediaRecorder(stream); }
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      cancelAnimationFrame(raf); clearInterval(liveTimer);
      stream.getTracks().forEach((t) => t.stop());
      actx.close();
      const type = recorder.mimeType || "audio/webm", sec = (performance.now() - recStart) / 1000;
      recorder = null;
      box.classList.remove("recording");
      $("rec").setAttribute("aria-label", "녹음 시작");
      $("recLabel").textContent = "눌러서 말하기";
      $("recSub").hidden = false;
      if (sec < 0.6) { listening("말하면 여기에 글이 나옵니다."); return status("너무 짧습니다. 버튼을 누르고 말한 뒤 다시 눌러 주세요.", true); }
      if (setAudio(new Blob(chunks, { type }), "녹음." + (type.includes("mp4") ? "m4a" : "webm"), true)) run();
    };
    recStart = performance.now();
    recorder.start(1000); // a chunk every second, so the live preview has something to send
    liveText = ""; liveTag("듣는 중"); liveTimer = setInterval(livePass, 2000);
    box.classList.add("recording");
    $("rec").setAttribute("aria-label", "녹음 끝내고 전사하기");
    $("recSub").hidden = true;
    sizeScope(); tick(); status("");
    listening("듣고 있습니다. 다 말했으면 버튼을 다시 누르세요.");
  }
  $("rec").addEventListener("click", toggleRec);
  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest("input, textarea, select, button, summary, a, [role=button], audio")) return;
    e.preventDefault(); toggleRec();
  });
  sizeScope(); draw();
  addEventListener("resize", () => { sizeScope(); draw(); });
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  // Words fade in one after another, like text being typed out.
  function reveal(box, text) {
    box.textContent = "";
    text.split(/(\s+)/).forEach((w, i) => {
      if (!w.trim()) return box.append(w);
      const sp = el("span", "w", w);
      sp.style.animationDelay = `${Math.min(i * 14, 1600)}ms`;
      box.append(sp);
    });
  }

  // The result is one text: the corrected transcript, with each replaced word shown struck through just
  // before the word Solar put in its place.
  function renderResult(box, segs) {
    box.textContent = "";
    segs.forEach((sg) => {
      if (sg.raw == null) { if (box.childNodes.length) box.append(" "); return box.append(sg.text); }
      const a = sg.raw.split(/\s+/).filter(Boolean), b = sg.text.split(/\s+/).filter(Boolean);
      const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      const put = (w, cls) => { if (box.childNodes.length) box.append(" "); box.append(cls ? el("mark", cls, w) : w); };
      let i = 0, j = 0;
      while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) { put(b[j]); i++; j++; }
        else if (i < a.length && (j === b.length || dp[i + 1][j] >= dp[i][j + 1])) put(a[i++], "del");
        else put(b[j++], "add");
      }
    });
  }

  async function run() {
    if (!blob || busy) return;
    busy = true;
    const key = keyOf(), fd = new FormData();
    fd.append("file", blob, name || "audio.webm");
    fd.append("model", "solar-transcribe");
    fd.append("response_format", "verbose_json");
    if ($("lang").value) fd.append("language", $("lang").value);
    if ($("hints").value.trim()) fd.append("prompt", $("hints").value.trim());
    if (!$("fix").checked) fd.append("correction", "false");
    $("go").disabled = true;
    $("status").className = "status"; $("status").textContent = "";
    const hadLive = !$("live").hidden && !!liveText;
    if (hadLive) liveTag("Solar가 다듬는 중…", true); else listening("글로 옮기는 중…", true);
    box.classList.add("busy");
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
      const changed = d.correction.segments_changed > 0;
      if (!d.text) $("text").textContent = "(말소리를 찾지 못했습니다)";
      else if (changed) renderResult($("text"), segs);
      else if (hadLive) $("text").textContent = d.text;
      else reveal($("text"), d.text);
      $("legend").hidden = !changed;
      $("resTag").lastChild.textContent = !d.correction.applied ? "인식 결과 (보정 끔)" : changed ? `Solar 보정 결과 · ${d.correction.segments_changed}곳 고침` : "Solar 보정 결과 · 고칠 곳 없음";
      const meta = $("meta");
      meta.textContent = "";
      const item = (k, v) => { const s = el("span"); s.append(k + " ", el("b", "", v)); meta.append(s); };
      item("길이", clock(d.duration)); item("걸린 시간", `${took.toFixed(1)}초`); item("속도", `${Math.round(d.duration / took)}×`);
      item("보정", d.correction.applied ? `${d.correction.segments_changed}개 구간` : "끔");
      meta.hidden = false;
      $("empty").hidden = true; $("live").hidden = true; $("result").hidden = false;
      status("");
      // on a narrow screen the result sits below the controls: bring it into view
      if (matchMedia("(max-width: 900px)").matches) $("out").scrollIntoView({ block: "start", behavior: "smooth" });
    } catch (e) {
      listening("말하면 여기에 글이 나옵니다.");
      status(e.message || "요청에 실패했습니다.", true);
    }
    busy = false;
    box.classList.remove("busy");
    ready();
  }
  $("go").addEventListener("click", run);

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
    rows.forEach((r) => r.classList.toggle("on", !audio.paused && t >= r.dataset.t - 2.6 && t < +r.dataset.t + 3));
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
    rows = renderFixes($("sCmp"), s.segments, playFrom);
    chip("길이", `${Math.round(s.duration)}초`); chip("고친 곳", `${rows.length}곳`);
    $("sHint").textContent = "힌트: " + data.hint;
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
