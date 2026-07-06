# VidGrab — video downloader for Firefox on Android

Download any video from any site, at the highest available quality, with the
video's duration shown right on the download button so you know you grabbed
the right one.

## Features

- **Overlay button on every video** — a `⬇ 12:34`-style button floats over each
  `<video>` on the page; the label is the video's duration.
- **Automatic best quality** — for HLS streams the master playlist is parsed and
  the highest-resolution variant is chosen; for multi-source `<video>` tags the
  largest resolution wins.
- **Network sniffer** — catches videos even when the player hides them
  (direct MP4/WebM files and `.m3u8` HLS streams), including blob:/MSE players.
- **HLS assembly** — stream segments are fetched, AES-128-encrypted segments are
  decrypted, and everything is stitched into a single `.mp4` (fMP4) or `.ts`
  file with live progress on the button.
- **Toolbar popup** — lists every video detected on the page with type, quality,
  size, and a duration-labeled download button.

Not supported: DRM-protected content (Widevine, SAMPLE-AES) and DASH-only
streams (most sites that use DASH also expose HLS, which works).

## Installing on Firefox for Android

Firefox for Android only installs **signed** extensions, so there are two routes:

### Route A — sign it once, install anywhere (recommended, free)

1. Create API credentials at https://addons.mozilla.org/developers/addon/api/key/
2. On your PC:
   ```
   npm install -g web-ext
   web-ext sign --channel=unlisted --api-key=YOUR_KEY --api-secret=YOUR_SECRET
   ```
   This uploads the extension to Mozilla for automated signing (self-distributed,
   it is NOT published publicly) and drops a signed `.xpi` in `web-ext-artifacts/`.
3. Copy the `.xpi` to your phone (or serve it / put it in Drive).
4. On the phone: **Settings → About Firefox → tap the Firefox logo 5 times**
   (enables the debug menu) → go back → **Install extension from file** → pick
   the `.xpi`.

### Route B — Firefox Nightly, no signing

1. Install **Firefox Nightly** from the Play Store.
2. `about:config` → set `xpinstall.signatures.required` to `false`.
3. Open the unsigned `.zip`/`.xpi` from this repo's Releases and install.

### Developing / quick test from your PC

With the phone on USB debugging (adb):

```
web-ext run --target firefox-android --android-device <device-id> --firefox-apk org.mozilla.fenix
```

## Usage

1. Open any page with a video and start playing it for a second or two
   (this lets the sniffer see the stream and read the duration).
2. Tap the `⬇ 12:34` button on the video, **or** open the extension from the
   browser menu to see all detected videos.
3. Streams show live percent progress on the button while segments download;
   the finished file lands in your regular Downloads folder.

## Notes

- Respect copyright and each site's terms of service. This tool is for
  downloading videos you have the right to save.
- HLS streams that only offer MPEG-TS segments are saved as `.ts` — VLC and
  most Android players handle them fine.
