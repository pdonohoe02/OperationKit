# ─────────────────────────────────────────────────────────────────────────────
# ok-card-browser — the card browser's OWN container (obj 901742, public issue
# #154).
#
# The card browser (Chromium, driven through Playwright MCP by reviewer, design
# arena and chat-bot screenshot sessions) used to run INSIDE the app container,
# next to the secrets store, the database, the seat logins and the Docker API.
# It now runs here, and the app image carries no browser at all.
#
# What this image holds: Node, the PINNED Playwright + @playwright/mcp +
# Chromium, tsx, and a COPY of five server source files (the egress guard, the
# browser policy, the shared launch contract and the container's own entry,
# services/card-browser-server.ts). Nothing else: no app code, no database
# driver, no git / gh / docker client, no credential of any kind.
#
# What the container gets at run time (install/docker-compose.yml): only the
# CARD_BROWSER_* policy settings and the install's domain, a read-only root,
# tmpfs scratch, no volumes, a memory/CPU cap, cap-drop ALL, no-new-privileges, the browser
# seccomp profile (Chromium's user-namespace sandbox), and two networks — an
# internal one shared with the app only, and an egress one shared with nobody.
#
# Build:  docker build -t ok-card-browser:local -f app/browser/Dockerfile app
#         (context = app/, so the five source files can be copied)
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim

# PINNED. These ARGs must equal app/server/src/lib/browser-pins.ts and the
# matching ARGs in app/jail/Dockerfile; browser-pins.test.ts fails the gate if
# any of them drift. Never `latest`.
ARG PLAYWRIGHT_VERSION=1.65.0
ARG PLAYWRIGHT_MCP_VERSION=0.0.85
# tsx runs the TypeScript entry (same major as the app's own tsx).
ARG TSX_VERSION=4.21.0
ENV PLAYWRIGHT_BROWSERS_PATH=/usr/local/share/playwright

# `--with-deps chromium` apt-installs the shared libraries Chromium needs.
# No setuid chrome_sandbox: the container runs with no-new-privileges, so the
# OS sandbox is Chromium's user-namespace sandbox, enabled by the seccomp
# profile the service runs under (app/server/src/lib/jail-browser-seccomp.json).
RUN npm install -g "playwright@${PLAYWRIGHT_VERSION}" "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" "tsx@${TSX_VERSION}" \
  && npx "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
  && chmod -R a+rX /usr/local/share/playwright \
  && npm cache clean --force \
  && rm -rf /var/lib/apt/lists/* /root/.npm

LABEL ok.browser.playwright="${PLAYWRIGHT_VERSION}" \
      ok.browser.playwright-mcp="${PLAYWRIGHT_MCP_VERSION}" \
      ok.component="card-browser"

# The ONE implementation of the guard and the policy, copied from the server
# source (same relative layout, so the imports resolve unchanged).
WORKDIR /opt/card-browser
COPY server/src/lib/browser-pins.ts server/src/lib/browser-policy.ts server/src/lib/card-browser.ts server/src/lib/connector-credential-env.ts ./lib/
COPY server/src/services/browser-egress-proxy.ts server/src/services/card-browser-server.ts ./services/
RUN printf '{"name":"ok-card-browser","private":true,"type":"module"}\n' > package.json \
  && chmod -R a+rX /opt/card-browser

# Non-root, no sudo, no docker group. uid/gid 10042 is unused by the base image.
RUN groupadd --gid 10042 cardbrowser \
  && useradd --uid 10042 --gid 10042 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin cardbrowser

# Build-time asserts: none of the tools a compromised browser could use to
# reach further are present, and the pinned browser is.
RUN set -e; \
    for t in docker gh git sudo; do if command -v "$t" >/dev/null 2>&1; then echo "FATAL: $t present in the card-browser image" >&2; exit 1; fi; done; \
    ls /usr/local/share/playwright/chromium-*/chrome-linux64/chrome >/dev/null \
      || { echo "FATAL: pinned Chromium missing" >&2; exit 1; }; \
    test -f /usr/local/lib/node_modules/@playwright/mcp/cli.js

USER 10042:10042
ENV HOME=/tmp \
    NODE_ENV=production \
    CARD_BROWSER_SCRATCH_DIR=/tmp/card-browser
EXPOSE 8931 8932

# Alive = both MCP servers and both guards accept a connection.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const n=require('net');let k=0;for(const p of [8931,8932,3099,3097]){const s=n.connect(p,'127.0.0.1',()=>{s.end();if(++k===4)process.exit(0)});s.on('error',()=>process.exit(1))}setTimeout(()=>process.exit(1),4000)"]

ENTRYPOINT ["tsx", "/opt/card-browser/services/card-browser-server.ts"]
