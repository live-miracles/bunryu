#!/usr/bin/env bash
# Builds the FFmpeg that Bunryu pins: the source commit below plus scripts/ffmpeg/*.patch, static
# linux/amd64, with the flags of the BtbN build it replaces and in BtbN's dependency image (Docker,
# ~9 GB).
# Usage: scripts/build-ffmpeg.sh [out-dir]     # leaves <name>.tar.xz, default ./ffmpeg-build
#        scripts/build-ffmpeg.sh --name        # only prints <name>
#
# To change FFmpeg: edit the patches or the values below, raise BUILD and push to master.
# .github/workflows/ffmpeg.yml builds it and publishes the release <name>, whose notes have the
# SHA-256. Then set the tag and hash in the Dockerfile, scripts/server-install.sh and
# scripts/dev-server-install.sh, in a second commit: until then installs keep the previous build.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)

COMMIT=adcf20da26
VERSION=n7.1.4-7-gadcf20da26 # what `git describe` says for COMMIT
BUILD=bunryu1
# linux64-gpl:latest of 2026-12-26. BtbN keeps no older tags; the release keeps the result.
IMAGE=ghcr.io/btbn/ffmpeg-builds/linux64-gpl@sha256:5abe7818668cbc5c51fba5f3ad881bc751e1a9caa9f950c91517b28dc237ae89
NAME=ffmpeg-$VERSION-$BUILD

if [ "${1:-}" = --name ]; then
  echo "$NAME"
  exit
fi
OUT=${1:-$PWD/ffmpeg-build}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
docker run --rm -i -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -e COMMIT="$COMMIT" -e VERSION="$VERSION" -e BUILD="$BUILD" -e NAME="$NAME" \
  -v "$REPO/scripts/ffmpeg:/patches:ro" -v "$OUT:/out" "$IMAGE" bash -s << 'BUILD_SH'
set -euo pipefail
mkdir /tmp/build && cd /tmp/build
git clone -q --filter=blob:none --branch release/7.1 https://github.com/FFmpeg/FFmpeg.git src
cd src
git checkout -q "$COMMIT"
[ "$(git describe --tags --match 'n*')" = "$VERSION" ] || {
  echo "ERROR: $COMMIT is $(git describe --tags --match 'n*'), not $VERSION" >&2
  exit 1
}
for patch in /patches/*.patch; do git apply --verbose "$patch"; done

# The flags of the BtbN build this replaces (`ffmpeg -version` prints them), without libshaderc and
# libzvbi, which the image no longer has. Nothing here uses either.
flags=(
  --enable-gpl --enable-version3 --disable-debug --enable-iconv --enable-zlib --enable-libxml2
  --enable-libsoxr --enable-openssl --enable-libvmaf --enable-fontconfig --enable-libharfbuzz
  --enable-libfreetype --enable-libfribidi --enable-vulkan --enable-libvorbis --enable-libxcb
  --enable-xlib --enable-libpulse --enable-gmp --enable-lzma --disable-liblcevc-dec
  --enable-opencl --enable-amf --enable-libaom --enable-libaribb24 --enable-avisynth
  --enable-chromaprint --enable-libdav1d --enable-libdavs2 --enable-libdvdread
  --enable-libdvdnav --disable-libfdk-aac --enable-ffnvcodec --enable-cuda-llvm
  --enable-frei0r --enable-libgme --enable-libkvazaar --enable-libaribcaption --enable-libass
  --enable-libbluray --enable-libjxl --enable-libmp3lame --enable-libopus --enable-libplacebo
  --enable-librist --enable-libssh --enable-libtheora --enable-libvpx --enable-libwebp
  --enable-libzmq --enable-lv2 --enable-libvpl --enable-openal --enable-libopencore-amrnb
  --enable-libopencore-amrwb --enable-libopenh264 --enable-libopenjpeg --enable-libopenmpt
  --enable-librav1e --enable-librubberband --disable-schannel --enable-sdl2 --enable-libsnappy
  --enable-libsrt --enable-libsvtav1 --enable-libtwolame --enable-libuavs3d --enable-libdrm
  --enable-vaapi --enable-libvidstab --enable-libvvenc --enable-libx264 --enable-libx265
  --enable-libxavs2 --enable-libxvid --enable-libzimg
)
# shellcheck disable=SC2086 # FFBUILD_TARGET_FLAGS is a list
./configure --prefix=/tmp/build/prefix --pkg-config-flags=--static $FFBUILD_TARGET_FLAGS "${flags[@]}" \
  --disable-ffplay --disable-doc \
  --extra-cflags="$FF_CFLAGS" --extra-cxxflags="$FF_CXXFLAGS" --extra-libs="$FF_LIBS" \
  --extra-ldflags="$FF_LDFLAGS" --extra-ldexeflags="$FF_LDEXEFLAGS" \
  --cc="$CC" --cxx="$CXX" --ar="$AR" --ranlib="$RANLIB" --nm="$NM" \
  --extra-version="$BUILD" > /out/configure.log 2>&1 || {
  tail -n 30 /out/configure.log ffbuild/config.log >&2
  exit 1
}
make -j"$(nproc)" > /out/make.log 2>&1 || {
  tail -n 40 /out/make.log >&2
  exit 1
}

# A real publish: FFmpeg's own server announces 128-byte chunks, and every frame has to arrive. That
# server stops with "Broken pipe" when the publisher leaves while it still reads, with or without the
# option, so publish in real time (-re) and leave the last second out of the comparison.
./ffmpeg -nostdin -v error -f lavfi -i testsrc2=size=1280x720:rate=25 -f lavfi -i sine -t 5 \
  -c:v libx264 -preset veryfast -b:v 8M -c:a aac -f flv /tmp/in.flv
timeout 60 ./ffmpeg -nostdin -v fatal -listen 1 -i rtmp://127.0.0.1:19350/live/test -c copy -f framemd5 /tmp/got.md5 &
sleep 2
timeout 50 ./ffmpeg -nostdin -v error -re -i /tmp/in.flv -c copy -f flv -rtmp_chunk_size 4096 rtmp://127.0.0.1:19350/live/test
wait
hashes() { awk -F, '!/^#/ && $2 < 4000 { print $1, $5, $6 }' "$1" | sort; }
./ffmpeg -nostdin -v error -i /tmp/in.flv -c copy -f framemd5 /tmp/sent.md5
[ -n "$(hashes /tmp/sent.md5)" ] && diff <(hashes /tmp/sent.md5) <(hashes /tmp/got.md5) >&2 || {
  echo "ERROR: a publish with -rtmp_chunk_size did not arrive intact" >&2
  exit 1
}

mkdir -p "/tmp/build/$NAME/bin"
cp ffmpeg ffprobe "/tmp/build/$NAME/bin/"
cp COPYING.GPLv3 "/tmp/build/$NAME/LICENSE.txt"
cp /patches/*.patch "/tmp/build/$NAME/"
tar -C /tmp/build -I 'xz -T0' -cf "/out/$NAME.tar.xz" "$NAME"
BUILD_SH
sha256sum "$OUT/$NAME.tar.xz"
