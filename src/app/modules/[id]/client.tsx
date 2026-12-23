"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { applyApiSelection, importApiCollection, importStoryFiles, keepModuleStories, readJiraStory, saveInputs, sendToJira, type CatalogRequest, type JiraState, type SaveState, type UploadedStory } from "@/app/actions";
import { presentStory } from "@/lib/story-text";
import { figmaStubBasePath, isFigmaStubUrl } from "@/lib/figma-stub";
import { rememberedFileNames, rememberedStories, rememberFileNames, rememberStories } from "@/app/story-memory";
import { rememberedRunOpt, rememberRunOpt } from "@/app/run-opt-memory";
import { ScreenPathField } from "./screen-path";
import { LoadSettingsFields } from "./load-settings";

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

/** Run options that stay put across module tabs until a hard reload. */
export function RunCheck({
  moduleId,
  agent,
  name,
  label,
  defaultOn,
  disabled = false,
  title = "",
}: {
  moduleId: string;
  agent: "web" | "mobile" | "ios";
  name: string;
  label: string;
  defaultOn: boolean;
  disabled?: boolean;
  title?: string;
}) {
  const [on, setOn] = useState(() => rememberedRunOpt(moduleId, agent, name) ?? defaultOn);

  return (
    <label className="flex items-center gap-2 text-[12.5px] text-ink-2" title={title}>
      <input
        type="checkbox"
        name={name}
        checked={disabled ? defaultOn : on}
        disabled={disabled}
        className="size-3.5 accent-[var(--accent)]"
        onChange={(e) => {
          const v = e.target.checked;
          rememberRunOpt(moduleId, agent, name, v);
          setOn(v);
        }}
      />
      {label}
    </label>
  );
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
  apiParams: string;
  apiLoad: string;
  figmaUrl: string;
  webUrl: string;
  targetPath: string;
};

const SUBTABS = [
  { key: "app", label: "App & design" },
  { key: "story", label: "Story" },
  { key: "api", label: "API" },
  { key: "path", label: "Screen path" },
] as const;
type SubTab = (typeof SUBTABS)[number]["key"];

function startTab(initial?: string): SubTab {
  if (initial === "upload" || initial === "type" || initial === "story") return "story";
  return SUBTABS.some((tab) => tab.key === initial) ? (initial as SubTab) : "app";
}

/** True when this uploaded story came from the named file (or its key matches the file prefix for older uploads). */
function storyFromFile(story: UploadedStory, fileName: string) {
  if (story.sourceFile) return story.sourceFile === fileName;
  const key = story.storyKey.trim();
  if (!key) return false;
  const base = fileName.replace(/\.[^.]+$/, "");
  return base.toLowerCase().startsWith(key.toLowerCase());
}

/** One card per module, and one card per story key. The module open on this page wins when a key is repeated. */
function visibleStories(
  list: UploadedStory[],
  currentId: string,
  saved: { storyKey: string; story: string; criteria: string; testData: string },
): UploadedStory[] {
  const merged = list.map((item) =>
    item.id === currentId
      ? { ...item, storyKey: saved.storyKey, story: saved.story, acceptanceCriteria: saved.criteria, testData: saved.testData }
      : item,
  );
  const ordered = [...merged.filter((item) => item.id === currentId), ...merged.filter((item) => item.id !== currentId)];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const out: UploadedStory[] = [];
  for (const item of ordered) {
    if (item.id && seenIds.has(item.id)) continue;
    const key = item.storyKey.trim().toLowerCase();
    if (key && seenKeys.has(key)) continue;
    if (item.id) seenIds.add(item.id);
    if (key) seenKeys.add(key);
    out.push(item);
  }
  return out;
}

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]+-\d+$/;

type StoryDraft = { storyKey: string; story: string; criteria: string; testData: string };

/** The visible Story boxes start empty. Save must still send whatever is typed in them. */
function syncVisibleStoryFields(form: HTMLFormElement, fallback: StoryDraft): StoryDraft {
  const readVisible = (id: string) => {
    const visible = document.getElementById(id);
    return visible instanceof HTMLInputElement || visible instanceof HTMLTextAreaElement ? visible.value : "";
  };
  const writeNamed = (name: string, value: string) => {
    const field = form.querySelector(`[name="${name}"]`);
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = value;
  };
  const next = {
    storyKey: readVisible("storyKeyDraft") || fallback.storyKey,
    story: readVisible("storyDraft") || fallback.story,
    criteria: readVisible("acceptanceCriteriaDraft") || fallback.criteria,
    testData: readVisible("testDataDraft") || fallback.testData,
  };
  writeNamed("storyKey", next.storyKey);
  writeNamed("story", next.story);
  writeNamed("acceptanceCriteria", next.criteria);
  writeNamed("testData", next.testData);
  return next;
}

