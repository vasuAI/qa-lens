# QA Lens

AI-assisted manual QA portal: **user story → AI test cases → QA approval → API / web / mobile agents → Figma compare → severity-ranked issue report → Jira**.

## Run it locally

Needs Node 20+ and Docker Desktop.

```bash
npm install
npm run db:up        # Postgres in Docker (port 5433)
npm run db:migrate   # create tables
npm run db:seed      # optional: FoodGo demo project with a buggy demo API
npm run dev          # web app on http://localhost:3000 + background worker
```

The first time you open http://localhost:3000 it asks you to create the admin account. Admins add the team
under **Users** with one of three roles: **Admin** (everything + users), **QA** (edit the setup, run agents, review
issues, send to Jira) or **Viewer** (read-only, CSV export).

Open **FoodGo (demo)** → **Checkout & Payment**, then:

1. **Test cases** → Generate test cases → Approve all
2. **Run** → Run API agent
3. **Issues report** → two planted bugs show up (a 500 Blocker and a missing phone validation)

Web agent demo: **FoodGo (demo)** → **Web: login & pages** → **Run** → Run web agent. The demo site
(`/api/demo/web`) has planted bugs: an empty login form sent with no message, a broken link and image, a page
that breaks on phones, and a dashboard whose orders API returns 500. The agent logs in with the demo account
from Test data and crawls the pages behind the login too. Needs `npx playwright install chromium` once.

iOS agent demo: `./demo/ios/build.sh` builds a small SwiftUI app for the simulator
(`storage/demo/FoodGoDemo-simulator.zip`). Upload it in **FoodGo (demo) → iOS app → Setup → Mobile build (iOS
simulator)**, then **Run iOS agent**. It has two planted bugs: an empty login shows no message, and "Today's offers"
crashes. Needs Xcode; the first run builds WebDriverAgent (a few minutes). Your own app: upload its `.ipa` (TestFlight, ad-hoc
or development build). On an Apple Silicon Mac the portal converts it to run on the simulator: it retags each binary
for the iOS Simulator and re-signs it ad hoc. App Store downloads are encrypted and cannot be converted, and device-only
features (push, camera) don't work in the simulator. A simulator build also works: zip the `.app` from
`Products/Debug-iphonesimulator`.

## Deep screens (product page, cart, profile…)

The web and mobile agents read the story and acceptance criteria: buttons and links with those words are tried first,
and the screen that shows most of them is the module's target screen. Forms found after logging in are tested too (the
agent logs in again before each test).

**Screen path** (Setup → Screen path) is optional and project-agnostic:

1. **Best:** `go to "Edit Profile"` — name the destination. Agents find that screen and auto-skip tutorials
   (Next, Get Started, Skip…). You do not need every intermediate tap.
2. Add `login` when the screen is behind sign-in (`email:` / `password:` in Test data).
3. Exact `tap "…"` / `tap? "…"` only when you must force a control; empty path = explore from the story.
4. Prefer `open /…` or a deep link on web when you know the URL. When a path is set, agents follow it and stay
   (no free wander of the rest of the app).

## API load, contract and security tests

**Setup → API → Load test** holds the defaults; **Run → API load test** starts one (pick the test type there).
It uses the same picked APIs, base URL, auth headers and Extra params as the API agent.

| Test type | What it answers | Shape |
|---|---|---|
| Smoke | Does it work with a few users at once? | 5 users, about 1 min |
| Load | Does it hold the expected peak? | Ramp to peak, hold "Minutes at peak" |
| Stress | Where does it break, and does it fail cleanly? | Steps of 50%, 100%, 150%, 200%, 300% of peak |
| Spike | Does it survive a sudden rush and recover? | 10% baseline, jump to peak, back to 10% |
| Soak | Does it slow down over a long run? | Peak for "Minutes at peak" (hours, typically) |

