"use strict";

const listEl = document.getElementById("list");
let tabId = null;
const jobButtons = new Map(); // jobId -> button

function fmtDuration(sec) {
  if (!isFinite(sec) || sec <= 0) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtSize(bytes) {
  if (!bytes) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`;
}

function render(items) {
  listEl.innerHTML = "";
  if (!items.length) {
    listEl.innerHTML = `<p class="empty">No videos detected yet.<br>
      Play the video for a moment, then reopen this menu.</p>`;
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "item";

    const meta = document.createElement("div");
    meta.className = "meta";
    const kind = item.kind === "hls" ? "Stream" : item.kind === "dash" ? "DASH" : "File";
    const quality = [
      item.height ? `${item.height}p` : "",
      fmtSize(item.size)
    ].filter(Boolean).join(" · ");
    meta.innerHTML = `<span class="kind"></span><span class="quality"></span><div class="url"></div>`;
    meta.querySelector(".kind").textContent = kind;
    meta.querySelector(".quality").textContent = quality || "best quality";
    meta.querySelector(".url").textContent = item.url;

    const btn = document.createElement("button");
    btn.className = "dl";
    const dur = fmtDuration(item.duration);
    if (!item.downloadable) {
      btn.textContent = item.drm ? "DRM 🔒" : "Unsupported";
      btn.disabled = true;
    } else {
      btn.textContent = dur ? `⬇ ${dur}` : "⬇ Download";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Starting…";
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const resp = await browser.runtime.sendMessage({
          type: "vidgrab:download",
          tabId,
          url: item.url,
          title: tabs[0] ? tabs[0].title : "video"
        }).catch(() => null);
        if (resp && resp.jobId) {
          jobButtons.set(resp.jobId, { btn, dur });
        } else {
          btn.disabled = false;
          btn.textContent = dur ? `⬇ ${dur}` : "⬇ Download";
        }
      });
    }

    row.appendChild(meta);
    row.appendChild(btn);
    listEl.appendChild(row);
  }
}

async function refresh() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tabs.length) return;
  tabId = tabs[0].id;
  const items = await browser.runtime.sendMessage({ type: "vidgrab:list", tabId });
  render(items || []);
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === "vidgrab:progress" && jobButtons.has(msg.jobId)) {
    jobButtons.get(msg.jobId).btn.textContent = `⬇ ${msg.percent}%`;
  } else if (msg.type === "vidgrab:done" && jobButtons.has(msg.jobId)) {
    const { btn, dur } = jobButtons.get(msg.jobId);
    jobButtons.delete(msg.jobId);
    btn.disabled = false;
    btn.textContent = msg.error ? "Failed — retry" : "✓ Saved";
    if (!msg.error) setTimeout(() => { btn.textContent = dur ? `⬇ ${dur}` : "⬇ Download"; }, 3000);
  }
});

refresh();
