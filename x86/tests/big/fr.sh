cd /root
S="-f lavfi -i testsrc2=size=640x360:rate=30:duration=2"
ffmpeg -v error -nostdin -y -cpuflags 0 $S -pix_fmt yuv420p -f rawvideo a.yuv; sha256sum a.yuv
ffmpeg -v error -nostdin -y $S -pix_fmt yuv420p -f rawvideo b.yuv; sha256sum b.yuv
for a in "0 1" "sse2 1" "0 4" "sse2 4"; do set -- $a; ffmpeg -v error -nostdin -y -s 640x360 -r 30 -pix_fmt yuv420p -f rawvideo -i a.yuv -c:v libx264 -threads $2 -x264-params asm=$1 -f h264 c.h264; echo "asm $1 threads $2 $(sha256sum < c.h264)"; done