- **Pass limits**: p95 response time and error rate, judged per endpoint at the peak (ramps are left out).
  A broken limit becomes an Issue (surface "API load", category Performance) with the numbers as evidence.
  Each run is compared with the last run of the same type and user count. A finding seen in one run only is
  filed at 70% (Needs review); when the last comparable run had it too, it is filed at 90% (confirmed).
- **Report**: the run page shows the summary, checks, per-endpoint table, errors with an example answer, stages
  and charts. **Open report** gives one HTML page like a JMeter or Gatling report: summary cards, Apdex
  (T = the p95 limit, F = 4T; failed requests count as frustrated), statistics per endpoint (samples, failed,
  error %, avg, min, median, p90, p95, p99, max, req/s, Apdex), responses by status, response time ranges and
  distribution, errors by type and by endpoint with up to 5 failed requests each (path and answer), charts over
  time (users, throughput, p95 and median per endpoint, req/s, errors, status codes per second, response time
  against users), stages and test setup. **Download HTML** saves it (no scripts, prints well, light and dark);
  **Every request (CSV)** has one row per request in JMeter's CSV columns.
- **Test users** (CSV, first row names the columns) give each virtual user its own values: `{{email}}` in
  bodies, `{id}` in paths, and a column named like an auth header (e.g. `Authorization`) replaces it per user.
- **Flow** chains requests: `POST /auth/login {"email":"{{email}}"} -> token = data.token` then
  `GET /orders/{orderId}`, with `Authorization: Bearer {{token}}` in the auth headers.
- **Preflight**: before any load, each test user runs the flow once (or each endpoint is called once). What fails
  with a 4xx for one user is left out and named, so wrong test data never turns into a wall of errors.
- **Engine**: [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) when it is installed on the worker
  machine (`brew install k6`, or set `K6_PATH`; tested with k6 v2.4; v1 flags are kept but untested), else a built-in Node engine in its own process. Use k6, on a
  machine near the server, for real numbers; the built-in engine is for small loads.
- **Write endpoints** (POST, PUT, PATCH, DELETE) join only when **Include write endpoints** is on and each one is
  ticked. With **Delete what the run created** (on by default), the id of each record a POST made (`id`, `_id`,
  `uuid`, `data.id`…) is kept and deleted after the run through the matching `DELETE <path>/{param}`, with the
  same user's auth; the run log says how many were deleted. Up to `LOAD_CLEANUP_MAX` (20000) records per run.
  Every request carries `X-QA-Lens-Run: <run id>`, so the backend can find what cleanup could not.
- **Guardrails**: load runs only go to localhost, private IPs or hosts named staging/dev/qa/uat/test/sandbox/
  preview. Any other host needs who approved it and an allowed time window (`22:00-06:00`, worker machine time):
  a run cannot start outside it and stops itself when it ends. Hard caps in
  `.env`: `LOAD_MAX_USERS` (300), `LOAD_MAX_MINUTES` (240), `LOAD_MAX_RPS` (1000), and a run stops itself when
  `LOAD_ABORT_ERROR_PCT` (50) of requests fail for 15 s. Stop ends the engine at once; Pause is not offered.
- **Load worker near the server**: `WORKER_QUEUES=load npm run worker` on a machine close to the API takes only
  load runs (names: cases, api, load, mobile, ios, web, design; comma separated; empty means all). Start the main
  worker with the other names so the two do not race. That machine needs the same `DATABASE_URL`, and the same
  `STORAGE_DIR` (shared disk) for the CSV download.

### Load runs from CI

Set `QA_LENS_CI_TOKEN` (24 characters or more) in `.env` and restart. Then a pipeline can start a run and wait:

```bash
RUN=$(curl -s -X POST "$QA_LENS_URL/api/ci/load-runs" -H "Authorization: Bearer $QA_LENS_CI_TOKEN" \
  -H "Content-Type: application/json" -d '{"moduleId":"<module id>","preset":"smoke"}' | jq -r .runId)
until [ "$(curl -s "$QA_LENS_URL/api/ci/load-runs/$RUN" -H "Authorization: Bearer $QA_LENS_CI_TOKEN" | jq .done)" = true ]; do sleep 15; done
curl -s "$QA_LENS_URL/api/ci/load-runs/$RUN" -H "Authorization: Bearer $QA_LENS_CI_TOKEN" | jq -e '.result == "pass"'
```

