#!/usr/bin/env bash
set -euo pipefail
assets=${ASSETS:-../../../../site/assets}
mkdir -p "$assets"
probe() {
  ffprobe -v error -show_entries format=duration -of csv=p=0 "$1"
}

# Each row gives the end of a line in the source (s) and its start in the cut (ms).
# A dash leaves the line out and preserves the time to read the picture.
filters=
lines=
count=0
start=0
while read -r end position; do
  if [ "$position" = "-" ]; then
    start=$end
    continue
  fi
  filters+="[0:a]atrim=start=$start:end=$end,asetpts=PTS-STARTPTS,adelay=$position:all=1[line$count];"
  lines+="[line$count]"
  start=$end
  ((count += 1))
done <<'EOF'
 3.22   300
 9.28  3520
13.52 10000
15.93 14290
17.95 17050
19.92 19420
23.14 22290
25.65 25940
27.12 28940
30.61 30500
32.56 34020
34.79 -
35.84 39080
38.20 40150
40.88 -
42.66 -
44.77 48030
45.70 50450
48.95 -
51.88 55050
EOF
ffmpeg -v error -y -i audio/voice.mp3 -filter_complex \
  "${filters}${lines}amix=inputs=$count:normalize=0" -c:a pcm_f32le out/voice.wav

length=$(probe out/silent.mp4)
fade=$(awk -v end="$length" -v voice="$(probe out/voice.wav)" 'BEGIN {
  if (voice > end + 0.05) { print "Voice exceeds picture length" > "/dev/stderr"; exit 1 }
  print end - 1.5
}')

ffmpeg -v error -y -i out/voice.wav -i audio/music.mp3 -filter_complex "
  [0:a]aformat=channel_layouts=stereo,loudnorm=I=-18:TP=-3:LRA=11,aresample=48000,
       apad,atrim=duration=$length,asplit[voice][key];
  [1:a]atrim=start=1.06:duration=$length,asetpts=PTS-STARTPTS,loudnorm=I=-28:TP=-5:LRA=11,
       aresample=48000,afade=t=out:st=$fade:d=1.5[bed];
  [bed][key]sidechaincompress=threshold=0.028:ratio=4:attack=15:release=450[ducked];
  [voice][ducked]amix=inputs=2:normalize=0" -c:a pcm_f32le out/mix.wav

target=loudnorm=I=-16:TP=-1.8:LRA=11
stats=$(ffmpeg -hide_banner -nostats -i out/mix.wav -af "$target:print_format=json" -f null - 2>&1 |
  sed -n '/^{$/,/^}$/p' | jq -er '"measured_I=\(.input_i):measured_TP=\(.input_tp):measured_LRA=\(.input_lra):measured_thresh=\(.input_thresh):offset=\(.target_offset)"')
ffmpeg -v error -y -i out/silent.mp4 -i out/mix.wav \
  -filter_complex "[0:v]scale=1280:720,split[h264][vp9];[1:a]$target:$stats:linear=true,aresample=48000,asplit[a][b]" \
  -map '[h264]' -map '[a]' -c:v libx264 -preset slow -crf 28 -pix_fmt yuv420p -movflags +faststart \
  -c:a aac -b:a 128k "$assets/landing.mp4" \
  -map '[vp9]' -map '[b]' -c:v libvpx-vp9 -crf 43 -b:v 0 -row-mt 1 -cpu-used 3 \
  -c:a libopus -b:a 96k "$assets/landing.webm"
ffmpeg -v error -y -ss 6.4 -i out/silent.mp4 -vf scale=1280:720:flags=lanczos -frames:v 1 -c:v libwebp -quality 90 "$assets/landing-poster.webp"

for file in landing.mp4 landing.webm; do
  echo "$file"
  ffmpeg -hide_banner -nostats -i "$assets/$file" -vn -af ebur128=peak=true -f null - 2>&1 |
    sed -n '/Summary:/,/Peak:/{ s/^.*] Summary:/Summary:/; p; }'
done | tee out/ebur128.txt
