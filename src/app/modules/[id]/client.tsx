"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { saveInputs, sendToJira, type JiraState, type SaveState } from "@/app/actions";

/** Re-renders the page every few seconds while a background job is running. */
export function AutoRefresh({ active, everyMs = 2000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => router.refresh(), everyMs);
    return () => clearInterval(t);
  }, [active, everyMs, router]);
  return null;
}

type Inputs = {
  id: string;
  storyKey: string | null;
  story: string;
  acceptanceCriteria: string;
  testData: string;
  apiSpec: string;
  apiBaseUrl: string;
  apiAuthHeader: string;
  figmaUrl: string;
  webUrl: string;
  targetPath: string;
};

const SUBTABS = [
  { key: "app", label: "App & design" },
  { key: "story", label: "Story & test data" },
  { key: "api", label: "API" },
  { key: "path", label: "Screen path" },
] as const;
type SubTab = (typeof SUBTABS)[number]["key"];

/**
 * All module inputs in one form, split into sub-tabs. Every panel stays mounted (only hidden), so one
 * Save keeps what was typed on the other tabs. The open tab is kept in ?in= so a link or reload returns to it.
 */
export function InputsForm({ mod, builds, initial }: { mod: Inputs; builds: { android: Build; ios: Build }; initial?: string }) {
  const [state, action, pending] = useActionState<SaveState, FormData>(saveInputs, null);
  const [tab, setTab] = useState<SubTab>(SUBTABS.some((t) => t.key === initial) ? (initial as SubTab) : "app");
  const pick = (t: SubTab) => {
    setTab(t);
    const url = new URL(window.location.href);
    url.searchParams.set("in", t);
    window.history.replaceState(null, "", url);
  };
  const appSet = [builds.android.id, builds.ios.id, mod.webUrl, mod.figmaUrl].filter(Boolean).length;
  const status: Record<SubTab, string> = {
    app: `${appSet}/4`,
    story: mod.story || mod.acceptanceCriteria ? "✓" : "",
    api: mod.apiSpec ? "✓" : "",
    path: mod.targetPath ? "✓" : "",
  };
  const panel = (t: SubTab) => ({ hidden: tab !== t, role: "tabpanel" as const, id: `inputs-${t}`, className: "grid gap-4" });

  return (
    <form action={action} className="grid gap-4">
      <input type="hidden" name="moduleId" value={mod.id} />
      <div role="tablist" aria-label="Inputs" className="flex w-fit flex-wrap gap-1 rounded-lg border border-line bg-surface-2 p-1">
        {SUBTABS.map((t) => (
          // Links, not buttons: a viewer's disabled fieldset would switch buttons off, but tabs must still work.
          <a
            key={t.key}
            href={`?tab=inputs&in=${t.key}`}
            role="tab"
            aria-selected={tab === t.key}
            aria-controls={`inputs-${t.key}`}
            onClick={(e) => {
              e.preventDefault();
              pick(t.key);
            }}
            className={`flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] ${tab === t.key ? "bg-surface font-medium text-ink shadow-sm" : "text-muted hover:text-ink"}`}
          >
            {t.label}
            {status[t.key] && <span className={`font-mono text-[11px] ${status[t.key] === "✓" ? "text-ok" : "text-faint"}`}>{status[t.key]}</span>}
          </a>
        ))}
      </div>

      <div {...panel("app")}>
        <p className="-mb-1 text-[13px] text-muted">What the agents test: the builds, the web app and the design to compare with.</p>
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <BuildUpload moduleId={mod.id} platform="android" build={builds.android} />
          <BuildUpload moduleId={mod.id} platform="ios" build={builds.ios} />
          <fieldset className="grid gap-3 card p-4">
            <legend className="label px-1">Web app</legend>
            <label className="grid gap-1 text-sm">
              Start URL (staging or QA only)
              <input id="webUrl" name="webUrl" defaultValue={mod.webUrl} className="field" placeholder="https://qa.example.com/login" />
            </label>
            <p className="text-xs text-muted">
              The web agent opens this page in Chromium, follows links on the same site and tests the forms it finds. It never
              presses log out, delete, pay, register or sign up.
            </p>
          </fieldset>
          <fieldset className="grid gap-3 card p-4">
            <legend className="label px-1">Figma design</legend>
            <label className="grid gap-1 text-sm">
              Figma file or frame link
              <input
                id="figmaUrl"
                name="figmaUrl"
                defaultValue={mod.figmaUrl}
                className="field"
                placeholder="https://www.figma.com/design/…?node-id=…"
              />
            </label>
            <p className="text-xs text-muted">
              A link with <code>node-id</code> points at one frame or page. Fetching designs needs <code>FIGMA_TOKEN</code> in
              .env (read-only file content scope).
            </p>
          </fieldset>
        </div>
      </div>

      <div {...panel("story")}>
        <fieldset className="grid gap-3 card p-4">
          <legend className="label px-1">User story</legend>
          <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)]">
            <label className="grid gap-1 text-sm">
              Story key
              <input id="storyKey" name="storyKey" defaultValue={mod.storyKey ?? ""} className="field" placeholder="FG-231" />
            </label>
            <label className="grid gap-1 text-sm">
              Story
              <input
                id="story"
                name="story"
                defaultValue={mod.story}
                className="field"
                placeholder="As a customer, I want to … so that …"
              />
            </label>
          </div>
          <label className="grid gap-1 text-sm">
            Acceptance criteria (one per line)
            <textarea
              id="acceptanceCriteria"
              name="acceptanceCriteria"
              defaultValue={mod.acceptanceCriteria}
              rows={5}
              className="field"
              placeholder={"AC1: …\nAC2: …"}
            />
          </label>
          <label className="grid gap-1 text-sm">
            <span>
              Test data: login, OTP, coupons… <span className="text-muted">(the agents read <code>email:</code>, <code>password:</code> and <code>otp:</code> lines)</span>
            </span>
            <textarea id="testData" name="testData" defaultValue={mod.testData} rows={4} className="field" />
          </label>
        </fieldset>
      </div>

      <div {...panel("api")}>
        <fieldset className="grid gap-3 card p-4">
          <legend className="label px-1">API</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm">
              Base URL (staging only)
              <input
                id="apiBaseUrl"
                name="apiBaseUrl"
                defaultValue={mod.apiBaseUrl}
                className="field"
                placeholder="https://staging.example.com/api"
              />
            </label>
            <label className="grid gap-1 text-sm">
              Auth header (optional)
              <input
                id="apiAuthHeader"
                name="apiAuthHeader"
                defaultValue={mod.apiAuthHeader}
                className="field"
                placeholder="Authorization: Bearer <test token>"
                autoComplete="off"
              />
            </label>
          </div>
          <label className="grid gap-1 text-sm">
            OpenAPI / Swagger spec (JSON or YAML)
            <textarea id="apiSpec" name="apiSpec" defaultValue={mod.apiSpec} rows={12} className="field" spellCheck={false} />
          </label>
          <p className="text-xs text-muted">
            Use a staging environment and test credentials only. The API agent sends real requests to this URL.
          </p>
        </fieldset>
      </div>

      <div {...panel("path")}>
        <fieldset className="grid gap-3 card p-4">
          <legend className="label px-1">Path to this module&apos;s screen (optional)</legend>
              <p className="text-xs text-muted">
                Usually not needed: the agents find the screen from the words in the story. Add steps only for a screen they
                cannot reach on their own. One step per line, same for web and mobile.
              </p>
              <textarea
                id="targetPath"
                name="targetPath"
                defaultValue={mod.targetPath}
                rows={4}
                className="field font-mono text-xs"
                spellCheck={false}
                placeholder={'login\ntap "Shop"\ntap "Running shoes"\ntap "Add to cart"'}
              />
              <p className="text-xs text-muted">
                <code>login</code> · <code>open /cart</code> (web URL or app deep link) · <code>tap &quot;…&quot;</code> · <code>tap? &quot;…&quot;</code> (only if shown) ·{" "}
                <code>type &quot;…&quot; into &quot;…&quot;</code> · <code>back</code> · <code>wait 2</code>
              </p>
        </fieldset>
      </div>

      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-3 border-t border-line bg-bg/85 px-1 py-3 backdrop-blur">
        <button className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Save inputs"}
        </button>
        <span className="text-xs text-muted">Saves every tab. Builds save as soon as they upload.</span>
        {state && (
          <span role="status" className={`text-sm font-medium ${state.ok ? "text-ok" : "text-blocker"}`}>
            {state.message}
          </span>
        )}
      </div>
    </form>
  );
}

