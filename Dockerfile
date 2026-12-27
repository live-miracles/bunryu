# Single-container image: the Node.js control plane, SRS and goryu,
# supervised by docker/entrypoint.sh with the same readiness ordering as the
# systemd install (SRS and goryu start only after /api/ready answers).
#
# Pinned media binaries match scripts/server-install.sh; bump both together.
# x86_64 only, like the native installer.
#
# The image runs on Ubuntu 24.04, as production does. Node.js has no official Ubuntu image, so
# its binary and the native module come from the Debian 12 one: its glibc is older, so both run here.

FROM node:26-bookworm-slim AS build
WORKDIR /app
RUN apt-get update -q \
    && apt-get install -y -q --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# No dependency lifecycle scripts: only the native module is built.
RUN npm ci --ignore-scripts && npm rebuild better-sqlite3
COPY . .
RUN npm run build && npm prune --omit=dev

FROM ubuntu:24.04 AS media
ARG SRS_RELEASE_TAG=v7.0-r0
ARG SRS_FILENAME=SRS-CentOS7-x86_64-7.0-r0.zip
ARG SRS_SHA256=df96d78eaaf125f10b6d25815b7893527703772dad664bad45608d468c327e12
ARG SRT_RELEASE_TAG=v4.2.0
ARG SRT_SHA256=fd91af52dd49df03f8cd80c772694ae8d5cbb4cd39771ffd58b4cd3faec3909e
# Our own build (scripts/build-ffmpeg.sh).
ARG FFMPEG_BUILD_TAG=ffmpeg-n7.1.4-7-gadcf20da26-bunryu1
ARG FFMPEG_SHA256=162308999cdb3d5433bc51d3c82a17f2649875bdfc2132f1401cf2f2e536f5b1
RUN apt-get update -q \
    && apt-get install -y -q --no-install-recommends curl ca-certificates unzip xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /work
RUN set -eux; \
    mkdir -p /out/bin /out/lib; \
    curl -fsSL -o ffmpeg.tar.xz "https://github.com/live-miracles/bunryu/releases/download/${FFMPEG_BUILD_TAG}/${FFMPEG_BUILD_TAG}.tar.xz"; \
    echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c -; \
    tar -xJf ffmpeg.tar.xz; \
    install -m 755 ffmpeg-*/bin/ffmpeg ffmpeg-*/bin/ffprobe /out/bin/; \
    curl -fsSL -o srs.zip "https://github.com/ossrs/srs/releases/download/${SRS_RELEASE_TAG}/${SRS_FILENAME}"; \
    echo "${SRS_SHA256}  srs.zip" | sha256sum -c -; \
    unzip -q srs.zip -d srs; \
    install -m 755 "$(find srs -type f -path '*/usr/local/srs/objs/srs' | head -1)" /out/bin/srs; \
    curl -fsSL -o relay.tar.gz "https://github.com/live-miracles/goryu/releases/download/${SRT_RELEASE_TAG}/goryu-linux-x86_64.tar.gz"; \
    echo "${SRT_SHA256}  relay.tar.gz" | sha256sum -c -; \
    mkdir relay; tar -xzf relay.tar.gz -C relay; \
    install -m 755 "$(find relay -type f -name goryu -perm -111 | head -1)" /out/bin/goryu; \
    if [ -d relay/lib ]; then install -m 755 relay/lib/* /out/lib/; fi

FROM ubuntu:24.04
# tini reaps orphaned ffmpeg processes and forwards signals; iproute2 provides
# `ss` for the output socket watchdog; curl is the readiness gate;
# node needs libatomic1; tzdata makes a TZ setting work.
RUN apt-get update -q \
    && apt-get install -y -q --no-install-recommends tini iproute2 curl ca-certificates libatomic1 tzdata \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/node /usr/local/bin/
COPY --from=media /out/bin/ /usr/local/bin/
# The relay's bundled libsrt/C++ runtime is loaded by the relay only
# (LD_LIBRARY_PATH in docker/entrypoint.sh), never registered system-wide.
COPY --from=media /out/lib/ /usr/local/lib/bunryu-srt/
COPY --from=build /app/package.json /app/srs.conf /app/goryu.json /app/
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY --from=build /app/public /app/public
COPY scripts/rtmp-port.sh /app/scripts/rtmp-port.sh
COPY docker/entrypoint.sh /usr/local/bin/bunryu-entrypoint
RUN useradd --system --home /data --shell /usr/sbin/nologin bunryu \
    && mkdir -p /data && chown bunryu:bunryu /data
USER bunryu
WORKDIR /data
VOLUME /data
ENV NODE_ENV=production
# Dashboard/API, RTMP input, SRT input.
EXPOSE 8080/tcp 1935/tcp 10081/udp
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/ready || exit 1
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/bunryu-entrypoint"]
