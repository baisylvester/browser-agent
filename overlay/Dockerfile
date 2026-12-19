# Overlay agent server. Build from the overlay folder:
#   docker build -t browser-agent-server overlay
# Run (secrets come from the environment, never the image):
#   docker run -p 8787:8787 -e AGENT_TOKEN=... -e ANTHROPIC_API_KEY=... browser-agent-server
FROM node:26-slim

WORKDIR /app

# Install only the server workspace; the extension's manifest is needed for the lockfile to match.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY extension/package.json extension/
RUN npm ci --workspace server --ignore-scripts && npm cache clean --force

COPY shared shared
COPY server/tsconfig.json server/
COPY server/src server/src

# HOST=0.0.0.0 makes the server refuse to start unless AGENT_TOKEN is set.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD ["node", "-e", "require('net').connect(+process.env.PORT,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"]
CMD ["node", "--import", "tsx", "server/src/index.ts"]
