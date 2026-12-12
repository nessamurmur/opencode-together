#!/usr/bin/env bash
set -euo pipefail
assets=${ASSETS:-../../../../site/assets}
mkdir -p "$assets"
probe() {
  ffprobe -v error -show_entries format=duration -of csv=p=0 "$1"
}
ffmpeg -v error -y -i audio/voice.mp3 -af "
  asetnsamples=n=441:p=0,
  aselect='not(lt(t,0.04)+gte(t,82.06)+
    between(t,8.62,8.91)+between(t,13.30,13.85)+between(t,19.58,19.98)+
    between(t,23.37,23.58)+between(t,27.26,27.53)+between(t,31.04,31.69)+
    between(t,36.83,37.25)+between(t,41.11,41.72)+between(t,45.40,45.54)+
    between(t,48.81,49.41)+between(t,52.32,52.80)+between(t,58.09,58.37)+
    between(t,61.22,61.82)+between(t,66.15,66.44)+between(t,71.84,72.46))',
  asetpts=N/SR/TB,atempo=1.04,adelay=260:all=1" -c:a pcm_f32le out/voice.wav

length=$(probe out/silent.mp4)
fade=$(awk -v end="$length" -v voice="$(probe out/voice.wav)" 'BEGIN {
  if (voice > end + 0.05) { print "Voice exceeds picture length" > "/dev/stderr"; exit 1 }
  print end - 1.5
}')

ffmpeg -v error -y -i out/voice.wav -i audio/music.mp3 -filter_complex "
  [0:a]aformat=channel_layouts=stereo,loudnorm=I=-18:TP=-3:LRA=11,aresample=48000,
       apad,atrim=duration=$length,asplit[voice][key];
  [1:a]asplit[intro][outro];
  [intro]atrim=start=1.06:end=43.8,asetpts=PTS-STARTPTS[first];
  [outro]atrim=start=33,asetpts=PTS-STARTPTS[last];
  [first][last]acrossfade=d=1.2:c1=qsin:c2=qsin,atrim=duration=$length,loudnorm=I=-28:TP=-5:LRA=11,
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
ffmpeg -v error -y -ss 7.4 -i out/silent.mp4 -vf scale=1280:720:flags=lanczos -frames:v 1 -c:v libwebp -quality 90 "$assets/landing-poster.webp"

for file in landing.mp4 landing.webm; do
  echo "$file"
  ffmpeg -hide_banner -nostats -i "$assets/$file" -vn -af ebur128=peak=true -f null - 2>&1 |
    sed -n '/Summary:/,/Peak:/{ s/^.*] Summary:/Summary:/; p; }'
done | tee out/ebur128.txt
