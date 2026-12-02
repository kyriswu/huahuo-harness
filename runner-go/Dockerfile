FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build

WORKDIR /src
COPY . .
ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} GOPROXY=off \
    go build -trimpath -buildvcs=false -ldflags="-s -w" -o /runner-go ./cmd/runner-go

FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

RUN apt-get update \
    && apt-get install -y --no-install-recommends adb=1:34.0.5-12 aapt ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 runner \
    && useradd --uid 10001 --gid 10001 --home-dir /data --no-create-home --shell /usr/sbin/nologin runner \
    && install -d -m 0700 -o runner -g runner /data /data/.android /data/runner

COPY --from=build /runner-go /usr/local/bin/runner-go
ENV HARNESS_ADB_PATH=/usr/bin/adb \
    HARNESS_AAPT2_PATH=/usr/bin/aapt2 \
    HARNESS_RUNNER_STATE=/data/runner \
    ANDROID_USER_HOME=/data/.android \
    ANDROID_SDK_HOME=/data
VOLUME ["/data"]
USER 10001:10001
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/runner-go"]
CMD ["run"]
