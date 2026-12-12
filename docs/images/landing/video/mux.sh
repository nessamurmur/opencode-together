#!/usr/bin/env bash
set -euo pipefail
assets=${ASSETS:-../../../../site/assets}
mkdir -p "$assets"
probe() {
  ffprobe -v error -show_entries format=duration -of csv=p=0 "$1"
}
length=$(probe out/silent.mp4)
fade=$(awk -v end="$length" -v voice="$(probe audio/voice.mp3)" 'BEGIN {
  if (voice > end + 0.05) { print "Voice exceeds picture length" > "/dev/stderr"; exit 1 }
  print end - 1.5
}')

ffmpeg -v error -y -i audio/voice.mp3 -stream_loop -1 -i audio/music.mp3 -filter_complex "
  [0:a]aformat=channel_layouts=stereo,loudnorm=I=-18:TP=-3:LRA=11,aresample=48000,
       apad,atrim=duration=$length,asplit[voice][key];
  [1:a]atrim=duration=$length,aformat=channel_layouts=stereo,loudnorm=I=-26:TP=-5:LRA=11,
       aresample=48000,afade=t=out:st=$fade:d=1.5[bed];
  [bed][key]sidechaincompress=threshold=0.028:ratio=4:attack=15:release=450[ducked];
  [voice][ducked]amix=inputs=2:normalize=0" -c:a pcm_f32le out/mix.wav

target=loudnorm=I=-16:TP=-1.3:LRA=11
stats=$(ffmpeg -hide_banner -nostats -i out/mix.wav -af "$target:print_format=json" -f null - 2>&1 |
  sed -n '/^{$/,/^}$/p' | jq -er '"measured_I=\(.input_i):measured_TP=\(.input_tp):measured_LRA=\(.input_lra):measured_thresh=\(.input_thresh):offset=\(.target_offset)"')
ffmpeg -v error -y -i out/silent.mp4 -i out/mix.wav \
  -filter_complex "[1:a]$target:$stats:linear=true,aresample=48000,asplit[a][b]" \
  -map 0:v -map '[a]' -c:v libx264 -crf 19 -pix_fmt yuv420p -movflags +faststart \
  -c:a aac -b:a 192k "$assets/landing.mp4" \
  -map 0:v -map '[b]' -c:v libvpx-vp9 -crf 30 -b:v 0 -row-mt 1 -cpu-used 4 \
  -c:a libopus -b:a 128k "$assets/landing.webm"
ffmpeg -v error -y -ss 9 -i out/silent.mp4 -frames:v 1 -c:v libwebp -quality 90 "$assets/landing-poster.webp"
