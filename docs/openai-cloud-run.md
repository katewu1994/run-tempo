# RunTempo on Cloud Run

The root Dockerfile builds the browser app and the Express backend into one image. Serving both from the same origin is the simplest setup. Local track analysis, arrangement, preview and WAV export work without an OpenAI key.

## What AI ranking sends

When a runner requests AI ranking, the browser sends the workout, planner rules, candidate scores and features for shortlisted tracks. It replaces local track IDs and filenames with temporary IDs and keeps audio and folder paths on the device. This applies to ranking. YouTube imports and cover lookups use separate backend routes.

The backend validates those references, sends each shortlisted track's features once and requests only ordered lists of track IDs per segment using [OpenAI Structured Outputs](https://developers.openai.com/api/docs/models/gpt-6.2-sol). It sets `store: false` for the Responses API call. It discards unknown or duplicate choices, fills gaps using candidate scores and generates the title, score explanations, BPM interpretations and click preferences in code. The browser verifies the returned IDs and computes timing, tempo adjustments and transitions.

A refusal, incomplete response or ranking without a usable choice triggers local arrangement. The browser also falls back if the service is unavailable, busy or too slow.

## Runtime configuration

| Backend variable | Default | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | Unset | Enables AI ranking. Keep it in Secret Manager in production. |
| `OPENAI_MODEL` | `gpt-6.2-sol` | Overrides the model. Use a model with Responses API and strict JSON schema support. The default uses reasoning effort `low`. An explicit `gpt-6-luna` override uses `none`. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1/responses` | Full Responses endpoint. Use only a trusted endpoint because it receives the key and metadata. |
| `OPENAI_REQUEST_TIMEOUT_MS` | `60000` | Upstream deadline including reading the response. Keep this below the browser timeout of 70 seconds. |
| `OPENAI_PLAN_RATE_LIMIT` | `10` | Ranking requests per IP per 15 minutes, per instance. |
| `OPENAI_PLAN_CONCURRENCY` | `3` | Simultaneous ranking requests per instance. |
| `BASIC_AUTH_USERNAME`, `BASIC_AUTH_PASSWORD` | Unset | Set both to protect the entire app with shared Basic Auth over HTTPS. Setting just one blocks access. |
| `PORT` | `8080` | Cloud Run supplies the listening port. |
| `STATIC_ASSETS_DIR` | `/app/public` in the combined image | Directory containing the built frontend. |
| `ALLOWED_ORIGINS` | Local development origins | Comma-separated browser origins for a split deployment. |

Each AI call allows up to 256 KiB of compact planner input. The output limit scales with the number of segments and ranked IDs, up to 4,096 tokens including reasoning. In-memory limits reset on restart and apply separately to each replica. For a paid deployment, restrict access, set an instance limit and monitor API usage. These limits do not enforce a global spending cap.

## Run the production image locally

From the repository root, build and run the combined image.

```bash
docker build -t run-tempo .
docker run --rm -p 127.0.0.1:8080:8080 run-tempo
```

Open [RunTempo](http://localhost:8080). To test AI ranking, add `--env-file backend/.env` before the image name after creating that file locally. Never put the key in a `VITE_` variable, a build argument or a committed file.

## Deploy a new service

Select the Google Cloud project and region first. These examples use separate, **new** service names. Review existing access and secret bindings before updating any running service. The [Cloud Run public access flag](https://cloud.google.com/run/docs/authenticating/public) lets unauthenticated requests reach the container.

### Public service with local planning

```bash
gcloud run deploy run-tempo-public \
  --source . \
  --region asia-northeast1 \
  --no-invoker-iam-check
```

Leave the OpenAI key unset. Other backend routes, including YouTube imports, are public too.

### Shared login with AI ranking

Create separate secrets for the OpenAI key and a strong shared password. Grant the runtime service account [Secret Manager Secret Accessor](https://cloud.google.com/run/docs/configuring/services/secrets) on those secrets. Replace the example secret names and version numbers with your own.

```bash
gcloud run deploy run-tempo \
  --source . \
  --region asia-northeast1 \
  --no-invoker-iam-check \
  --update-env-vars BASIC_AUTH_USERNAME=runner \
  --update-secrets OPENAI_API_KEY=runtempo-openai:1,BASIC_AUTH_PASSWORD=runtempo-password:1
```

Here the app enforces the login. Confirm an unauthenticated request returns HTTP 401 before sharing the URL.

## Upgrade an existing service

An existing `OPENAI_MODEL` value takes precedence over the code default. Remove the old line from your local environment and any deployment templates. To use the new default on Cloud Run, [remove just that variable](https://cloud.google.com/sdk/gcloud/reference/run/deploy) when deploying the updated code.

```bash
gcloud run deploy run-tempo \
  --source . \
  --region asia-northeast1 \
  --remove-env-vars OPENAI_MODEL
```

Keep the service's current access policy and secrets. To pin a model instead, replace the last flag with `--update-env-vars OPENAI_MODEL=gpt-6.2-sol`. Check model access and [pricing](https://developers.openai.com/api/docs/models) before enabling paid traffic.

## Verify a deployment

1. Open `/health`. Confirm the service name and configured model.
2. Open `/api/openai/status`. A connected status confirms that the key can retrieve the model. It does not verify billing, quota or generation. A service without a key should report unavailable.
3. With a small library, generate a local mix, preview a transition and export the WAV. On the paid service, request AI ranking and confirm that the UI reports an AI-assisted result. This step makes a billable call.
4. If ranking falls back, check `POST /api/openai/mix-plan` in the browser network panel. HTTP 400 indicates invalid input, 429 the per-IP limit, 503 a busy or misconfigured service, and 502 a provider or ranking failure. For limit responses, check `Retry-After`.

## Separate frontend and backend

The backend-only image builds from `backend/`. Prefer a same-origin proxy for authenticated deployments. The current browser client does not attach cross-origin login credentials. CORS limits browser origins and cannot protect a paid endpoint against direct requests.

For direct cross-origin requests, set `ALLOWED_ORIGINS` on the backend to the exact frontend origin. Build the frontend with its backend origin, without an `/api` suffix.

```bash
VITE_PLANNER_API_BASE_URL=https://api.example.com npm run build
```

The root Dockerfile also accepts `--build-arg VITE_PLANNER_API_BASE_URL=https://api.example.com`. Leave this variable unset for the combined service.