/** True once the text is a Jira key or a link that contains one, so partial typing does not call Jira. */
function looksLikeJira(input: string) {
  const trimmed = input.trim();
  if (ISSUE_KEY.test(trimmed)) return true;
  try {
    const url = new URL(trimmed);
    const selected = url.searchParams.get("selectedIssue") ?? url.searchParams.get("issueKey") ?? "";
    if (ISSUE_KEY.test(selected)) return true;
    return url.pathname.split("/").some((part) => ISSUE_KEY.test(decodeURIComponent(part)));
  } catch {
    return false;
  }
}

function groupCatalog(items: CatalogRequest[]) {
  const order: string[] = [];
  const map = new Map<string, CatalogRequest[]>();
  for (const item of items) {
    const list = map.get(item.section);
    if (list) list.push(item);
    else {
      map.set(item.section, [item]);
      order.push(item.section);
    }
  }
  return order.map((name) => ({ name, items: map.get(name) ?? [] }));
}

/** Sections that already have APIs saved on this module, so a return visit shows them instead of a blank list. */
function savedSections(items: CatalogRequest[], picked: string[]) {
  const wanted = new Set(picked);
  const names: string[] = [];
  for (const item of items) {
    if (!wanted.has(item.key) || names.includes(item.section)) continue;
    names.push(item.section);
  }
  return names;
}

