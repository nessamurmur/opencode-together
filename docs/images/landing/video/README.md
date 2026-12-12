# Build the landing video

Use Node 24, npm, Google Chrome, Bash, jq and FFmpeg 7 with ffprobe, x264, VP9, Opus and WebP support. Run both commands in this directory.

## Render the silent cut

```sh
npm ci && npm run render
```

The output is `out/silent.mp4`, 66 seconds at 1920 × 1080 and 30 fps. Chrome reads the dark theme from `site/tokens.css`. System font choices can vary by machine. To preview individual seconds, run `node render.mjs 9 37 56.8` and open the JPEGs in `out/`.

[Script](script.md) supplies the start times. Keep the beat order in [scene.html](scene.html) and the [storyboard](storyboard.md) in sync. The renderer checks the lines against the exact narration. See [claims](claims.md) before changing copy.

## Mix the site files

Place the timed narration in `audio/voice.mp3` and the instrumental in `audio/music.mp3`. Match the voice to the beat starts before mixing. The mix starts both tracks at zero, pads a short narration and loops the music with a final fade.

```sh
npm run mux
```

The voice controls a sidechain compressor on the music. Two-pass loudness normalization targets −16 LUFS integrated with a −1.3 dBTP ceiling for codec headroom. Check loudness again on the final tracks.

This replaces `landing.mp4` (H.264/AAC, faststart), `landing.webm` (VP9/Opus) and `landing-poster.webp` in `site/assets/`. For a local preview, use `ASSETS=out/preview npm run mux`.
