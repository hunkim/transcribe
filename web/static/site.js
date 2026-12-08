// Shared by the demo page and the docs: light/dark theme, code tabs, copy buttons. Loaded in <head> so the
// theme is set before the first paint.
(() => {
  const root = document.documentElement;
  let saved = null;
  try { saved = localStorage.getItem("theme"); } catch {}
  root.dataset.theme = saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

  document.addEventListener("DOMContentLoaded", () => {
    const t = document.getElementById("theme");
    if (t) t.addEventListener("click", () => {
      root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("theme", root.dataset.theme); } catch {}
    });

    document.querySelectorAll(".code").forEach((box) => {
      const tabs = box.querySelectorAll("[data-tab]"), panes = box.querySelectorAll("pre");
      tabs.forEach((b) => b.addEventListener("click", () => {
        tabs.forEach((x) => x.setAttribute("aria-selected", String(x === b)));
        panes.forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
      }));
      const copy = box.querySelector(".copy");
      if (copy) copy.addEventListener("click", async () => {
        const pre = [...panes].find((p) => !p.hidden);
        try { await navigator.clipboard.writeText(pre.textContent); copy.textContent = "복사됨"; }
        catch { copy.textContent = "복사 실패"; }
        setTimeout(() => { copy.textContent = "복사"; }, 1400);
      });
    });
  });
})();
