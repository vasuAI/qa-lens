# QA Lens redesign proposal

Status: **applied** to the portal on 25 Nov 2026 (sidebar layout, new theme, Issues, Run, Run detail, Sign in).

- Clickable mockup: [redesign-mockup.html](redesign-mockup.html) (switch screens and light/dark at the top)
- All screenshots: [screens/](screens/) · zip: [qa-lens-screens.zip](qa-lens-screens.zip)

## Why change it

The current portal works, but it looks generic and machine-made:

- A teal colour on everything, with every block in the same rounded card.
- Large bold headings and one long column, so every screen looks the same.
- Severity shown as coloured card borders and capital letters, which adds noise without adding information.
- No navigation between projects and modules: you go back to the home page every time.

## Design direction

A calm, professional SaaS look, in the spirit of Linear and Vercel.

| Area | Current | New |
|---|---|---|
| Layout | Single column, top bar only | Left sidebar with projects, modules and issue counts; breadcrumb top bar |
| Colour | Teal accent everywhere | Neutral grey surfaces, one indigo accent; severity colour only on small badges |
| Type | Inter + Space Grotesk headings | Geist for text, Geist Mono for IDs, numbers and timings |
| Cards | Rounded cards for every block | Thin 1px borders, dense rows for lists, cards only for real objects |
| Issues | Severity cards, chips, list and detail | Severity strip with change since last run, filter by surface (Web, Design, API), numbered steps, before/after screenshots |
| Run | One card per agent, stacked | Four agents side by side, live progress, screenshot strip and a timeline (login, target screen, failures) |
| Status | None | Header shows if the worker, emulator and simulator are online |
| Dark mode | Colours inverted | Designed dark palette |

## Screens

### 1. Issues report

**Current**

![Current issues report](screens/current-1-issues-report.png)

**New (light)**

![New issues report, light](screens/new-design-1-issues-report-light.png)

**New (dark)**

![New issues report, dark](screens/new-design-1-issues-report-dark.png)

### 2. Run

**Current**

![Current run tab](screens/current-2-run.png)

**New (light)**

![New run screen, light](screens/new-design-2-run-light.png)

**New (dark)**

![New run screen, dark](screens/new-design-2-run-dark.png)

### 3. Run detail (new screen)

Today a run is a progress bar and a raw log on the Run tab. The new page shows one run: a summary per phase (explore, functional tests, Figma compare), a warning when something limited the run, the screens visited with real screenshots, steps you can open (before and after screenshots, timing, Figma pairing), functional test results and the Figma pairs. The full log stays one click away. Data below is the real CWC Auth Android run.

**New (light)**

![New run detail, light](screens/new-design-4-run-detail-light.png)

**New (dark)**

![New run detail, dark](screens/new-design-4-run-detail-dark.png)

Ideas taken from the Stitch concept: a page per run, phase cards, a frame timeline, expandable steps and a retry/limit warning. Left out: all-caps monospace headings, many accent colours on one screen, controls we do not have (diff threshold, recording badge) and made-up numbers.

### 4. Sign in

**Current**

![Current sign in](screens/current-3-sign-in.png)

**New (light)**

![New sign in, light](screens/new-design-3-sign-in-light.png)

**New (dark)**

![New sign in, dark](screens/new-design-3-sign-in-dark.png)

### 5. Projects (current only)

In the new design the projects list moves into the sidebar, so this page becomes an overview of recent runs and open issues.

![Current projects page](screens/current-4-projects.png)

## Notes

- The mockup uses placeholders where the real portal shows screenshots and live data.
- What stays the same: every feature, tab and action. This is a visual and navigation change only.
- After approval: apply the new tokens and fonts, add the sidebar layout, then restyle Issues, Run, Inputs, Test cases, Users and Sign in, and check each screen in light and dark.

## Open questions

1. Accent colour: indigo, or a brand colour?
2. Sidebar: keep it, or keep the current top-bar-only layout?
3. Anything from the current design to keep?
