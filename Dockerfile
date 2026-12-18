# One image for every Node component (simulator now; intake, worker and tools later).
# The command is chosen per service in docker-compose.yml. TypeScript runs through tsx.
FROM node:22.15.0-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
# tsx is needed at runtime, so install dev dependencies too (local Docker only).
RUN npm ci --include=dev --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY sim ./sim
COPY tools ./tools

# The simulator journal volume mounts here; owned by the runtime user.
RUN mkdir -p /data && chown node:node /data

USER node
