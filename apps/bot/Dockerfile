# crove-bot: the meeting bot's stream reader (L4b-4, #6082, ADR-0052).
# Build from the repository root:
#   docker build -f apps/bot/Dockerfile -t crove-bot .
# Node only: no database client, no AI SDK, no credentials, no ffmpeg. It reads one Zoom RTMS audio stream with the short-lived grant it is given on standard input and hands WAV pieces to the kernel's chunk endpoint.
# It listens on no port. Run it on a network whose only route out is to Zoom's media hosts and the kernel (the grant's addresses are also held to BOT_ALLOWED_HOSTS inside the process: setting it replaces the Zoom default, and an entry needs two labels), with a read-only root file system,
# no capabilities and a small memory limit (the audio waiting for the kernel is held to two minutes). Nothing starts it yet: the worker that does is a later slice.
# Base images are pinned by digest (the same Node as crove-media); see "Updating pinned images" in AGENTS.md.
FROM node:26-slim@sha256:193fe51b64e77981119c98c2002c9e32a70e2f006fb4d25068ce0558998917f0 AS build
WORKDIR /app
ENV CI=true
# pnpm 10 is plain JavaScript; it downloads the pnpm version pinned in package.json (packageManager).
RUN npm install -g pnpm@10.34.7 --no-fund --no-audit
COPY . .
# Only crove-bot: its one dependency is undici, the WebSocket behind the connect-time egress guard (#7117).
RUN pnpm install --frozen-lockfile --prod --filter "@ludy/bot..." \
 && rm -rf apps/bot/test

FROM node:26-slim@sha256:193fe51b64e77981119c98c2002c9e32a70e2f006fb4d25068ce0558998917f0
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and read only for the service user: the service cannot change its own code.
COPY --from=build /app/package.json /app/package.json
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/apps/bot /app/apps/bot
USER node
# No inspector: SIGUSR1 must not open a debugger port on the service. The grant arrives on standard input (docker run -i), never in an argument or an environment variable.
ENTRYPOINT ["node", "--disable-sigusr1", "apps/bot/src/main.ts"]
