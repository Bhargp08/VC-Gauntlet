# Venture Gauntlet Render delivery

The public app is one Node process. It serves the built frontend and the `/api` routes. There is no separate frontend service and no database.

## Service

- Type: web service, runtime `docker` (the `Dockerfile` in this directory)
- Blueprint: `render.yaml` at the repository root, with `rootDir` pointing here
- Health check: `GET /api/provider-status`
- URL: the `onrender.com` hostname Render assigns to the service
- Plan: `free` in the blueprint; a paid instance removes spin-down and cold starts

The image does not need Render-specific changes:

- `node:22-bookworm-slim`, `npm ci`, `npm run build`, then `npm prune --omit=dev`
- `HOST=0.0.0.0` is set in the image, and Render injects `PORT` (default `10000`), which `src/production.ts` reads
- `PARTY_OUTPUT_DIR=/app/dist` and `XDG_CACHE_HOME=/tmp/venture-gauntlet-cache` are set in the image

Binding loopback instead of `0.0.0.0`, or ignoring `PORT`, is the usual cause of a deploy that builds but never passes its health check.

## Secrets

- `OPENAI_API_KEY` — server-side runtime credential. Not attached to this session and not set on the service, so `/api/provider-status` stays honest (`configured: false`) and debate generation returns `missing_credentials` instead of sample output. Set it in the Render dashboard under **Environment** (the blueprint declares it with `sync: false`, so Render prompts for it), then let the service redeploy so the running process inherits it. Optional: `OPENAI_BASE_URL`, `GAUNTLET_MODEL`.
- Never commit a key, put it in the `Dockerfile`, or bake it into the build. A variable set only for the build step does not reach the runtime process.

## Build and start

From `projects/6db221e81402447b835e925767b72e7a`, which is what the container does:

- Install: `npm ci`
- Test: `npm test`
- Build: `npm run build` with `PARTY_OUTPUT_DIR` and `XDG_CACHE_HOME`
- Start: `node scripts/start.mjs`

## When it deploys

`autoDeployTrigger: commit` deploys every push to the connected branch. Render builds the image, starts it, and only routes traffic once the health check succeeds; a failed build or health check leaves the previous deploy serving. Pull request previews are available if `previewsEnabled` is turned on for the service.

## Database

Runs and Chair chat live in process memory. A restart or new deploy drops them. Do not add a database only for delivery.

If persistence is added later:

1. Add the migration as a pre-deploy command so it runs after the build and before traffic shifts.
2. Point it at the already provisioned database URL. Do not recreate or wipe that database on deploy.
3. Keep the migration idempotent. Fail the release if it fails.

## Recovery

1. Open the service in the Render dashboard and check **Logs** for the failing deploy. Build failures and runtime failures are separate sections.
2. If the health check fails, Render keeps the previous deploy live. Confirm `GET /api/provider-status` locally against the image before redeploying.
3. Roll back with **Deploys** → pick the last healthy deploy → **Rollback**. There is no database to restore.
4. After any rollback, confirm `GET /api/provider-status` and `POST /api/debate/start` on the public URL. A page response alone is not enough.
