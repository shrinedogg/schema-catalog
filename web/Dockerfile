# Self-hosted Flux Schema Catalog MCP server.
# Stage 1: bundle the Node entry with bun. Stage 2: slim Node runtime, non-root.
# Build context is web/ (see .github/workflows/build-image.yaml, or:
#   docker build -f web/Dockerfile -t flux-schema-mcp web)
FROM oven/bun:1.4 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun build src/selfhost/index.ts --target node --format esm --outfile dist/selfhost.mjs

FROM node:22-slim
ENV PORT=8080
WORKDIR /app
COPY --from=build /src/dist/selfhost.mjs /app/selfhost.mjs
USER node
EXPOSE 8080
CMD ["node", "/app/selfhost.mjs"]
