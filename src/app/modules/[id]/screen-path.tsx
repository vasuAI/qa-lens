"use client";

import { useEffect, useState } from "react";
import {
  describeStep,
  hasLoginCredentials,
  JOURNEY_FLOWS,
  journeyNeedsTarget,
  parsePath,
  resolveBuiltInFromCustomTarget,
  resolveOpenTarget,
  serializePath,
  storyKeywords,
  type AuthFlowName,
  type PathStep,
} from "@/lib/flow";

type Kind = PathStep["kind"];

/** Order: common first; deep link last (optional / needs app scheme). */
const KINDS: { value: Kind; label: string }[] = [
  { value: "reach", label: "Go to screen" },
  { value: "enter", label: "Go into section" },
  { value: "tap", label: "Tap" },
  { value: "flow", label: "Journey flow (E2E)" },
  { value: "login", label: "Login" },
  { value: "type", label: "Type" },
  { value: "back", label: "Back" },
  { value: "wait", label: "Wait" },
  { value: "open", label: "Deep link" },
];

const FLOW_NAMES: { value: AuthFlowName; label: string }[] = (
  Object.entries(JOURNEY_FLOWS) as [AuthFlowName, (typeof JOURNEY_FLOWS)[AuthFlowName]][]
).map(([value, meta]) => ({ value, label: meta.label }));

function blankStep(kind: Kind): PathStep {
  switch (kind) {
    case "login":
      return { kind: "login" };
    case "open":
      return { kind: "open", target: "" };
    case "reach":
      return { kind: "reach", text: "" };
    case "enter":
      return { kind: "enter", text: "" };
    case "flow":
      return { kind: "flow", name: "logout" };
    case "tap":
      return { kind: "tap", text: "" };
    case "type":
      return { kind: "type", value: "", field: "" };
    case "back":
      return { kind: "back" };
    case "wait":
      return { kind: "wait", seconds: 2 };
  }
}

function trailLabel(s: PathStep): string {
  switch (s.kind) {
    case "login":
      return "Login";
    case "open":
      return s.target || "Open…";
    case "reach":
      return s.text ? `→ ${s.text}` : "Go to…";
    case "enter":
      return s.text ? `↳ ${s.text}` : "Go into…";
    case "flow":
      if (s.name === "confirm" && s.target) {
        const builtIn = resolveBuiltInFromCustomTarget(s.target);
        return builtIn ? JOURNEY_FLOWS[builtIn].label : `Flow "${s.target}"`;
      }
      if (s.name === "area" && s.target) return `Screen "${s.target}"`;
      return JOURNEY_FLOWS[s.name].label;
    case "tap":
      return s.text ? (s.optional ? `${s.text}?` : s.text) : "Tap…";
    case "type":
      return s.field ? (/pass|pin|otp/i.test(s.field) ? `••••• → ${s.field}` : `${s.value || "…"} → ${s.field}`) : "Type…";
    case "back":
      return "Back";
    case "wait":
      return `${s.seconds}s`;
  }
}

function readField(name: string) {
  if (typeof document === "undefined") return "";
  // Saved story values live on the hidden inputs. The visible story boxes stay empty on purpose.
  const named = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
  if (named) return named.value;
  const byId = document.getElementById(name);
  return byId && "value" in byId ? String((byId as HTMLInputElement | HTMLTextAreaElement).value) : "";
}

/** Incomplete builder rows — save is also blocked by parsePath on the serialized text. */
function builderErrors(steps: PathStep[]): string[] {
  const errors: string[] = [];
  steps.forEach((s, i) => {
    const n = i + 1;
    if (s.kind === "tap" && !s.text.trim()) errors.push(`Step ${n}: add the exact on-screen label to tap`);
    if (s.kind === "reach" && !s.text.trim()) errors.push(`Step ${n}: add the screen name to go to (e.g. Edit Profile)`);
    if (s.kind === "enter" && !s.text.trim()) errors.push(`Step ${n}: add the section/area to go into (e.g. Learning Lounge)`);
    if (s.kind === "open" && !s.target.trim()) errors.push(`Step ${n}: add a URL or app deep link`);
    if (s.kind === "flow" && journeyNeedsTarget(s.name) && !(s.target || "").trim()) {
      errors.push(
        s.name === "area"
          ? `Step ${n}: type a custom screen/area name (e.g. Logs, More, Edit Profile)`
          : `Step ${n}: type a custom flow/action name (e.g. Logout, Delete Account)`,
      );
    }
    if (s.kind === "type" && (!s.value.trim() || !s.field.trim())) errors.push(`Step ${n}: add both the value and the field label`);
  });
  return errors;
}

