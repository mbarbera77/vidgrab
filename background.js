/* VidGrab background: sniffs media requests, resolves quality/duration,
   and performs downloads (direct files + HLS assembly). */

"use strict";

// ---------------------------------------------------------------------------
// Per-tab media catalog
// ---------------------------------------------------------------------------

/** tabId -> Map<canonicalUrl, MediaItem>
 * MediaItem = {
 *   url, kind: 'file'|'hls'|'dash', contentType, size, duration,
 *   width, height, bandwidth, title, fromDom, variantOf, downloadable
 * }
 */
const tabMedia = new Map();

/** urls we've already probed for duration/variants, to avoid re-fetching */
const probed = new Set();

/** active HLS download jobs: jobId -> {cancelled} */
const jobs = new Map();
let nextJobId = 1;

const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v|avi|3gp|ogv)(\?|#|$)/i;
const HLS_EXT = /\.m3u8(\?|#|$)/i;
const DASH_EXT = /\.mpd(\?|#|$)/i;
const SEGMENT_HINT = /(\bseg(ment)?[-_]?\d+|\bchunk|\bfrag(ment)?[-_]?\d+|\.ts(\?|#|$)|\.m4s(\?|#|$))/i;

const VIDEO_CT = /^video\//i;
const HLS_CT = /mpegurl/i; // application/vnd.apple.mpegurl, application/x-mpegURL, audio/mpegurl
const DASH_CT = /dash\+xml/i;

function mediaFor(tabId) {
  if (!tabMedia.has(tabId)) tabMedia.set(tabId, new Map());
  return tabMedia.get(tabId);
}

function canonical(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

function upsert(tabId, item) {
  if (tabId < 0) return null;
  const map = mediaFor(tabId);
  const key = canonical(item.url);
  const existing = map.get(key);
  if (existing) {
    // merge: keep best-known metadata
    for (const k of Object.keys(item)) {
      if (item[k] !== undefined && item[k] !== null && item[k] !== "" &&
          (existing[k] === undefined || existing[k] === null || existing[k] === "" || existing[k] === 0)) {
        existing[k] = item[k];
      }
    }
    return existing;
  }
  item.url = key;
  if (item.downloadable === undefined) item.downloadable = item.kind !== "dash";
  map.set(key, item);
  notifyTab(tabId);
  return item;
}

function notifyTab(tabId) {
  browser.tabs.sendMessage(tabId, { type: "vidgrab:updated" }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Network sniffing
// ---------------------------------------------------------------------------

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    const { tabId, url, responseHeaders, statusCode } = details;
    if (tabId < 0 || statusCode >= 400) return;

    let contentType = "";
    let size = 0;
    for (const h of responseHeaders || []) {
      const n = h.name.toLowerCase();
      if (n === "content-type") contentType = h.value || "";
      else if (n === "content-length") size = parseInt(h.value, 10) || 0;
    }

    const isHls = HLS_EXT.test(url) || HLS_CT.test(contentType);
    const isDash = DASH_EXT.test(url) || DASH_CT.test(contentType);
    const isFile = VIDEO_EXT.test(url) || VIDEO_CT.test(contentType);

    if (!isHls && !isDash && !isFile) return;
    // Skip individual stream segments — we want manifests and whole files.
    if (isFile && SEGMENT_HINT.test(url)) return;
    // Tiny video/* responses are usually probes/ads-beacons, not videos.
    if (isFile && size > 0 && size < 200 * 1024) return;

    const kind = isHls ? "hls" : isDash ? "dash" : "file";
    const item = upsert(tabId, { url, kind, contentType, size });
    if (item && kind === "hls") probeHls(tabId, item.url);
    if (item && kind === "file") probeFileDuration(tabId, item.url);
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "object", "other"] },
  ["responseHeaders"]
);

browser.tabs.onRemoved.addListener((tabId) => tabMedia.delete(tabId));
browser.webNavigation && browser.webNavigation.onCommitted?.addListener?.((d) => {
  if (d.frameId === 0 && d.transitionType !== "auto_subframe") tabMedia.delete(d.tabId);
});
// Fallback if webNavigation permission is absent: clear on main-frame load.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && changeInfo.url) tabMedia.delete(tabId);
});

// ---------------------------------------------------------------------------
// HLS parsing / probing
// ---------------------------------------------------------------------------

function resolveUrl(base, rel) {
  try { return new URL(rel, base).href; } catch { return rel; }
}

function parseAttrs(line) {
  // parses KEY=VALUE,KEY="VAL,UE" attribute lists
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[2];
  }
  return attrs;
}

function parseMasterPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
    let uri = "";
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (l && !l.startsWith("#")) { uri = l; break; }
    }
    if (!uri) continue;
    let width = 0, height = 0;
    if (attrs.RESOLUTION) {
      const [w, h] = attrs.RESOLUTION.split("x").map((n) => parseInt(n, 10));
      width = w || 0; height = h || 0;
    }
    variants.push({
      url: resolveUrl(baseUrl, uri),
      bandwidth: parseInt(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || "0", 10),
      width, height,
      codecs: attrs.CODECS || ""
    });
  }
  return variants;
}