type Build = { name: string; id: string; version: string; uploadedAt: Date | null };

const PLATFORM = {
  android: {
    legend: "Android build",
    route: "apk",
    ext: [".apk"],
    accept: ".apk,application/vnd.android.package-archive",
    noun: "APK",
    hint: "No build uploaded yet. Upload a debug or staging APK.",
    wrong: "Choose an .apk file.",
  },
  ios: {
    legend: "iOS build",
    route: "ios",
    ext: [".ipa", ".zip"],
    accept: ".ipa,.zip,application/zip",
    noun: "iOS build",
    hint: "No build yet. Upload the .ipa (TestFlight, ad-hoc or development); it is converted to run on the iOS Simulator. A zipped simulator .app also works.",
    wrong: "Choose an .ipa, or a .zip of the simulator .app.",
  },
} as const;

/** Uploads a build as a raw body (streamed, so 100+ MB builds work). */
export function BuildUpload({ moduleId, platform, build }: { moduleId: string; platform: "android" | "ios"; build: Build }) {
  const p = PLATFORM[platform];
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<{ busy: boolean; msg?: string; ok?: boolean }>({ busy: false });

  async function upload(file: File) {
    if (!p.ext.some((e) => file.name.toLowerCase().endsWith(e))) {
      setState({ busy: false, ok: false, msg: p.wrong });
      return;
    }
    setState({ busy: true, msg: `Uploading ${file.name} (${(file.size / 1048576).toFixed(1)} MB)…` });
    try {
      const res = await fetch(`/api/modules/${moduleId}/${p.route}`, {
        method: "PUT",
        body: file,
        headers: { "x-file-name": encodeURIComponent(file.name), "content-type": "application/octet-stream" },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      setState({
        busy: false,
        ok: true,
        msg: `Uploaded: ${data.label || data.package} ${data.version}${data.converted ? " · converted from an iPhone build to run on the simulator" : ""}`,
      });
      router.refresh();
    } catch (err) {
      setState({ busy: false, ok: false, msg: (err as Error).message });
    } finally {
      if (input.current) input.current.value = "";
    }
  }

  return (
    <fieldset className="grid gap-3 card p-4">
      <legend className="label px-1">{p.legend}</legend>
      {build.id ? (
        <p className="text-sm">
          <b>{build.name}</b>
          <span className="ml-2 font-mono text-xs text-muted">
            {build.id} · v{build.version || "?"}
            {build.uploadedAt ? ` · ${new Date(build.uploadedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}` : ""}
          </span>
        </p>
      ) : (
        <p className="text-sm text-muted">{p.hint}</p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <label className={`btn ${state.busy ? "pointer-events-none opacity-60" : "cursor-pointer"}`}>
          {state.busy ? "Uploading…" : build.id ? `Replace ${p.noun}` : `Upload ${p.noun}`}
          <input
            ref={input}
            type="file"
            accept={p.accept}
            className="sr-only"
            disabled={state.busy}
            onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])}
          />
        </label>
        {state.msg && (
          <span role="status" className={`text-sm ${state.ok === false ? "text-blocker" : state.ok ? "text-ok" : "text-muted"}`}>
            {state.msg}
          </span>
        )}
      </div>
    </fieldset>
  );
}

/** "Send to Jira" for one issue (issueId) or all confirmed issues of a module (moduleId). */
export function JiraButton({ issueId, moduleId, jiraKey, jiraUrl, label }: { issueId?: string; moduleId?: string; jiraKey?: string | null; jiraUrl?: string | null; label: string }) {
  const [state, action, pending] = useActionState<JiraState, FormData>(sendToJira, null);
  if (jiraKey && jiraUrl) {
    return (
      <a href={jiraUrl} target="_blank" rel="noreferrer" className="btn">
        Jira {jiraKey} ↗
      </a>
    );
  }
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      {issueId && <input type="hidden" name="issueId" value={issueId} />}
      {moduleId && <input type="hidden" name="moduleId" value={moduleId} />}
      <button className="btn" disabled={pending}>
        {pending ? "Sending…" : label}
      </button>
      {state && (
        <span role="status" className={`text-xs ${state.ok ? "text-ok" : "text-blocker"}`}>
          {state.message}
        </span>
      )}
    </form>
  );
}
