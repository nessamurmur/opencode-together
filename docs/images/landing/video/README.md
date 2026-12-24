# Build the landing video

Use Node 24, npm, Google Chrome, Bash, jq and FFmpeg 7 with ffprobe, x264, VP9, Opus and WebP support. Run all commands in this directory. To use an installed Chromium instead of Chrome, set `CHROMIUM_PATH` to its executable. When serving the repository over local HTTP, set `SCENE_URL` to the served `scene.html` for the renderer and `SITE_URL` to the served `site/` directory for the playback test.

## Check reduced-motion playback

Run `npm ci && node reduced-motion.mjs`. Playwright checks that keyboard focus stays visible when the browser cannot resolve the outline colour. It also checks that the video starts paused and English captions appear when you press Space. It compares both the caption text and the spoken parts of the transcript to the narration in the script.

## Render the silent cut

```sh
npm ci && npm run render
```

The output is `out/silent.mp4`, 59 seconds at 1920 × 1080 and 30 fps. Chrome reads the dark theme from `site/tokens.css`. The renderer waits for the bundled Inter Tight and IBM Plex Mono fonts. To preview individual seconds, run `node render.mjs 6.4 37 49` and open the JPEGs in `out/`.

[Script](script.md) supplies the start times. Keep the beat order in [scene.html](scene.html) and the [storyboard](storyboard.md) in sync. The renderer checks the lines against the exact narration. See [claims](claims.md) before changing copy.

## Mix the site files

The source tracks are `audio/voice.mp3` and `audio/music.mp3`. The narrator is ElevenLabs "Cassie - Warm & Engaging Narrator" (American English, `eleven_multilingual_v2`).

The table in `mux.sh` splits the recording at pauses. Each row gives the end time in the source in seconds and the start time in the cut in milliseconds. The next line starts where the previous one ended in the source. A dash in the second column leaves out that piece of the recording. The remaining pauses give viewers time to read the screen without changing the voice speed. The music starts 1.06 seconds into the track and fades out over the last 1.5 seconds of the video.

```sh
npm run mux
```

The voice controls a sidechain compressor on the music. Two-pass loudness normalization targets −16 LUFS integrated with a −1.8 dBTP ceiling for codec headroom. `mux.sh` measures both encoded tracks and writes the summaries to `out/ebur128.txt`. The committed [ebur128.txt](ebur128.txt) is a copy of that output because Git ignores `out/`. After a rebuild, run `cp out/ebur128.txt ebur128.txt` to refresh it.

This writes the 1280 × 720 files `landing.mp4` (H.264/AAC, faststart), `landing.webm` (VP9/Opus) and `landing-poster.webp` in `site/assets/`. For a local preview, use `ASSETS=out/preview npm run mux`.

Check pauses in the edited voice with `ffmpeg -i out/voice.wav -af silencedetect=n=-40dB:d=0.2 -f null -`. If you change the timing, update the beat starts and the [captions](../../../../site/assets/landing.vtt). Keep the full transcript in [the page](../../../../site/index.html) in sync with the recording. Italic notes describe important details shown only on screen.