function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let duration = 0;
  let mapUri = null;
  let key = null; // {method, uri, iv}
  let mediaSequence = 0;
  let pendingDur = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = parseInt(line.split(":")[1], 10) || 0;
    } else if (line.startsWith("#EXTINF:")) {
      pendingDur = parseFloat(line.slice(8)) || 0;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) mapUri = resolveUrl(baseUrl, attrs.URI);
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-KEY:".length));
      if (attrs.METHOD === "NONE") key = null;
      else key = {
        method: attrs.METHOD,
        uri: attrs.URI ? resolveUrl(baseUrl, attrs.URI) : null,
        iv: attrs.IV || null
      };
    } else if (line && !line.startsWith("#")) {
      segments.push({
        url: resolveUrl(baseUrl, line),
        duration: pendingDur,
        key,
        seq: mediaSequence + segments.length
      });
      duration += pendingDur;
      pendingDur = 0;
    }
  }
  return { segments, duration, mapUri };
}

async function fetchText(url) {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/** Resolve an HLS url: find best variant, compute duration, mark item. */
async function probeHls(tabId, url) {
  if (probed.has(url)) return;
  probed.add(url);
  try {
    const text = await fetchText(url);
    const map = mediaFor(tabId);
    const item = map.get(canonical(url));
    if (!item) return;

    if (text.includes("#EXT-X-STREAM-INF")) {
      // master playlist: pick highest quality variant
      const variants = parseMasterPlaylist(text, url);
      if (!variants.length) return;
      variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
      const best = variants[0];
      item.width = best.width;
      item.height = best.height;
      item.bandwidth = best.bandwidth;
      item.bestVariant = best.url;
      // Hide any variant playlists sniffed separately so the list stays clean.
      for (const v of variants) {
        const dupe = map.get(canonical(v.url));
        if (dupe) dupe.variantOf = item.url;
      }
      const mediaText = await fetchText(best.url);
      const parsed = parseMediaPlaylist(mediaText, best.url);
      item.duration = Math.round(parsed.duration);
      if (parsed.segments.some((s) => s.key && s.key.method && s.key.method !== "AES-128")) {
        item.downloadable = false; // DRM (SAMPLE-AES etc.)
        item.drm = true;
      }
    } else if (text.includes("#EXTINF")) {
      const parsed = parseMediaPlaylist(text, url);
      item.duration = Math.round(parsed.duration);
      item.bestVariant = url;
      if (parsed.segments.some((s) => s.key && s.key.method && s.key.method !== "AES-128")) {
        item.downloadable = false;
        item.drm = true;
      }
    }
    notifyTab(tabId);
  } catch (e) {
    // playlist not reachable from background — leave item as-is
  }
}

/** Get duration of a direct video file by loading only its metadata. */
function probeFileDuration(tabId, url) {
  if (probed.has(url)) return;
  probed.add(url);
  try {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    const cleanup = () => { v.removeAttribute("src"); v.load(); };
    v.addEventListener("loadedmetadata", () => {
      const map = tabMedia.get(tabId);
      const item = map && map.get(canonical(url));
      if (item && isFinite(v.duration) && v.duration > 0) {
        item.duration = Math.round(v.duration);
        if (v.videoWidth) { item.width = v.videoWidth; item.height = v.videoHeight; }
        notifyTab(tabId);
      }
      cleanup();
    }, { once: true });
    v.addEventListener("error", cleanup, { once: true });
    v.src = url;
  } catch { /* background probing is best-effort */ }
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

function sanitizeFilename(name) {
  return (name || "video")
    .replace(/[\\/:*?"<>|#%&{}$!'@+`=]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "video";
}

async function downloadDirect(url, title) {
  let ext = "mp4";
  const m = url.match(VIDEO_EXT);
  if (m) ext = m[1].toLowerCase();
  const filename = `${sanitizeFilename(title)}.${ext}`;
  return browser.downloads.download({ url, filename });
}

function parseHexIv(iv) {
  const hex = iv.replace(/^0x/i, "").padStart(32, "0");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function seqIv(seq) {
  const iv = new Uint8Array(16);
  const dv = new DataView(iv.buffer);
  dv.setUint32(12, seq >>> 0);
  return iv;
}

async function downloadHls(tabId, item, title, jobId) {
  const job = jobs.get(jobId);
  const playlistUrl = item.bestVariant || item.url;
  const text = await fetchText(playlistUrl);
  const { segments, mapUri } = parseMediaPlaylist(text, playlistUrl);
  if (!segments.length) throw new Error("Empty HLS playlist");

  const chunks = [];
  if (mapUri) {
    const res = await fetch(mapUri, { credentials: "include" });
    chunks.push(await res.arrayBuffer());
  }

  const keyCache = new Map();
  async function getKey(uri) {
    if (!keyCache.has(uri)) {
      const res = await fetch(uri, { credentials: "include" });
      const raw = await res.arrayBuffer();
      keyCache.set(uri, await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"]));
    }
    return keyCache.get(uri);
  }

  for (let i = 0; i < segments.length; i++) {
    if (job && job.cancelled) throw new Error("cancelled");
    const seg = segments[i];
    const res = await fetch(seg.url, { credentials: "include" });
    if (!res.ok) throw new Error(`Segment ${i + 1}/${segments.length} failed: HTTP ${res.status}`);
    let buf = await res.arrayBuffer();

    if (seg.key && seg.key.method === "AES-128" && seg.key.uri) {
      const cryptoKey = await getKey(seg.key.uri);
      const iv = seg.key.iv ? parseHexIv(seg.key.iv) : seqIv(seg.seq);
      buf = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, buf);
    }
    chunks.push(buf);
    reportProgress(tabId, jobId, item.url, Math.round(((i + 1) / segments.length) * 100));
  }

  const fmp4 = !!mapUri || /\.(m4s|mp4)(\?|#|$)/i.test(segments[0].url);
  const ext = fmp4 ? "mp4" : "ts";
  const blob = new Blob(chunks, { type: fmp4 ? "video/mp4" : "video/mp2t" });
  const blobUrl = URL.createObjectURL(blob);
  const filename = `${sanitizeFilename(title)}.${ext}`;
  const id = await browser.downloads.download({ url: blobUrl, filename });
  // Revoke once the download completes so the blob isn't held forever.
  const onChanged = (delta) => {
    if (delta.id === id && delta.state &&
        (delta.state.current === "complete" || delta.state.current === "interrupted")) {
      URL.revokeObjectURL(blobUrl);
      browser.downloads.onChanged.removeListener(onChanged);
    }
  };
  browser.downloads.onChanged.addListener(onChanged);
  return id;
}

function reportProgress(tabId, jobId, url, percent) {
  const msg = { type: "vidgrab:progress", jobId, url, percent };
  browser.tabs.sendMessage(tabId, msg).catch(() => {});
  browser.runtime.sendMessage(msg).catch(() => {});
}

function reportDone(tabId, jobId, url, error) {
  const msg = { type: "vidgrab:done", jobId, url, error: error || null };
  browser.tabs.sendMessage(tabId, msg).catch(() => {});
  browser.runtime.sendMessage(msg).catch(() => {});
}

// ---------------------------------------------------------------------------
// Messages from content scripts and popup
// ---------------------------------------------------------------------------

browser.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender.tab ? sender.tab.id : msg.tabId;

  if (msg.type === "vidgrab:domVideo") {
    // Content script found a <video>. Merge its metadata (duration is authoritative).
    const { src, duration, width, height, title } = msg;
    if (src && /^https?:/i.test(src)) {
      const kind = HLS_EXT.test(src) ? "hls" : DASH_EXT.test(src) ? "dash" : "file";
      const item = upsert(tabId, {
        url: src, kind, fromDom: true, title,
        duration: duration && isFinite(duration) ? Math.round(duration) : undefined,
        width, height
      });
      if (item && kind === "hls") probeHls(tabId, item.url);
    } else if (duration && isFinite(duration)) {
      // blob:/MSE video — attach its duration to a sniffed stream missing one.
      const map = mediaFor(tabId);
      const candidates = [...map.values()].filter((it) => !it.duration && it.kind !== "dash" && !it.variantOf);
      if (candidates.length === 1) {
        candidates[0].duration = Math.round(duration);
        candidates[0].title = candidates[0].title || title;
        notifyTab(tabId);
      }
    }
    return;
  }

  if (msg.type === "vidgrab:list") {
    const map = tabMedia.get(tabId);
    const items = map ? [...map.values()].filter((it) => !it.variantOf) : [];
    // best first: resolution, then size
    items.sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((b.size || 0) - (a.size || 0)));
    return Promise.resolve(items);
  }

  if (msg.type === "vidgrab:best") {
    // Best downloadable item for a tab (used by the overlay button on blob: videos).
    const map = tabMedia.get(tabId);
    const items = map ? [...map.values()].filter((it) => !it.variantOf && it.downloadable) : [];
    items.sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((b.size || 0) - (a.size || 0)));
    return Promise.resolve(items[0] || null);
  }

  if (msg.type === "vidgrab:download") {
    const map = tabMedia.get(tabId);
    let item = map && map.get(canonical(msg.url));
    if (!item) {
      // direct download of a DOM-only URL never sniffed
      item = { url: msg.url, kind: HLS_EXT.test(msg.url) ? "hls" : "file", downloadable: true };
    }
    const title = sanitizeFilename(msg.title || item.title || "video");
    const jobId = nextJobId++;
    jobs.set(jobId, { cancelled: false });

    (async () => {
      try {
        if (item.kind === "hls") await downloadHls(tabId, item, title, jobId);
        else await downloadDirect(item.url, title);
        reportDone(tabId, jobId, item.url, null);
      } catch (e) {
        reportDone(tabId, jobId, item.url, e.message || String(e));
      } finally {
        jobs.delete(jobId);
      }
    })();

    return Promise.resolve({ jobId });
  }

  if (msg.type === "vidgrab:cancel") {
    const job = jobs.get(msg.jobId);
    if (job) job.cancelled = true;
    return;
  }
});
