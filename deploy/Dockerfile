# Container image for ABR. Build from the repository root:
#   docker build -f deploy/Dockerfile -t abr .
# Run (see deploy/docker-compose.yml for the full set of isolation flags):
#   docker run --rm --security-opt no-new-privileges --cap-drop ALL --read-only --tmpfs /tmp \
#     --memory 4g --cpus 2 -v abr-data:/var/lib/abr -v /etc/abr/artifact.key:/run/secrets/artifact.key:ro \
#     -p 127.0.0.1:8787:8787 abr
#
# Chromium's sandbox needs user namespaces. Docker's default seccomp profile allows unshare(CLONE_NEWUSER)
# for unprivileged users on recent Docker releases; if `abr doctor --isolation` reports
# chromium_sandbox_verified FAIL inside the container, fix the host (user namespaces, seccomp profile) rather than using
# --no-sandbox. Never run the container as root or with --privileged.
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY testapp ./testapp
COPY tests ./tests
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/abr/browsers \
    ABR_DATA_DIR=/var/lib/abr \
    ABR_ARTIFACT_KEY_FILE=/run/secrets/artifact.key
WORKDIR /opt/abr
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
RUN npx playwright install --with-deps chromium \
 && groupadd --system abr && useradd --system --gid abr --home /var/lib/abr --shell /usr/sbin/nologin abr \
 && install -d -o abr -g abr -m 700 /var/lib/abr \
 && rm -rf /var/lib/apt/lists/* /root/.npm
USER abr
EXPOSE 8787
# 0.0.0.0 inside the container is reachable only through the published port; plain HTTP on a
# non-loopback address is refused unless TLS or a TLS proxy is configured.
ENTRYPOINT ["node", "/opt/abr/dist/src/interfaces/cli.js"]
CMD ["serve", "--profile", "production", "--chromium-sandbox", "--host", "0.0.0.0", "--port", "8787", "--behind-tls-proxy"]