/**
 * Generic Screen path editor (any project / app).
 *
 * Standard:
 * 1. Empty path → agents find the screen from the story.
 * 2. Path set → agents run only these steps (in order), then stay there — no free explore.
 * 3. Use tap? for screens that only appear sometimes (language, onboarding, permissions…).
 * 4. Prefer open/link on web when a URL exists; otherwise tap walk.
 *
 * Storage stays free-text `targetPath` for the workers.
 */
export function ScreenPathField({
  defaultValue,
  webUrl: initialWebUrl,
  story: initialStory,
  acceptanceCriteria: initialCriteria,
  testData: initialTestData,
  hasWeb,
  hasMobile,
}: {
  defaultValue: string;
  webUrl: string;
  story: string;
  acceptanceCriteria: string;
  testData: string;
  hasWeb: boolean;
  hasMobile: boolean;
}) {
  const parsed = parsePath(defaultValue);
  const [steps, setSteps] = useState<PathStep[]>(parsed.errors.length ? [] : parsed.steps);
  const [raw, setRaw] = useState(defaultValue);
  const [rawMode, setRawMode] = useState(parsed.errors.length > 0);
  const [webUrl, setWebUrl] = useState(initialWebUrl);
  const [story, setStory] = useState(initialStory);
  const [criteria, setCriteria] = useState(initialCriteria);
  const [testData, setTestData] = useState(initialTestData);

  useEffect(() => {
    const sync = () => {
      setWebUrl(readField("webUrl") || initialWebUrl);
      setStory(readField("story") || initialStory);
      setCriteria(readField("acceptanceCriteria") || initialCriteria);
      setTestData(readField("testData") || initialTestData);
    };
    sync();
    document.addEventListener("input", sync);
    return () => document.removeEventListener("input", sync);
  }, [initialWebUrl, initialStory, initialCriteria, initialTestData]);

  const serialized = rawMode ? raw : serializePath(steps);
  const live = parsePath(serialized);
  const rowErrors = rawMode ? [] : builderErrors(steps);
  const allErrors = [...live.errors, ...rowErrors];
  const keywords = storyKeywords(story, criteria);
  const empty = live.steps.length === 0 && allErrors.length === 0 && !serialized.trim();
  const jumps = live.steps.some((s) => s.kind === "open");
  const needsLogin = live.steps.some((s) => s.kind === "login");
  const loginReady = hasLoginCredentials(testData);

  const setStep = (i: number, next: PathStep) => setSteps((all) => all.map((s, j) => (j === i ? next : s)));
  const removeStep = (i: number) => setSteps((all) => all.filter((_, j) => j !== i));
  const moveStep = (i: number, dir: -1 | 1) =>
    setSteps((all) => {
      const j = i + dir;
      if (j < 0 || j >= all.length) return all;
      const copy = [...all];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });

  const startPath = (seed: PathStep[]) => {
    setRawMode(false);
    setSteps(seed);
  };

  const switchToBuilder = () => {
    const p = parsePath(raw);
    if (p.errors.length) return;
    setSteps(p.steps);
    setRawMode(false);
  };
  const switchToRaw = () => {
    setRaw(serializePath(steps));
    setRawMode(true);
  };

  const checklist = [
    {
      ok: hasMobile || hasWeb,
      label: hasMobile ? "App build uploaded" : hasWeb ? "Web start URL set" : "Upload a build or set a web URL in App & design",
    },
    {
      ok: !empty || !!story.trim() || !!criteria.trim(),
      label: empty ? "Add a story, or add a path below" : "Path set — agents will follow only these steps",
    },
    {
      ok: !needsLogin || loginReady,
      label: needsLogin ? "Test data has email: and password: (required for login)" : "Test account ready when you add a login step",
    },
  ];

  return (
    <div className="grid gap-3">
      <textarea name="targetPath" value={serialized} readOnly className="sr-only" tabIndex={-1} aria-hidden />

      <div className="grid gap-2 rounded-md border border-line bg-surface-2 p-3">
        <div className="label">How path works</div>
        <ul className="grid gap-1 text-[13px] text-muted">
          <li>
            <span className="text-ink">go to</span> — screens / tabs / hubs (Home, More, Edit Profile).{" "}
            <code>go to &quot;Login&quot;</code> opens the login wall (short logout if signed in) for UI + functional —
            not a free explore. Stops when that label/wall is on screen (no auto open of cards).
          </li>
          <li>
            <span className="text-ink">go into</span> — open one content tile under a mid-page section (no card title
            needed).
          </li>
          <li>
            <span className="text-ink">tap</span> — exact buttons / rows (Logout, Yes Logout, Save). Scrolls on the
            current screen if the label is below the fold — you do not write scroll steps.
          </li>
          <li>
            <span className="text-ink">flow …</span> — E2E testing (not navigate-only). Built-ins,{" "}
            <span className="text-ink">Custom flow</span> (journey/action), or{" "}
            <span className="text-ink">Custom screen / area</span> (Logs-style destination UI+functional).
          </li>
          <li>
            <span className="text-ink">go to</span> / <span className="text-ink">tap</span> = reach or press.{" "}
            <span className="text-ink">flow</span> = max relevant UI + functional for that journey/area.
          </li>
        </ul>
        <ul className="mt-1 grid gap-1 text-[12.5px]">
          {checklist.map((c) => (
            <li key={c.label} className={c.ok ? "text-ok" : "text-major"}>
              {c.ok ? "✓" : "○"} {c.label}
            </li>
          ))}
        </ul>
      </div>

      {empty ? (
        <div className="grid gap-3 rounded-md border border-line p-3">
          <div>
            <div className="label mb-1">Start a path</div>
            <p className="text-[13px] text-muted">
              Leave empty to use the story, or choose one way below. You can add more steps after.
            </p>
            {keywords.length > 0 && (
              <p className="mt-2 flex flex-wrap items-center gap-1.5 text-[12.5px]">
                <span className="text-muted">Story words while empty:</span>
                {keywords.slice(0, 8).map((k) => (
                  <span key={k} className="tag">
                    {k}
                  </span>
                ))}
              </p>
            )}
          </div>
          <div className="grid gap-2" role="list">
            <button
              type="button"
              role="listitem"
              className="flex w-full items-start gap-3 rounded-md border border-line bg-surface px-3 py-3 text-left transition-colors hover:border-ink/25 hover:bg-surface-2"
              onClick={() => startPath([{ kind: "reach", text: "" }])}
            >
              <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-line bg-surface-2 font-mono text-[11px] text-muted">
                1
              </span>
              <span className="min-w-0 grid gap-0.5">
                <span className="flex flex-wrap items-center gap-2 text-[13.5px] font-medium text-ink">
                  Go to screen
                  <span className="rounded border border-line px-1.5 py-0.5 text-[10.5px] font-medium uppercase tracking-wide text-muted">
                    Recommended
                  </span>
                </span>
                <span className="text-[12.5px] text-muted">Type the screen name only — e.g. Edit Profile or Home</span>
              </span>
            </button>
            <button
              type="button"
              role="listitem"
              className="flex w-full items-start gap-3 rounded-md border border-line bg-surface px-3 py-3 text-left transition-colors hover:border-ink/25 hover:bg-surface-2"
              onClick={() => startPath([blankStep("tap")])}
            >
              <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-line bg-surface-2 font-mono text-[11px] text-muted">
                2
              </span>
              <span className="min-w-0 grid gap-0.5">
                <span className="text-[13.5px] font-medium text-ink">Tap by label</span>
                <span className="text-[12.5px] text-muted">List exact on-screen labels when you need every tap</span>
              </span>
            </button>
            <button
              type="button"
              role="listitem"
              className="flex w-full items-start gap-3 rounded-md border border-line bg-surface px-3 py-3 text-left transition-colors hover:border-ink/25 hover:bg-surface-2"
              onClick={() => startPath([{ kind: "open", target: "" }])}
            >
              <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-line bg-surface-2 font-mono text-[11px] text-muted">
                3
              </span>
              <span className="min-w-0 grid gap-0.5">
                <span className="text-[13.5px] font-medium text-ink">Deep link</span>
                <span className="text-[12.5px] text-muted">
                  {hasMobile
                    ? "Only if you have the app scheme (e.g. myapp://profile) from your team"
                    : "Web URL or path (e.g. /cart or https://…)"}
                </span>
              </span>
            </button>
          </div>
        </div>
      ) : rawMode ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="label">Raw path</div>
            <button type="button" className="btn btn-ghost h-7 px-2 text-[12.5px]" onClick={switchToBuilder} disabled={live.errors.length > 0}>
              Edit as steps
            </button>
          </div>
          <textarea
            id="targetPath"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            rows={5}
            className="field font-mono text-xs"
            spellCheck={false}
            placeholder={'tap? "…"\nlogin\ntap "…"'}
            aria-invalid={live.errors.length > 0 || undefined}
          />
        </div>
      ) : (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="label">Steps agents will run (in order)</div>
            <div className="flex flex-wrap items-center gap-1">
              <button type="button" className="btn btn-ghost h-7 px-2 text-[12.5px]" onClick={switchToRaw}>
                Edit as text
              </button>
              <button
                type="button"
                className="btn btn-ghost h-7 px-2 text-[12.5px] text-blocker"
                onClick={() => setSteps([])}
                title="Remove all steps (Save setup to persist)"
              >
                Clear path
              </button>
            </div>
          </div>
          <ol className="grid gap-2">
            {steps.map((s, i) => (
              <li key={i} className="grid gap-2 rounded-md border border-line bg-surface-2 p-2.5 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-start">
                <span className="grid size-5 place-items-center rounded-md border border-line bg-surface font-mono text-[11px] text-muted">
                  {i + 1}
                </span>
                <div className="grid min-w-0 gap-2">
                  <select
                    className="field h-9 py-0 text-sm"
                    value={s.kind}
                    onChange={(e) => setStep(i, blankStep(e.target.value as Kind))}
                    aria-label={`Step ${i + 1} type`}
                  >
                    {KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                  {s.kind === "open" && (
                    <div className="grid gap-1">
                      <input
                        className="field font-mono text-xs"
                        value={s.target}
                        onChange={(e) => setStep(i, { kind: "open", target: e.target.value })}
                        placeholder={
                          hasMobile && !hasWeb
                            ? "myapp://profile/edit"
                            : hasMobile
                              ? "myapp://… or https://… or /path"
                              : "/screen or https://…"
                        }
                        aria-label="Deep link or URL"
                      />
                      <p className="text-[12.5px] text-muted">
                        {hasMobile ? (
                          <>Paste the scheme your app registers. If you do not have one, use Go to screen instead.</>
                        ) : (
                          <>Web URL or path relative to the start URL in App &amp; design.</>
                        )}
                      </p>
                      {s.target.trim() && hasWeb && resolveOpenTarget(s.target, webUrl) && (
                        <p className="truncate text-[11.5px] text-muted">
                          Opens <span className="font-mono text-ink">{resolveOpenTarget(s.target, webUrl)}</span>
                          {!webUrl.trim() && s.target.trim().startsWith("/") && <span> — set the start URL in App &amp; design</span>}
                        </p>
                      )}
                    </div>
                  )}
                  {s.kind === "reach" && (
                    <div className="grid gap-1">
                      <input
                        className="field text-sm"
                        value={s.text}
                        onChange={(e) => setStep(i, { kind: "reach", text: e.target.value })}
                        placeholder='Screen or section name, e.g. "Edit Profile" or "Learning Lounge"'
                        aria-label="Destination screen"
                      />
                      <p className="text-[12.5px] text-muted">
                        Stops when that label is on screen (does not auto-open cards underneath). Use Go into section
                        when you need to open a content item under a heading.
                      </p>
                    </div>
                  )}
                  {s.kind === "enter" && (
                    <div className="grid gap-1">
                      <input
                        className="field text-sm"
                        value={s.text}
                        onChange={(e) => setStep(i, { kind: "enter", text: e.target.value })}
                        placeholder='Section / area, e.g. "Learning Lounge"'
                        aria-label="Section to go into"
                      />
                      <p className="text-[12.5px] text-muted">
                        Opens a content tile under that section by layout (no card title needed — works for logo-only
                        cards too). For a specific item, use Tap with that label instead.
                      </p>
                    </div>
                  )}
                  {s.kind === "flow" && (
                    <div className="grid gap-1">
                      <select
                        className="field h-9 py-0 text-sm"
                        value={s.name}
                        onChange={(e) => {
                          const name = e.target.value as AuthFlowName;
                          const next: PathStep = { kind: "flow", name };
                          if (journeyNeedsTarget(name)) next.target = s.kind === "flow" ? s.target || "" : "";
                          setStep(i, next);
                        }}
                        aria-label="Journey flow"
                      >
                        {FLOW_NAMES.map((f) => (
                          <option key={f.value} value={f.value}>
                            {f.label}
                          </option>
                        ))}
                      </select>
                      {journeyNeedsTarget(s.name) && (
                        <input
                          className="field text-sm"
                          value={s.target || ""}
                          onChange={(e) => setStep(i, { kind: "flow", name: s.name, target: e.target.value })}
                          placeholder={
                            s.name === "area"
                              ? 'Screen/area, e.g. Logs or Edit Profile'
                              : 'Flow/action, e.g. Logout or Delete Account'
                          }
                          aria-label={s.name === "area" ? "Custom screen/area name" : "Custom flow name"}
                        />
                      )}
                      <p className="text-[12.5px] text-muted">
                        {s.name === "area"
                          ? "Reaches that screen/tab/section, then full UI + functional E2E there (more than Go to). Nested? Add Go to / Tap before this."
                          : journeyNeedsTarget(s.name)
                            ? "Journey/action E2E: known name → that recipe; otherwise action with Cancel→Confirm (+ UI/functional after). For Logs-style places use Custom screen / area."
                            : "Built-in recipes, or Custom flow / Custom screen/area — both do max relevant UI + functional."}
                      </p>
                    </div>
                  )}
                  {s.kind === "tap" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        className="field min-w-[12rem] flex-1 text-sm"
                        value={s.text}
                        onChange={(e) => setStep(i, { ...s, text: e.target.value })}
                        placeholder="Exact label from your app"
                        aria-label="Tap label"
                      />
                      <label className="flex items-center gap-1.5 text-[12.5px] text-muted" title="Skipped when that control is not on screen">
                        <input
                          type="checkbox"
                          checked={!!s.optional}
                          onChange={(e) => {
                            const next: PathStep = { kind: "tap", text: s.text };
                            if (e.target.checked) next.optional = true;
                            setStep(i, next);
                          }}
                        />
                        only if shown
                      </label>
                    </div>
                  )}
                  {s.kind === "type" && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <input
                        className="field text-sm"
                        value={s.value}
                        onChange={(e) => setStep(i, { ...s, value: e.target.value })}
                        placeholder="Value"
                        aria-label="Type value"
                      />
                      <input
                        className="field text-sm"
                        value={s.field}
                        onChange={(e) => setStep(i, { ...s, field: e.target.value })}
                        placeholder="Field label"
                        aria-label="Field label"
                      />
                    </div>
                  )}
                  {s.kind === "wait" && (
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="number"
                        min={0.5}
                        max={30}
                        step={0.5}
                        className="field w-24"
                        value={s.seconds}
                        onChange={(e) => setStep(i, { kind: "wait", seconds: Math.min(30, Math.max(0, Number(e.target.value) || 0)) })}
                      />
                      seconds
                    </label>
                  )}
                  {s.kind === "login" && (
                    <p className="text-[12.5px] text-muted">
                      Uses email / password / otp from Story &amp; test data, then taps the login button on the current
                      screen.
                    </p>
                  )}
                </div>
                <div className="flex gap-1 sm:flex-col">
                  <button type="button" className="btn btn-ghost h-7 px-2 text-[12px]" onClick={() => moveStep(i, -1)} disabled={i === 0} aria-label="Move up">
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost h-7 px-2 text-[12px]"
                    onClick={() => moveStep(i, 1)}
                    disabled={i === steps.length - 1}
                    aria-label="Move down"
                  >
                    ↓
                  </button>
                  <button type="button" className="btn btn-ghost h-7 px-2 text-[12px] text-blocker" onClick={() => removeStep(i)} aria-label="Remove step">
                    ✕
                  </button>
                </div>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap gap-2 border-t border-line pt-2">
            <span className="self-center text-[11.5px] uppercase tracking-wide text-muted">Add</span>
            {KINDS.map((k) => (
              <button key={k.value} type="button" className="btn h-7 px-2.5 text-[12.5px]" onClick={() => setSteps((all) => [...all, blankStep(k.value)])}>
                + {k.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!empty && live.steps.length > 0 && allErrors.length === 0 && (
        <div className="grid gap-2.5 rounded-md border border-line bg-surface-2 p-3">
          <div className="label">
            Route agents will follow
            <span className="ml-1.5 font-normal normal-case tracking-normal text-muted">
              · {jumps ? "includes open / deep link" : "go to / tap / login"} · then stay
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Path overview">
            {live.steps.map((s, i) => (
              <span key={i} className="flex items-center gap-1.5">
                {i > 0 && (
                  <span className="text-faint" aria-hidden>
                    →
                  </span>
                )}
                <span className="inline-flex max-w-[14rem] items-center truncate rounded-md border border-line bg-surface px-2 py-1 text-[12.5px] font-medium">
                  {trailLabel(s)}
                </span>
              </span>
            ))}
          </div>
          <ol className="grid gap-1.5">
            {live.steps.map((s, i) => (
              <li key={i} className="flex gap-2.5 text-[13.5px]">
                <span className="grid size-5 shrink-0 place-items-center rounded-md border border-line bg-surface font-mono text-[11px] text-muted">
                  {i + 1}
                </span>
                <span>
                  {describeStep(s)}
                  {s.kind === "open" && hasWeb && resolveOpenTarget(s.target, webUrl) && webUrl.trim() && (
                    <span className="text-muted"> → {resolveOpenTarget(s.target, webUrl)}</span>
                  )}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {allErrors.length > 0 && (
        <ul className="grid gap-1 text-xs text-blocker" role="alert">
          {allErrors.map((err, i) => (
            <li key={i}>{err}</li>
          ))}
        </ul>
      )}

      {needsLogin && !loginReady && (
        <p className="rounded-md border border-major/40 bg-surface-2 px-3 py-2 text-[13px] text-major" role="status">
          Path includes <code>login</code>, but Story &amp; test data has no <code>email:</code> / <code>password:</code>{" "}
          lines. Add the test account, then Save — otherwise the run stops on that step.
        </p>
      )}

      <p className="text-xs text-muted">
        Syntax: <code>go to &quot;…&quot;</code> · <code>go into &quot;…&quot;</code> · <code>flow …</code> ·{" "}
        <code>tap &quot;…&quot;</code> · <code>login</code> · <code>open myapp://…</code> ·{" "}
        <code>type &quot;…&quot; into &quot;…&quot;</code> · <code>back</code> · <code>wait 2</code>. Clear path only
        empties the editor — use <span className="text-ink">Save setup</span> to keep or remove it for good.
      </p>
    </div>
  );
}
