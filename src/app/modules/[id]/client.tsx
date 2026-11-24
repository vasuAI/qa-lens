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

export function InputsForm({ mod }: { mod: Inputs }) {
  const [state, action, pending] = useActionState<SaveState, FormData>(saveInputs, null);
  return (
    <form action={action} className="grid gap-5">
      <input type="hidden" name="moduleId" value={mod.id} />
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

      <details className="rounded-lg border border-line bg-surface px-4 py-3 text-sm" open={!!mod.targetPath}>
        <summary className="cursor-pointer text-muted">Advanced (optional): path to this module&apos;s screen</summary>
        <div className="mt-3 grid gap-2">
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
            <code>login</code> · <code>open /cart</code> (web URL or app deep link) · <code>tap &quot;…&quot;</code> ·{" "}
            <code>type &quot;…&quot; into &quot;…&quot;</code> · <code>back</code> · <code>wait 2</code>
          </p>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <button className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Save inputs"}
        </button>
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
    legend: "Mobile build (Android)",
    route: "apk",
    ext: [".apk"],
    accept: ".apk,application/vnd.android.package-archive",
    noun: "APK",
    hint: "No build uploaded yet. Upload a debug or staging APK.",
    wrong: "Choose an .apk file.",
  },
  ios: {
    legend: "Mobile build (iOS simulator)",
    route: "ios",
    ext: [".zip"],
    accept: ".zip,application/zip",
    noun: "iOS build",
    hint: "No build yet. In Xcode, build for an iOS Simulator, then zip the .app from Products/Debug-iphonesimulator and upload the .zip. (.ipa files for real iPhones cannot run on the simulator.)",
    wrong: "Choose a .zip of the simulator .app.",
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
      setState({ busy: false, ok: true, msg: `Uploaded: ${data.label || data.package} ${data.version}` });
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
