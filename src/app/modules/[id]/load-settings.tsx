"use client";

import { useMemo, useState } from "react";
import { DEFAULT_LOAD, isTestHost, LOAD_PRESETS, parseLoadSettings, parseWindow, PRESET_INFO, stagesFor, stepKey, totalSeconds, fmtMinutes, type LoadSettings } from "@/lib/load";
import { parseSpec } from "@/lib/openapi";

/**
 * Load test settings on Setup › API. Plain form fields: the Setup form's Save sends them with
 * everything else (saveInputs reads the load* names).
 */
export function LoadSettingsFields({ saved, baseUrl, spec }: { saved?: string | null; baseUrl: string; spec: string }) {
  const initial = saved?.trim() ? parseLoadSettings(saved) : DEFAULT_LOAD;
  // The module's picked write endpoints, so each can be let into a load run on its own.
  const writes = useMemo(() => {
    try {
      return parseSpec(spec)
        .filter((e) => !["GET", "HEAD"].includes(e.method))
        .map((e) => ({ key: stepKey(e.method, e.path), summary: e.summary }));
    } catch {
      return [];
    }
  }, [spec]);
  // Settings saved before the per-endpoint pick meant "all write endpoints".
  const [s, setS] = useState<LoadSettings>(() =>
    initial.writeEndpoints === null ? { ...initial, writeEndpoints: initial.includeWrites ? writes.map((w) => w.key) : [] } : initial,
  );
  const set = <K extends keyof LoadSettings>(key: K, value: LoadSettings[K]) => setS((prev) => ({ ...prev, [key]: value }));
  const stages = stagesFor(s);
  const testHost = !baseUrl.trim() || isTestHost(baseUrl);
  const label = "grid gap-1 text-sm";

  return (
    <fieldset className="card grid gap-4 p-4">
      <legend className="label px-1">Load test</legend>
      <p className="text-xs text-muted">
        Sends many requests at once to the APIs picked above, at the base URL above, with the same auth and params. The Run tab
        starts it; these are the defaults it uses.
      </p>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className={label}>
          Test type
          <select name="loadPreset" className="field" value={s.preset} onChange={(e) => set("preset", e.target.value as LoadSettings["preset"])}>
            {LOAD_PRESETS.map((p) => (
              <option key={p} value={p}>
                {PRESET_INFO[p].label}: {PRESET_INFO[p].question}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Expected peak users
          <input name="loadUsers" type="number" min={1} className="field" value={s.users} onChange={(e) => set("users", Number(e.target.value))} />
        </label>
        <label className={label}>
          Minutes at peak
          <input name="loadMinutes" type="number" min={0.25} step={0.25} className="field" value={s.minutes} onChange={(e) => set("minutes", Number(e.target.value))} />
        </label>
        <label className={label}>
          Pass limit: p95 (ms)
          <input name="loadP95Ms" type="number" min={1} className="field" value={s.p95Ms} onChange={(e) => set("p95Ms", Number(e.target.value))} />
        </label>
        <label className={label}>
          Pass limit: errors (%)
          <input name="loadErrorPct" type="number" min={0} max={100} step={0.1} className="field" value={s.errorPct} onChange={(e) => set("errorPct", Number(e.target.value))} />
        </label>
        <label className={label}>
          Pause between requests (ms)
          <input name="loadThinkMs" type="number" min={0} className="field" value={s.thinkMs} onChange={(e) => set("thinkMs", Number(e.target.value))} />
        </label>
      </div>

      <p className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-xs text-muted">
        <b className="font-medium text-ink">{PRESET_INFO[s.preset].label}</b>, about {fmtMinutes(totalSeconds(stages))}:{" "}
        {stages.map((st) => `${st.label} (${fmtMinutes(st.seconds)})`).join(" → ")}
      </p>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid content-start gap-2">
          <label className="flex items-start gap-2 text-sm">
            <input name="loadIncludeWrites" type="checkbox" className="mt-0.5" checked={s.includeWrites} onChange={(e) => set("includeWrites", e.target.checked)} />
            <span>
              Include write endpoints (POST, PUT, PATCH, DELETE)
              <span className="block text-xs text-muted">Off by default: under load they create or change many records. Pick each one that may run.</span>
            </span>
          </label>
          {s.includeWrites && (
            <div className="ml-6 grid gap-1.5 rounded-lg border border-line p-2.5 text-[13px]">
              {writes.length === 0 && <span className="text-xs text-muted">No write endpoints are picked above.</span>}
              {writes.map((w) => (
                <label key={w.key} className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    name="loadWriteEndpoints"
                    value={w.key}
                    className="mt-0.5"
                    checked={(s.writeEndpoints ?? []).includes(w.key)}
                    onChange={(e) => set("writeEndpoints", e.target.checked ? [...(s.writeEndpoints ?? []), w.key] : (s.writeEndpoints ?? []).filter((k) => k !== w.key))}
                  />
                  <span className="min-w-0">
                    <span className="font-mono text-xs">{w.key}</span>
                    {w.summary && <span className="ml-1.5 text-xs text-muted">{w.summary}</span>}
                  </span>
                </label>
              ))}
              {writes.length > 0 && (
                <label className="mt-1 flex items-start gap-2 border-t border-line pt-2">
                  <input name="loadCleanup" type="checkbox" className="mt-0.5" checked={s.cleanup} onChange={(e) => set("cleanup", e.target.checked)} />
                  <span>
                    Delete what the run created
                    <span className="block text-xs text-muted">
                      After the run, records a POST made are deleted through the module&apos;s matching DELETE endpoint (POST /orders → DELETE /orders/{"{id}"}).
                      Every request also carries an X-QA-Lens-Run header, so the backend can find the rest.
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}
          {!(s.includeWrites && writes.length > 0) && <input type="hidden" name="loadCleanup" value={s.cleanup ? "on" : ""} />}
        </div>
        <label className={`${label} content-start`}>
          Engine
          <select name="loadEngine" className="field" value={s.engine} onChange={(e) => set("engine", e.target.value as LoadSettings["engine"])}>
            <option value="auto">Auto: k6 when installed, else built-in</option>
            <option value="k6">k6 only</option>
            <option value="builtin">Built-in (Node, small loads)</option>
          </select>
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          Test users (optional)
          <textarea
            name="loadTestUsers"
            rows={5}
            className="field font-mono text-xs"
            value={s.testUsers}
            onChange={(e) => set("testUsers", e.target.value)}
            placeholder={"email,password\nqa1@example.com,Test@123\nqa2@example.com,Test@123"}
            autoComplete="off"
            spellCheck={false}
          />
          <span className="text-xs text-muted">
            First row names the columns. Each user gets one row; use them as <code>{"{{email}}"}</code>. A column named like an auth header
            (for example <code>Authorization</code>) replaces it per user. Two or more rows also turn on the other-user check of the API agent.
          </span>
        </label>
        <label className={label}>
          Flow (optional)
          <textarea
            name="loadFlow"
            rows={5}
            className="field font-mono text-xs"
            value={s.flow}
            onChange={(e) => set("flow", e.target.value)}
            placeholder={'POST /auth/login {"email":"{{email}}","password":"{{password}}"} -> token = data.token\nGET /users/me\nGET /orders?page=1 -> orderId = data[0].id\nGET /orders/{orderId}'}
            autoComplete="off"
            spellCheck={false}
          />
          <span className="text-xs text-muted">
            One request per line. <code>-&gt; name = json.path</code> saves a value for later lines and headers (for example{" "}
            <code>Authorization: Bearer {"{{token}}"}</code>). Empty: each user calls the picked APIs in turn.
          </span>
        </label>
      </div>

      {!testHost && (
        <div className="grid gap-3 rounded-lg border border-blocker/40 p-3 sm:grid-cols-2">
          <p className="text-xs text-blocker sm:col-span-2">
            {safeHost(baseUrl)} does not look like a test environment. A load test runs there only with a named approval and inside an agreed time window.
          </p>
          <label className={label}>
            Approved by
            <input name="loadApprovedBy" className="field" value={s.approvedBy} onChange={(e) => set("approvedBy", e.target.value)} placeholder="Name and date of the written approval" />
          </label>
          <label className={label}>
            Allowed time window
            <input name="loadWindow" className="field font-mono" value={s.window} onChange={(e) => set("window", e.target.value)} placeholder="22:00-06:00" />
            <span className={`text-xs ${s.window && !parseWindow(s.window) ? "text-blocker" : "text-muted"}`}>
              {s.window && !parseWindow(s.window)
                ? "Write it as HH:MM-HH:MM."
                : "In the worker machine's time. A run cannot start outside it and stops itself when it ends."}
            </span>
          </label>
        </div>
      )}
      {testHost && (
        <>
          <input type="hidden" name="loadApprovedBy" value={s.approvedBy} />
          <input type="hidden" name="loadWindow" value={s.window} />
        </>
      )}
      <p className="text-xs text-muted">
        Load tests run only on staging, dev, QA or local hosts unless an approval and a time window are named. Tell the backend and DevOps teams before a big run; a
        firewall may block this machine.
      </p>
    </fieldset>
  );
}

function safeHost(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return "this host";
  }
}
