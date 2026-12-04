# Build environment for the Linux channels (scripts/release/release.sh builds linux-arm64 and
# linux-x64 in it, the second one emulated). Ubuntu 22.04: the AppImage runs on glibc 2.35 and newer.
FROM ubuntu:22.04

ARG NODE_VERSION
ARG PNPM_VERSION
ARG VPK_VERSION

ENV DEBIAN_FRONTEND=noninteractive \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    DOTNET_ROOT=/usr/local/dotnet \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PATH=/usr/local/cargo/bin:/usr/local/node/bin:/usr/local/dotnet:/usr/local/dotnet-tools:$PATH

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils build-essential pkg-config file squashfs-tools \
      libgtk-3-dev libayatana-appindicator3-dev libxdo-dev libicu70 \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable --no-modify-path

RUN arch="$(dpkg --print-architecture | sed 's/amd64/x64/')" \
 && file="node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
 && curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${file}" \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" | grep " ${file}\$" | sha256sum -c - \
 && mkdir /usr/local/node && tar -xJf "${file}" -C /usr/local/node --strip-components=1 && rm "${file}" \
 && corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate

RUN curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
 && bash /tmp/dotnet-install.sh --channel 8.0 --install-dir /usr/local/dotnet && rm /tmp/dotnet-install.sh \
 && dotnet tool install --tool-path /usr/local/dotnet-tools vpk --version "${VPK_VERSION}"
