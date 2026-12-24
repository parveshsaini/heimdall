# One image for every service. deploy/compose.yaml says which one each container runs.

# The version pnpm installs for this project. A test compares the two.
FROM node:24.24.0-trixie-slim AS base

FROM base AS build
WORKDIR /app
# Takes the pnpm version from package.json.
RUN corepack enable
COPY . .
RUN pnpm install --prod --frozen-lockfile

FROM base
# Gives this repository's workflows access to the image on GitHub.
LABEL org.opencontainers.image.source=https://github.com/parveshsaini/tomato
WORKDIR /app
COPY --from=build /app .
ENV NODE_ENV=production HOST=0.0.0.0
USER node
