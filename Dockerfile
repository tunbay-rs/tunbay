# Multi-stage build for tunbay (stdio MCP server + CLI) and tunbay-edge.
#
# Defaults use official upstream Debian and crates.io sources for CI/Glama/overseas builds.
# To accelerate builds in mainland China using USTC mirrors:
#   docker build \
#     --build-arg DEBIAN_MIRROR=mirrors.ustc.edu.cn \
#     --build-arg CARGO_MIRROR_INDEX=sparse+https://mirrors.ustc.edu.cn/crates.io-index/ .
#
# Default entrypoint starts the stdio MCP server (`tunbay mcp`), so `docker run -i --rm <image>`
# works directly with MCP clients and Glama automated inspection.
# To run the edge relay server from the same image, override entrypoint:
#   docker run --entrypoint tunbay-edge <image> [OPTIONS]

ARG DEBIAN_MIRROR=
ARG CARGO_MIRROR_INDEX=

FROM rust:bookworm AS builder

ARG DEBIAN_MIRROR
ARG CARGO_MIRROR_INDEX

# Switch Debian apt mirror (supports bookworm deb822 and legacy sources.list)
RUN if [ -n "$DEBIAN_MIRROR" ]; then \
        if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
            sed -i "s|deb.debian.org|$DEBIAN_MIRROR|g; s|security.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
        fi; \
        if [ -f /etc/apt/sources.list ]; then \
            sed -i "s|deb.debian.org|$DEBIAN_MIRROR|g; s|security.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list; \
        fi; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
        libsqlite3-dev \
        pkg-config \
    && rm -rf /var/lib/apt/lists/*

# Configure Cargo registry mirror (USTC sparse index by default)
ENV CARGO_NET_GIT_FETCH_WITH_CLI=true
RUN if [ -n "$CARGO_MIRROR_INDEX" ]; then \
        mkdir -p /usr/local/cargo && \
        printf '[source.crates-io]\nreplace-with = "mirror"\n\n[source.mirror]\nregistry = "%s"\n' "$CARGO_MIRROR_INDEX" > /usr/local/cargo/config.toml; \
    fi

WORKDIR /app

# 1. Dependency-only layer: cached unless Cargo.toml / Cargo.lock changes
COPY Cargo.toml Cargo.lock ./
COPY crates/tunbay-proto/Cargo.toml crates/tunbay-proto/Cargo.toml
COPY crates/tunbay-edge/Cargo.toml crates/tunbay-edge/Cargo.toml
COPY crates/tunbay/Cargo.toml crates/tunbay/Cargo.toml

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/app/target \
    mkdir -p crates/tunbay-proto/src crates/tunbay-edge/src crates/tunbay/src \
    && echo "" > crates/tunbay-proto/src/lib.rs \
    && echo "fn main() {}" > crates/tunbay-edge/src/main.rs \
    && echo "fn main() {}" > crates/tunbay/src/main.rs \
    && cargo build --release --workspace --locked \
    && rm -rf crates/*/src

# 2. Build only workspace crates, reusing cached dependencies and target dir
COPY crates ./crates

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/app/target \
    touch crates/tunbay-proto/src/lib.rs crates/tunbay-edge/src/main.rs crates/tunbay/src/main.rs \
    && cargo build --release --workspace --locked \
    && mkdir -p /out \
    && cp target/release/tunbay-edge target/release/tunbay /out/

FROM debian:bookworm-slim AS runtime

ARG DEBIAN_MIRROR

RUN if [ -n "$DEBIAN_MIRROR" ]; then \
        if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
            sed -i "s|deb.debian.org|$DEBIAN_MIRROR|g; s|security.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
        fi; \
        if [ -f /etc/apt/sources.list ]; then \
            sed -i "s|deb.debian.org|$DEBIAN_MIRROR|g; s|security.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list; \
        fi; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
        libsqlite3-0 \
        ca-certificates \
        curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /out/tunbay-edge /usr/local/bin/tunbay-edge
COPY --from=builder /out/tunbay /usr/local/bin/tunbay

RUN groupadd --system tunbay \
    && useradd --system --gid tunbay --home-dir /home/tunbay --create-home --shell /usr/sbin/nologin tunbay \
    && mkdir -p /data \
    && chown tunbay:tunbay /data

USER tunbay
WORKDIR /home/tunbay

ENTRYPOINT ["tunbay"]
CMD ["mcp"]