function SectionCheck({ checked, indeterminate, disabled, onChange }: { checked: boolean; indeterminate: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return <input ref={ref} type="checkbox" className="mt-0.5" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />;
}

/**
 * All module inputs in one form, split into sub-tabs. Every panel stays mounted (only hidden), so one
 * Save keeps what was typed on the other tabs. The open tab is kept in ?in= so a link or reload returns to it.
 */
export function InputsForm({
  mod,
  catalog: initialCatalog,
  picked: initialPicked,
  builds,
  initial,
}: {
  mod: Inputs;
  catalog: CatalogRequest[];
  picked: string[];
  builds: { android: Build; ios: Build };
  initial?: string;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState<SaveState, FormData>(saveInputs, null);
  const [tab, setTab] = useState<SubTab>(startTab(initial));
  const [specText, setSpecText] = useState(mod.apiSpec);
  const [catalog, setCatalog] = useState(initialCatalog);
  const [picked, setPicked] = useState(initialPicked);
  const [apiBaseUrl, setApiBaseUrl] = useState(mod.apiBaseUrl);
  const [webUrl, setWebUrl] = useState(mod.webUrl);
  const [swaggerUrl, setSwaggerUrl] = useState("");
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<string[]>(() => savedSections(initialCatalog, initialPicked));
  const [modulesOpen, setModulesOpen] = useState(false);
  const [collection, setCollection] = useState<{ busy: boolean; msg?: string; ok?: boolean }>({ busy: false });
  const pickGen = useRef(0);
  const pickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (initial !== "story") return;
    const url = new URL(window.location.href);
    url.searchParams.set("in", "story");
    window.history.replaceState(null, "", url);
  }, [initial]);
  const pick = (t: SubTab) => {
    setTab(t);
    const url = new URL(window.location.href);
    url.searchParams.set("in", t);
    window.history.replaceState(null, "", url);
  };
  const [saved, setSaved] = useState({
    storyKey: mod.storyKey ?? "",
    story: mod.story,
    criteria: mod.acceptanceCriteria,
    testData: mod.testData,
  });
  const pendingSave = useRef<{ storyKey: string; story: string; criteria: string; testData: string } | null>(null);
  const [manual, setManual] = useState({ storyKey: "", story: "", criteria: "", testData: "" });
  const [touched, setTouched] = useState({ storyKey: false, story: false, criteria: false, testData: false });
  const manualRef = useRef(manual);
  const touchedRef = useRef(touched);
  manualRef.current = manual;
  touchedRef.current = touched;
  const [jiraLink, setJiraLink] = useState("");
  const [jira, setJira] = useState<{ busy: boolean; msg?: string; ok?: boolean }>({ busy: false });
  const [sheet, setSheet] = useState<{ busy: boolean; msg?: string; ok?: boolean }>({ busy: false });
  const [imported, setImported] = useState<UploadedStory[] | null>(null);
  const [fileNames, setFileNames] = useState<string[]>([]);
  useEffect(() => {
    const stored = rememberedStories(mod.id);
    setImported(stored?.length ? stored : null);
    setFileNames(rememberedFileNames(mod.id));
  }, [mod.id]);
  const sheetInput = useRef<HTMLInputElement>(null);
  const readGen = useRef(0);
  const readTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function readLink(link: string) {
    const trimmed = link.trim();
    if (!trimmed) return;
    const gen = ++readGen.current;
    setJira({ busy: true, msg: "Reading the Jira story…" });
    startTransition(() => {
      void readJiraStory(mod.id, trimmed).then((result) => {
        if (gen !== readGen.current) return;
        if (!result.ok) {
          setJira({ busy: false, ok: false, msg: result.message });
          return;
        }
        setSaved({
          storyKey: result.storyKey,
          story: result.story,
          criteria: result.acceptanceCriteria,
          testData: result.testData,
        });
        const stories = [
          {
            id: mod.id,
            name: "",
            storyKey: result.storyKey,
            story: result.story,
            acceptanceCriteria: result.acceptanceCriteria,
            testData: result.testData,
          },
        ];
        setImported(stories);
        rememberStories(mod.id, stories);
        setJira({ busy: false, ok: true, msg: result.message });
        pick("story");
      });
    });
  }

  async function uploadSheets(list: FileList | null) {
    if (!list?.length) return;
    const names = [...list].map((file) => file.name);
    const body = new FormData();
    for (const file of list) body.append("files", file);
    const label = list.length === 1 ? list[0].name : `${list.length} files`;
    setSheet({ busy: true, msg: `Reading ${label}…` });
    const result = await importStoryFiles(mod.id, body);
    if (sheetInput.current) sheetInput.current.value = "";
    if (!result.ok) {
      setSheet({ busy: false, ok: false, msg: result.message });
      return;
    }
    const boundHere = !!result.stories?.some((story) => story.id === mod.id);
    if (boundHere) {
      setSaved({
        storyKey: result.storyKey,
        story: result.story,
        criteria: result.acceptanceCriteria,
        testData: result.testData,
      });
    }
    if (result.stories?.length) {
      const previous = imported ?? [];
      // Drop rows from files we just re-uploaded, then append the new ones (dedupe by story key).
      const kept = previous.filter((story) => !names.some((name) => storyFromFile(story, name)));
      const merged = [...kept];
      for (const story of result.stories) {
        const key = story.storyKey.trim().toLowerCase();
        const at = key ? merged.findIndex((item) => item.storyKey.trim().toLowerCase() === key) : -1;
        if (at >= 0) merged[at] = story;
        else merged.push(story);
      }
      setImported(merged);
      rememberStories(mod.id, merged);
    }
    const nextNames = [...fileNames];
    for (const name of names) {
      if (!nextNames.includes(name)) nextNames.push(name);
    }
    setFileNames(nextNames);
    rememberFileNames(mod.id, nextNames);
    setSheet({ busy: false, ok: true, msg: result.message });
    setTab("story");
    router.refresh();
  }

  function removeUploadedFile(fileName: string) {
    const nextNames = fileNames.filter((name) => name !== fileName);
    const current = imported ?? savedStory;
    const removed = current.filter((story) => storyFromFile(story, fileName));
    const kept = current.filter((story) => !storyFromFile(story, fileName));
    const clearedThisModule = removed.some((story) => story.id === mod.id);
    setFileNames(nextNames);
    rememberFileNames(mod.id, nextNames);
    if (kept.length) {
      setImported(kept);
      rememberStories(mod.id, kept);
    } else {
      setImported(null);
      rememberStories(mod.id, []);
    }
    if (clearedThisModule) {
      setSaved((prev) => ({ storyKey: "", story: "", criteria: "", testData: prev.testData }));
      setTouched({ storyKey: false, story: false, criteria: false, testData: false });
    }
    // The run reads exactly the stories still listed here, whichever module each one is saved on.
    const stillListed = kept.map((story) => ({ name: story.name, storyKey: story.storyKey, story: story.story, acceptanceCriteria: story.acceptanceCriteria }));
    void keepModuleStories(mod.id, stillListed, clearedThisModule).then(() => router.refresh());
    setSheet({ busy: false, ok: true, msg: nextNames.length ? `Removed ${fileName}.` : "Removed the uploaded story file." });
  }

  function scheduleRead(link: string) {
    if (readTimer.current) clearTimeout(readTimer.current);
    readTimer.current = setTimeout(() => readLink(link), 400);
  }

  useEffect(() => {
    if (!state?.ok) return;
    const submittedNow = pendingSave.current;
    const typed = touchedRef.current;
    const draft = manualRef.current;
    setSaved((current) =>
      submittedNow ?? {
        storyKey: typed.storyKey ? draft.storyKey : current.storyKey,
        story: typed.story ? draft.story : current.story,
        criteria: typed.criteria ? draft.criteria : current.criteria,
        testData: typed.testData ? draft.testData : current.testData,
      },
    );
    pendingSave.current = null;
    setManual({ storyKey: "", story: "", criteria: "", testData: "" });
    setTouched({ storyKey: false, story: false, criteria: false, testData: false });
  }, [state]);

  function editManual(field: keyof typeof manual, value: string) {
    setManual((current) => ({ ...current, [field]: value }));
    setTouched((current) => ({ ...current, [field]: true }));
  }

  const submitted = {
    storyKey: touched.storyKey ? manual.storyKey : saved.storyKey,
    story: touched.story ? manual.story : saved.story,
    criteria: touched.criteria ? manual.criteria : saved.criteria,
    testData: touched.testData ? manual.testData : saved.testData,
  };
  const appSet = [builds.android.id, builds.ios.id, mod.webUrl, mod.figmaUrl].filter(Boolean).length;
  const status: Record<SubTab, string> = {
    app: `${appSet}/4`,
    story: saved.story || saved.criteria || fileNames.length > 0 ? "✓" : "",
    api: specText.trim() ? "✓" : "",
    path: mod.targetPath ? "✓" : "",
  };
  const savedStory: UploadedStory[] =
    saved.story || saved.criteria || saved.testData || saved.storyKey
      ? [{ id: mod.id, name: "", storyKey: saved.storyKey, story: saved.story, acceptanceCriteria: saved.criteria, testData: saved.testData }]
      : [];
  // A file uploaded this visit lists every story in it. Otherwise the story already saved on this module stays visible while you are signed in.
  const shown = visibleStories(imported ?? savedStory, mod.id, saved)
    .map((item) => ({ item, presented: presentStory(item) }))
    .filter((entry) => entry.presented.cards.length > 0);
  const showSave = true;
  const panel = (t: SubTab) => ({ hidden: tab !== t, role: "tabpanel" as const, id: `inputs-${t}`, className: "grid gap-4" });
  const groups = groupCatalog(catalog);
  const pickedSet = new Set(picked);
  const previewSet = new Set(preview);
  const visibleGroups = groups.filter((group) => previewSet.has(group.name));
  const selectedModules = groups.filter((group) => group.items.some((item) => pickedSet.has(item.key))).map((group) => group.name);

  /** Checking a module saves every API in it. Unchecking removes them from the spec the API agent runs. */
  function toggleModule(name: string) {
    const inSection = catalog.filter((item) => item.section === name).map((item) => item.key);
    const any = inSection.some((key) => picked.includes(key));
    const next = new Set(picked);
    for (const key of inSection) {
      if (any) next.delete(key);
      else next.add(key);
    }
    const list = [...next];
    setPicked(list);
    setPreview((current) => (current.includes(name) ? current : [...current, name]));
    savePicked(list);
  }

  function showCollection(result: Awaited<ReturnType<typeof importApiCollection>>, refresh: boolean) {
    if (!result.ok) {
      setCollection({ busy: false, ok: false, msg: result.message });
      return;
    }
    setSpecText(result.spec);
    setCatalog(result.requests);
    setPicked(result.picked);
    if (refresh) setPreview(savedSections(result.requests, result.picked));
    if (result.baseUrl) setApiBaseUrl((current) => current || result.baseUrl);
    setCollection({ busy: false, ok: true, msg: result.message });
    if (refresh) router.refresh();
  }

  async function uploadCollection(file?: File) {
    const body = new FormData();
    if (file) {
      body.set("file", file);
      setFileName(file.name);
    } else if (swaggerUrl.trim()) body.set("url", swaggerUrl.trim());
    else {
      setCollection({ busy: false, ok: false, msg: "Choose a collection or paste a Swagger link." });
      return;
    }
    setCollection({ busy: true, msg: file ? `Reading ${file.name}…` : "Reading the Swagger link…" });
    showCollection(await importApiCollection(mod.id, body), true);
  }

  function savePicked(next: string[]) {
    const gen = ++pickGen.current;
    if (pickTimer.current) clearTimeout(pickTimer.current);
    pickTimer.current = setTimeout(() => {
      setCollection({ busy: true, msg: "Saving the selection…" });
      void applyApiSelection(mod.id, next).then((result) => {
        if (gen !== pickGen.current) return;
        showCollection(result, false);
      });
    }, 250);
  }

  function toggleSection(name: string, on: boolean) {
    const inSection = catalog.filter((item) => item.section === name).map((item) => item.key);
    const next = new Set(picked);
    for (const key of inSection) {
      if (on) next.add(key);
      else next.delete(key);
    }
    const list = [...next];
    setPicked(list);
    savePicked(list);
  }

  function toggleApi(key: string, on: boolean) {
    const next = new Set(picked);
    if (on) next.add(key);
    else next.delete(key);
    const list = [...next];
    setPicked(list);
    savePicked(list);
  }

  return (
    <form
      action={action}
      className="grid gap-4"
      onSubmit={(event) => {
        if (pickTimer.current) clearTimeout(pickTimer.current);
        pickGen.current += 1;
        pendingSave.current = syncVisibleStoryFields(event.currentTarget, submitted);
      }}
    >
      <input type="hidden" name="moduleId" value={mod.id} />
      {catalog.length > 0 && (
        <>
          <input type="hidden" name="apiSelection" value="1" />
          {picked.map((key) => (
            <input key={key} type="hidden" name="apiPicked" value={key} />
          ))}
        </>
      )}
      <input type="hidden" name="storyKey" value={submitted.storyKey} />
      <textarea name="story" value={submitted.story} readOnly hidden />
      <textarea name="acceptanceCriteria" value={submitted.criteria} readOnly hidden />
      <textarea name="testData" value={submitted.testData} readOnly hidden />
      <div role="tablist" aria-label="Setup" className="flex w-fit flex-wrap gap-1 rounded-lg border border-line bg-surface-2 p-1">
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
              <input
                id="webUrl"
                name="webUrl"
                value={webUrl}
                onChange={(e) => setWebUrl(e.target.value)}
                className="field"
                placeholder="https://qa.example.com/login"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn h-8 px-2.5 text-[12.5px]"
                onClick={() => {
                  const typed = (document.getElementById("figmaUrl") as HTMLInputElement | null)?.value?.trim();
                  if (!(typed || mod.figmaUrl.trim())) {
                    window.alert("Add a Figma link in App & design first.");
                    return;
                  }
                  setWebUrl(`${window.location.origin}${figmaStubBasePath(mod.id)}`);
                }}
              >
                Use Figma stub
              </button>
              {isFigmaStubUrl(webUrl) && (
                <span className="text-xs text-ok">Stub on — web design builds pages from Figma text</span>
              )}
            </div>
            <p className="text-xs text-muted">
              Use a real staging URL when you have one. <b>Use Figma stub</b> serves throwaway pages from this module&apos;s
              Figma desktop frames (any project — no checked-in copy file). Leave the URL empty and keep a Figma link to
              use the stub automatically on web design compare.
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
        <section className="card grid gap-3 p-5">
          <div>
            <h2 className="text-[15px] font-semibold">Upload a story</h2>
            <p className="mt-1 max-w-xl text-sm leading-relaxed text-muted">
              Optional. Choose a Word, CSV, Excel, or XML file. Each story in the file shows up with its story, preconditions, and acceptance criteria in their own sections.
            </p>
          </div>
          <label className={`btn btn-primary w-fit ${sheet.busy ? "pointer-events-none opacity-60" : "cursor-pointer"}`}>
            {sheet.busy ? "Reading the file…" : "Choose files"}
            <input
              ref={sheetInput}
              type="file"
              accept=".doc,.docx,.csv,.xls,.xlsx,.xml,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/xml,application/xml"
              multiple
              className="sr-only"
              disabled={sheet.busy}
              onChange={(e) => void uploadSheets(e.target.files)}
            />
          </label>
          {fileNames.length > 0 && (
            <ul className="grid gap-1">
              {fileNames.map((name, index) => (
                <li key={`${index}:${name}`} className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <button
                    type="button"
                    className="btn btn-ghost grid size-7 shrink-0 place-items-center px-0 text-[13px] text-muted hover:text-blocker"
                    aria-label={`Remove ${name}`}
                    title="Remove this story file"
                    onClick={() => removeUploadedFile(name)}
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          )}
          {sheet.msg && (
            <p role="status" className={`text-sm font-medium ${sheet.ok === false ? "text-blocker" : sheet.ok ? "text-ok" : "text-muted"}`}>
              {sheet.msg}
            </p>
          )}
        </section>
        {shown.length > 0 && (
          <div className="grid gap-8">
            {shown.map(({ item, presented }) => (
              <section key={`${item.id}:${item.storyKey}`} className="grid gap-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
                  <h2 className="text-[15px] font-semibold">{presented.title || item.name}</h2>
                  {presented.storyKey && <span className="font-mono text-xs text-muted">{presented.storyKey}</span>}
                </div>
                {presented.cards.map((card) => (
                  <StoryBlock key={card.label} label={card.label} text={card.text} />
                ))}
              </section>
            ))}
            <p className="-mt-4 px-1 text-xs text-muted">The boxes below stay empty until you type in them.</p>
          </div>
        )}

        <p className="select-none py-1 text-center font-mono text-[13px] tracking-wide text-muted" aria-hidden="true">
          ------or-----
        </p>

        <fieldset className="grid gap-4 card p-5">
          <div>
            <h2 className="text-[15px] font-semibold">Type the story</h2>
            <p className="mt-1 max-w-xl text-sm leading-relaxed text-muted">
              Optional. These boxes start empty. Type here only if you want to enter the story yourself. Saving replaces the part you typed.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)]">
            <label className="grid gap-1 text-sm">
              Story key
              <input id="storyKeyDraft" value={manual.storyKey} onChange={(e) => editManual("storyKey", e.target.value)} className="field" placeholder="CWC-12" />
            </label>
            <label className="grid gap-1 text-sm">
              Story
              <textarea
                id="storyDraft"
                value={manual.story}
                onChange={(e) => editManual("story", e.target.value)}
                rows={6}
                className="field"
                placeholder="As a customer, I want to … so that …"
              />
            </label>
          </div>
          <label className="grid gap-1 text-sm">
            Acceptance criteria
            <textarea
              id="acceptanceCriteriaDraft"
              value={manual.criteria}
              onChange={(e) => editManual("criteria", e.target.value)}
              rows={8}
              className="field"
              placeholder={"AC1: …\nAC2: …"}
            />
          </label>
          <label className="grid gap-1 text-sm">
            <span>
              Test data <span className="text-muted">(login, OTP, coupons — the agents read <code>email:</code>, <code>password:</code> and <code>otp:</code> lines)</span>
            </span>
            <textarea id="testDataDraft" value={manual.testData} onChange={(e) => editManual("testData", e.target.value)} rows={4} className="field" placeholder={"email: qa@example.com\npassword: …"} />
          </label>
          <div className="grid gap-2 border-t border-line pt-4">
            <label className="grid gap-1 text-sm">
              Jira link
              <input
                id="jiraLink"
                value={jiraLink}
                onChange={(e) => {
                  const value = e.target.value;
                  setJiraLink(value);
                  if (looksLikeJira(value)) scheduleRead(value);
                  else if (readTimer.current) clearTimeout(readTimer.current);
                }}
                onPaste={(e) => {
                  const value = e.clipboardData.getData("text").trim();
                  if (!value) return;
                  e.preventDefault();
                  setJiraLink(value);
                  if (readTimer.current) clearTimeout(readTimer.current);
                  if (looksLikeJira(value)) readLink(value);
                  else setJira({ busy: false, ok: false, msg: "Paste a Jira issue link, like https://your-team.atlassian.net/browse/CWC-12." });
                }}
                className="field"
                placeholder="https://your-team.atlassian.net/browse/CWC-12"
                autoComplete="off"
              />
            </label>
            <p className="text-xs text-muted">
              Optional. Paste a Jira story link. The story appears above. These boxes stay empty.
              {jira.msg && (
                <span role="status" className={`ml-2 font-medium ${jira.ok === false ? "text-blocker" : jira.ok ? "text-ok" : "text-muted"}`}>
                  {jira.msg}
                </span>
              )}
            </p>
          </div>
        </fieldset>
      </div>

      <div {...panel("api")}>
        <fieldset className="grid gap-3 card p-4">
          <legend className="label px-1">API</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid content-start gap-2 rounded-lg border border-line p-3">
              <p className="text-sm font-medium">Choose a collection</p>
              <p className="text-xs leading-relaxed text-muted">A Postman collection or an OpenAPI file for the whole app.</p>
              <label className={`btn btn-primary w-fit ${collection.busy ? "pointer-events-none opacity-60" : "cursor-pointer"}`}>
                {collection.msg?.startsWith("Reading ") && fileName ? "Reading…" : "Choose file"}
                <input
                  type="file"
                  accept=".json,.yaml,.yml,application/json,text/yaml,application/yaml"
                  className="sr-only"
                  disabled={collection.busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void uploadCollection(file);
                  }}
                />
              </label>
              {fileName && <p className="text-sm">{fileName}</p>}
            </div>
            <div className="grid content-start gap-2 rounded-lg border border-line p-3">
              <p className="text-sm font-medium">Paste a link</p>
              <p className="text-xs leading-relaxed text-muted">The link is for Swagger, because Swagger does not give you a collection.</p>
              <input
                value={swaggerUrl}
                onChange={(e) => setSwaggerUrl(e.target.value)}
                className="field"
                placeholder="https://cwc-api.appskeeper.in/swagger"
                autoComplete="off"
              />
              <button type="button" className="btn w-fit" disabled={collection.busy} onClick={() => void uploadCollection()}>
                {collection.msg === "Reading the Swagger link…" ? "Reading…" : "Read link"}
              </button>
            </div>
          </div>
          {collection.msg && (
            <p role="status" className={`text-sm font-medium ${collection.ok === false ? "text-blocker" : collection.ok ? "text-ok" : "text-muted"}`}>
              {collection.msg}
            </p>
          )}
          {groups.length > 0 && (
            <section className="grid gap-2">
              <div>
                <h3 className="text-sm font-medium">Choose modules</h3>
                <p className="text-xs leading-relaxed text-muted">Check a module to save its APIs for the API agent. Uncheck it to remove them.</p>
              </div>
              <div className="grid gap-1">
                <button type="button" className="field flex items-center justify-between text-left" onClick={() => setModulesOpen((open) => !open)}>
                  <span>{selectedModules.length ? selectedModules.join(", ") : "Choose modules"}</span>
                  <span className="text-muted">{modulesOpen ? "▴" : "▾"}</span>
                </button>
                {modulesOpen && (
                  <ul className="grid max-h-60 gap-1 overflow-y-auto rounded-lg border border-line p-2">
                    {groups.map((group) => {
                      const count = group.items.filter((item) => pickedSet.has(item.key)).length;
                      const all = count === group.items.length && count > 0;
                      return (
                        <li key={group.name}>
                          <label className="flex items-start gap-2 text-sm">
                            <SectionCheck
                              checked={all}
                              indeterminate={count > 0 && !all}
                              disabled={collection.busy}
                              onChange={() => toggleModule(group.name)}
                            />
                            <span>
                              {group.name} <span className="text-muted">({count}/{group.items.length})</span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>
          )}
          {visibleGroups.length > 0 && (
            <section className="grid gap-2">
              <div>
                <h3 className="text-sm font-medium">Choose APIs for this module</h3>
                <p className="text-xs leading-relaxed text-muted">Each tick is saved. The API agent tests only the APIs still ticked.</p>
              </div>
              <div className="grid max-h-[32rem] gap-4 overflow-y-auto rounded-lg border border-line p-3">
                {visibleGroups.map((group) => {
                  const count = group.items.filter((item) => pickedSet.has(item.key)).length;
                  const all = count === group.items.length;
                  return (
                    <div key={group.name} className="grid gap-1">
                      <label className="flex items-start gap-2 text-sm font-medium">
                        <SectionCheck checked={all && count > 0} indeterminate={count > 0 && !all} disabled={collection.busy} onChange={(on) => toggleSection(group.name, on)} />
                        <span>
                          {group.name} <span className="font-normal text-muted">({group.items.length})</span>
                        </span>
                      </label>
                      <ul className="grid gap-1 pl-6">
                        {group.items.map((api) => (
                          <li key={api.key}>
                            <label className="flex items-start gap-2 text-sm">
                              <input
                                type="checkbox"
                                className="mt-0.5"
                                checked={pickedSet.has(api.key)}
                                disabled={collection.busy}
                                onChange={(e) => toggleApi(api.key, e.target.checked)}
                              />
                              <span className="flex flex-wrap items-baseline gap-2">
                                <span className="font-mono text-xs text-muted">{api.method}</span>
                                <span className="font-mono text-xs">{api.path}</span>
                                {api.summary && <span className="text-muted">{api.summary}</span>}
                              </span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-sm sm:col-span-2">
              Base URL (staging only)
              <input
                id="apiBaseUrl"
                name="apiBaseUrl"
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
                className="field"
                placeholder="https://staging.example.com/api"
              />
            </label>
            <label className="grid gap-1 text-sm">
              Auth headers (optional, one per line)
              <textarea
                id="apiAuthHeader"
                name="apiAuthHeader"
                defaultValue={mod.apiAuthHeader}
                rows={6}
                className="field font-mono text-xs"
                placeholder={"Authorization: Bearer <test token>\ndevice_id: device-id\ndevice_type: 3"}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Extra params (optional, one per line)
              <textarea
                id="apiParams"
                name="apiParams"
                defaultValue={mod.apiParams}
                rows={6}
                className="field font-mono text-xs"
                placeholder={"logDate: 2026-12-15\nuserId: 6af29f1667d5a4f67fb377e3"}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </div>
          <p className="text-xs text-muted">
            Extra params fill body or query fields the spec leaves empty (for example <code>logDate</code>). Use{" "}
            <code>name: value</code> lines — not headers.
          </p>
          <textarea id="apiSpec" name="apiSpec" value={specText} readOnly className="sr-only" />
          <p className="text-xs text-muted">
            Use a staging environment and test credentials only. The API agent sends real requests to this URL.
          </p>
        </fieldset>
        <LoadSettingsFields saved={mod.apiLoad} baseUrl={apiBaseUrl} spec={specText} />
      </div>

      <div {...panel("path")}>
        <fieldset className="grid gap-3 card p-4">
          <legend className="label px-1">Path to this module&apos;s screen (optional)</legend>
          <p className="text-xs text-muted">
            Optional. Same for every project: leave empty to use the story, or list the exact steps to this screen.
            When a path is saved, agents follow only those steps and stay there.
          </p>
          <ScreenPathField
            defaultValue={mod.targetPath}
            webUrl={mod.webUrl}
            story={submitted.story}
            acceptanceCriteria={submitted.criteria}
            testData={submitted.testData}
            hasWeb={!!mod.webUrl}
            hasMobile={!!(builds.android.id || builds.ios.id)}
          />
        </fieldset>
      </div>

      {showSave && (
        <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-3 border-t border-line bg-bg/85 px-1 py-3 backdrop-blur">
          <button className="btn btn-primary" disabled={pending}>
            {pending ? "Saving…" : "Save setup"}
          </button>
          <span className="text-xs text-muted">Saves every tab. A story file is saved as soon as you choose it.</span>
          {state && (
            <span role="status" className={`text-sm font-medium ${state.ok ? "text-ok" : "text-blocker"}`}>
              {state.message}
            </span>
          )}
        </div>
      )}
    </form>
  );
}

function StoryBlock({ label, text }: { label: string; text: string }) {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const bullets = lines.length > 1 && lines.every((line) => line.startsWith("• "));
  return (
    <section className="card p-4">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted">{label}</h3>
      {bullets ? (
        <ul className="mt-2 grid list-disc gap-1.5 pl-4 text-sm leading-relaxed">
          {lines.map((line, index) => (
            <li key={`${index}:${line}`}>{line.replace(/^•\s*/, "")}</li>
          ))}
        </ul>
      ) : (
        <div className="mt-2 grid gap-3 text-sm leading-relaxed">
          {text.split(/\n{2,}/).map((paragraph, index) => (
            <p key={index} className="whitespace-pre-wrap">
              {paragraph.trim()}
            </p>
          ))}
        </div>
      )}
    </section>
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
