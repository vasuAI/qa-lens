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
prisma/schema.prisma     Projects, modules, test cases, runs, issues
```

The web app only queues jobs. The worker does the slow work, so later agents (Playwright for web, Appium for
mobile, Figma compare) can be added as new queues and scaled separately.

## Not done yet

- Web design compare is tested against a Figma-format fixture only; try it on a real desktop Figma file
- Story-specific web/app test steps (needs Claude live mode); today the agents run generic form tests
- iOS on real iPhones (the agent uses the simulator)
