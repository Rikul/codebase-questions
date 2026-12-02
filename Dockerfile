# syntax=docker/dockerfile:1

# ---- build ----
FROM node:22-slim AS build
WORKDIR /app
# Toolchain in case better-sqlite3 has no prebuilt binary for this platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY tsconfig.base.json ./
COPY shared ./shared
COPY server ./server
COPY web ./web
RUN npm run build && npm prune --omit=dev

# ---- static analysis tools ----
# Pinned versions; bump them here. gitleaks, osv-scanner and cosign are built from source with Go,
# whose module checksums are verified against sum.golang.org. opengrep is a release binary,
# verified with cosign against opengrep's GitHub Actions signing identity before it is used.
FROM golang:1.27-bookworm AS tools
ARG GITLEAKS_VERSION=v8.30.1
ARG OSV_SCANNER_VERSION=v2.7.1
ARG COSIGN_VERSION=v2.6.5
ARG OPENGREP_VERSION=v2.1.0
ENV CGO_ENABLED=0 GOTOOLCHAIN=auto GOFLAGS=-trimpath
RUN GOBIN=/out go install -ldflags "-s -w -X github.com/zricethezav/gitleaks/v8/version.Version=${GITLEAKS_VERSION}" github.com/zricethezav/gitleaks/v8@${GITLEAKS_VERSION} \
 && GOBIN=/out go install -ldflags "-s -w" github.com/google/osv-scanner/v2/cmd/osv-scanner@${OSV_SCANNER_VERSION} \
 && GOBIN=/cosign go install github.com/sigstore/cosign/v2/cmd/cosign@${COSIGN_VERSION}
RUN set -eu; \
    case "$(dpkg --print-architecture)" in amd64) arch=x86 ;; arm64) arch=aarch64 ;; *) echo "opengrep: unsupported architecture" >&2; exit 1 ;; esac; \
    url="https://github.com/opengrep/opengrep/releases/download/${OPENGREP_VERSION}/opengrep_linux_${arch}"; \
    curl -fsSL -o /tmp/opengrep "$url"; \
    curl -fsSL -o /tmp/opengrep.cert "$url.cert"; \
    curl -fsSL -o /tmp/opengrep.sig "$url.sig"; \
    # Only opengrep's release workflow may have signed it. Check the identity when bumping
    # OPENGREP_VERSION (the .cert asset is base64-encoded PEM, hence the base64 -d):
    #   openssl x509 -noout -ext subjectAltName -in <(base64 -d < opengrep_linux_x86.cert)
    /cosign/cosign verify-blob --cert /tmp/opengrep.cert --signature /tmp/opengrep.sig \
      --certificate-identity 'https://github.com/opengrep/opengrep/.github/workflows/rolling-release.yml@refs/heads/main' \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com /tmp/opengrep; \
    install -m 755 /tmp/opengrep /out/opengrep

# ---- runtime ----
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini && rm -rf /var/lib/apt/lists/*
# Static analysis tools: found on PATH by the app (STATIC_TOOLS=auto). opengrep runs the semgrep
# rules (SEMGREP_RULES), without semgrep's Python install. STATIC_TOOLS=none, SEMGREP_RULES=none or
# OSV_MODE=off turn them off.
COPY --from=tools /out/gitleaks /out/osv-scanner /out/opengrep /usr/local/bin/
RUN gitleaks version && osv-scanner --version && opengrep --version
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    HOST=0.0.0.0
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/rules ./server/rules
COPY --from=build /app/web/dist ./web/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/dist/index.js"]