The answer has `status`, `result` (`pass`, `fail`, `not judged`, `error`), `summary`, `checks`, `issues`,
`runUrl` and `reportUrl`. The preset is optional (the module's default). Without the token the routes answer 403.

Demo: `node demo/load-api/server.mjs` starts a small API on port 4010 with planted bugs (an endpoint that slows
down under load, a price returned as text, an endpoint with no auth check, profiles readable by any user, a 500 on
malformed JSON, every 50th order failing with a 500, a double submit creating two orders, no limit on failed
logins). In a project, paste `http://127.0.0.1:4010/openapi.json` under **Setup → API**, pick its APIs,
set the base URL to `http://127.0.0.1:4010`, auth header `Authorization: Bearer tok-a` and Extra param `userId: u1`.
For the other-user check, add Test users `email,password,userid,authorization` with rows for `qa1@example.com`
(`u1`, `Bearer tok-a`) and `qa2@example.com` (`u2`, `Bearer tok-b`), password `Test@123`.

The **API agent** card has **Contract and security checks** (on by default): every 2xx response is checked
against the response schema in the OpenAPI spec, and each endpoint is called without auth, with an invalid token,
with malformed JSON and a 2 MB body (write endpoints), 20 times in parallel, and, with two or more test users, as
user B on user A's path. The login endpoint gets 15 wrong passwords for a made-up account; no 429 or lockout is a
finding. Each non-public POST is sent twice at once; a 5xx or two records is a finding, and what it made is
deleted. Login, health and similar public paths are not flagged for missing auth.

## Jira

Add to `.env` and restart: `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` (id.atlassian.com → Security → API
tokens), `JIRA_PROJECT_KEY`, optionally `JIRA_ISSUE_TYPE` (default Bug) and `PORTAL_URL`. Each issue then has
**Send to Jira**, and the report has **Send confirmed to Jira**. Screenshots go as attachments.

## AI mode

Set in `.env`:

| `AI_MODE` | What happens |
|---|---|
| `auto` (default) | Uses Claude when `ANTHROPIC_API_KEY` is set, otherwise mock mode |
| `live` | Always Claude |
| `mock` | Rule-based responses, no API calls, no cost. Good for demos and development |

`AI_MODEL` defaults to `claude-opus-5-5`. Restart `npm run dev` after changing `.env`.

## How it is built

```
src/app/                 Next.js 16 pages + server actions (UI, CRUD)
src/app/api/demo/        Demo "FoodGo" API with two deliberate bugs
src/lib/ai.ts            Claude calls: generate cases, plan API checks, judge results (+ mock mode)
src/lib/openapi.ts       Reads OpenAPI/Swagger (JSON or YAML)
src/lib/queue.ts         pg-boss job queue (stored in Postgres, no Redis)
worker/index.ts          Background worker that runs AI jobs and API checks
src/lib/load.ts          Load test settings, stages, plan, collector and pass/fail rules
src/lib/contract.ts      Response checks against the OpenAPI schemas
worker/api-load.ts       Load run: preflight, engine (k6 or built-in), live log, cleanup, report, issues
src/lib/load-report-html.ts  The standalone HTML load report
worker/api-security.ts   Security and robustness checks of the API agent
prisma/schema.prisma     Projects, modules, test cases, runs, issues
```

The web app only queues jobs. The worker does the slow work, so later agents (Playwright for web, Appium for
mobile, Figma compare) can be added as new queues and scaled separately.

## Not done yet

- Web design compare is tested against a Figma-format fixture only; try it on a real desktop Figma file
- Story-specific web/app test steps (needs Claude live mode); today the agents run generic form tests
- iOS on real iPhones (the agent uses the simulator)
