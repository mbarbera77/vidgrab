/* VidGrab content script: overlays a download button (labeled with the video's
   duration) on every <video> element, and reports found videos to background. */

"use strict";

(() => {
  if (window.__vidgrabLoaded) return;
  window.__vidgrabLoaded = true;

  const buttons = new Map(); // video element -> button element
  let activeJob = null;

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

  function pageTitle() {
    return (document.title || location.hostname || "video").trim();
  }

  // Pick the best source for a <video>: prefer explicit <source> children with
  // the largest resolution hint, else the element's currentSrc/src.
  function bestDomSource(video) {
    const sources = [...video.querySelectorAll("source")];
    if (sources.length > 1) {
      const scored = sources.map((s) => {
        const url = s.src || s.getAttribute("src") || "";
        let score = parseInt(s.getAttribute("size") || "0", 10);
        if (!score) {
          const m = (url + " " + (s.getAttribute("label") || "")).match(/(\d{3,4})p/);
          if (m) score = parseInt(m[1], 10);
        }
        return { url, score };
      }).filter((s) => s.url);
      scored.sort((a, b) => b.score - a.score);
      if (scored[0]) return scored[0].url;
    }
    return video.currentSrc || video.src || "";
  }

  function reportVideo(video) {
    const src = bestDomSource(video);
    browser.runtime.sendMessage({
      type: "vidgrab:domVideo",
      src,
      duration: video.duration,
      width: video.videoWidth,
      height: video.videoHeight,
      title: pageTitle()
    }).catch(() => {});
  }

  function labelFor(video) {
    const d = fmtDuration(video.duration);
    return d ? `⬇ ${d}` : "⬇ Download";
  }

  async function onButtonClick(video, btn) {
    if (activeJob) return; // one at a time
    let src = bestDomSource(video);
    let url = /^https?:/i.test(src) ? src : null;

    if (!url) {
      // blob:/MSE playback — ask background for the best sniffed stream.
      const best = await browser.runtime.sendMessage({ type: "vidgrab:best" }).catch(() => null);
      if (best) url = best.url;
    }
    if (!url) {
      btn.textContent = "No stream found";
      btn.classList.add("vidgrab-error");
      setTimeout(() => { btn.textContent = labelFor(video); btn.classList.remove("vidgrab-error"); }, 3000);
      return;
    }

    btn.textContent = "Starting…";
    btn.classList.add("vidgrab-busy");
    const resp = await browser.runtime.sendMessage({
      type: "vidgrab:download", url, title: pageTitle()
    }).catch(() => null);
    if (resp && resp.jobId) {
      activeJob = { jobId: resp.jobId, btn, video };
    } else {
      btn.textContent = labelFor(video);
      btn.classList.remove("vidgrab-busy");
    }
  }

  function attachButton(video) {
    if (buttons.has(video)) return;
    // Skip tiny/invisible videos (tracking pixels, background loops < 5 s handled by duration check on click)
    const btn = document.createElement("button");
    btn.className = "vidgrab-btn";
    btn.type = "button";
    btn.textContent = labelFor(video);
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onButtonClick(video, btn);
    }, true);
    document.documentElement.appendChild(btn);
    buttons.set(video, btn);

    const update = () => {
      btn.textContent = activeJob && activeJob.video === video ? btn.textContent : labelFor(video);
      reportVideo(video);
      position(video, btn);
    };
    video.addEventListener("loadedmetadata", update);
    video.addEventListener("durationchange", update);
    if (video.readyState >= 1) update();
    position(video, btn);
  }

  function position(video, btn) {
    const r = video.getBoundingClientRect();
    const visible = r.width >= 100 && r.height >= 70 && r.bottom > 0 &&
      r.top < innerHeight && getComputedStyle(video).visibility !== "hidden";
    btn.style.display = visible ? "block" : "none";
    if (!visible) return;
    btn.style.top = `${Math.max(0, r.top + scrollY + 8)}px`;
    btn.style.left = `${Math.max(0, r.right + scrollX - btn.offsetWidth - 8)}px`;
  }

  function repositionAll() {
    for (const [video, btn] of buttons) {
      if (!video.isConnected) {
        btn.remove();
        buttons.delete(video);
        continue;
      }
      position(video, btn);
    }
  }

  function scan() {
    document.querySelectorAll("video").forEach(attachButton);
    repositionAll();
  }

  // progress + completion updates from background
  browser.runtime.onMessage.addListener((msg) => {
    if (!activeJob) {
      if (msg.type === "vidgrab:updated") scan();
      return;
    }
    if (msg.type === "vidgrab:progress" && msg.jobId === activeJob.jobId) {
      activeJob.btn.textContent = `⬇ ${msg.percent}%`;
    } else if (msg.type === "vidgrab:done" && msg.jobId === activeJob.jobId) {
      const { btn, video } = activeJob;
      activeJob = null;
      btn.classList.remove("vidgrab-busy");
      if (msg.error && msg.error !== "cancelled") {
        btn.textContent = "Failed — tap to retry";
        btn.classList.add("vidgrab-error");
        setTimeout(() => { btn.textContent = labelFor(video); btn.classList.remove("vidgrab-error"); }, 4000);
      } else {
        btn.textContent = "✓ Saved";
        setTimeout(() => { btn.textContent = labelFor(video); }, 3000);
      }
    } else if (msg.type === "vidgrab:updated") {
      scan();
    }
  });

  new MutationObserver(() => scan()).observe(document.documentElement, {
    childList: true, subtree: true
  });
  addEventListener("scroll", repositionAll, { passive: true, capture: true });
  addEventListener("resize", repositionAll, { passive: true });
  setInterval(repositionAll, 1000); // catch position changes MutationObserver misses

  scan();
})();
