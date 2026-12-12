# Build the landing video

Use Node 24, npm, Google Chrome, Bash, jq and FFmpeg 7 with ffprobe, x264, VP9, Opus and WebP support. Run both commands in this directory.

## Render the silent cut

```sh
npm ci && npm run render
```

The output is `out/silent.mp4`, 74 seconds at 1920 × 1080 and 30 fps. Chrome reads the dark theme from `site/tokens.css`. System font choices can vary by machine. To preview individual seconds, run `node render.mjs 7.4 38 56.8` and open the JPEGs in `out/`.

[Script](script.md) supplies the start times. Keep the beat order in [scene.html](scene.html) and the [storyboard](storyboard.md) in sync. The renderer checks the lines against the exact narration. See [claims](claims.md) before changing copy.

## Mix the site files

The source tracks are `audio/voice.mp3` and `audio/music.mp3`. The edit points in `mux.sh` refer to these recordings. The script trims pauses in 10 ms steps, sets the voice tempo to 1.04 and leaves 260 ms before the take. At 100 BPM the music repeats four bars with a two-beat crossfade, then fades out over the last 1.5 seconds.

```sh
npm run mux
```

The voice controls a sidechain compressor on the music. Two-pass loudness normalization targets −16 LUFS integrated with a −1.8 dBTP ceiling for codec headroom. The script measures both encoded tracks and saves the [summaries](ebur128.txt) in `out/ebur128.txt`.

This writes the 1280 × 720 files `landing.mp4` (H.264/AAC, faststart), `landing.webm` (VP9/Opus) and `landing-poster.webp` in `site/assets/`. For a local preview, use `ASSETS=out/preview npm run mux`.

Check pauses in the edited voice with `ffmpeg -i out/voice.wav -af silencedetect=n=-40dB:d=0.2 -f null -`. If you change the timing, update the beat starts and the [captions](../../../../site/assets/landing.vtt). Keep the full transcript in [the page](../../../../site/index.html) in sync with the recording.
