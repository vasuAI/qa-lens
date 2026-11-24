/**
 * iOS Simulator driver: simctl for install/launch/reset, WebDriverAgent (XCUITest, from the
 * appium-webdriveragent package) for the UI tree, taps and typing. Needs Xcode on this Mac.
 *
 * Builds must be simulator builds: zip the .app from Products/Debug-iphonesimulator. An .ipa made for
 * real iPhones cannot run on the simulator.
 *
 * Coordinates: WDA works in points; nodes are returned in screenshot pixels (points × scale) so the
 * explorer, functional tests and Figma compare see the same numbers as on Android.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sleep, type MobileDevice, type UiNode } from "./android";
import { STORAGE_DIR } from "./storage";

const run = promisify(execFile);
const WDA_PORT = Number(process.env.WDA_PORT) || 8100;
const WDA = `http://127.0.0.1:${WDA_PORT}`;
const WDA_PROJECT = path.resolve("node_modules/appium-webdriveragent/WebDriverAgent.xcodeproj");
const WDA_BUILD = path.join(STORAGE_DIR, "wda");

export type IosAppInfo = { bundleId: string; version: string; label: string; executable: string; simulator: boolean };

/** Reads Info.plist of the .app inside an uploaded .zip/.ipa and unpacks it to `dest` (…/X.app). */
export async function unpackIosApp(archive: string, destDir: string): Promise<IosAppInfo & { appPath: string }> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "qa-lens-ios-"));
  try {
    await run("ditto", ["-x", "-k", archive, tmp], { timeout: 300_000 });
    const app = findApp(tmp);
    if (!app) throw new Error("No .app found in the zip. Zip the .app folder from Products/Debug-iphonesimulator.");
    const info = await plist(path.join(app, "Info.plist"));
    if (!info.simulator) {
      throw new Error(
        "This is a build for real iPhones (iPhoneOS), which cannot run on the simulator. Build for an iOS Simulator destination and zip the .app.",
      );
    }
    await rm(destDir, { recursive: true, force: true });
    await mkdir(destDir, { recursive: true });
    const appPath = path.join(destDir, path.basename(app));
    await run("ditto", [app, appPath]);
    return { ...info, appPath };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function findApp(dir: string, depth = 0): string | null {
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (e.endsWith(".app") && statSync(p).isDirectory()) return p;
    if (depth < 3 && statSync(p).isDirectory() && !e.startsWith("__MACOSX")) {
      const f = findApp(p, depth + 1);
      if (f) return f;
    }
  }
  return null;
}

async function plist(file: string): Promise<IosAppInfo> {
  const { stdout } = await run("plutil", ["-convert", "json", "-o", "-", file]);
  const p = JSON.parse(stdout) as Record<string, unknown>;
  const platforms = (p.CFBundleSupportedPlatforms as string[] | undefined) ?? [];
  return {
    bundleId: String(p.CFBundleIdentifier ?? ""),
    version: String(p.CFBundleShortVersionString ?? p.CFBundleVersion ?? ""),
    label: String(p.CFBundleDisplayName ?? p.CFBundleName ?? ""),
    executable: String(p.CFBundleExecutable ?? ""),
    simulator: platforms.some((x) => /simulator/i.test(x)),
  };
}

export const iosAppDir = (moduleId: string) => path.join(STORAGE_DIR, "ios", moduleId);
export function iosAppPath(moduleId: string) {
  const dir = iosAppDir(moduleId);
  if (!existsSync(dir)) return null;
  const app = readdirSync(dir).find((e) => e.endsWith(".app"));
  return app ? path.join(dir, app) : null;
}

// ---------- simulator ----------

type SimDevice = { udid: string; name: string; state: string; runtime: string };

async function simulators(): Promise<SimDevice[]> {
  const { stdout } = await run("xcrun", ["simctl", "list", "devices", "available", "-j"]);
  const data = JSON.parse(stdout) as { devices: Record<string, { udid: string; name: string; state: string }[]> };
  return Object.entries(data.devices).flatMap(([runtime, list]) => list.map((d) => ({ ...d, runtime })));
}

/** IOS_SIMULATOR (name or UDID) from .env, else the newest iPhone 17 / any iPhone. Boots it if needed. */
async function pickSimulator(onWait: (m: string) => Promise<void>): Promise<SimDevice> {
  const all = (await simulators()).filter((d) => /iPhone/.test(d.name));
  if (!all.length) throw new Error("No iPhone simulators found. Install an iOS runtime in Xcode > Settings > Components.");
  const want = process.env.IOS_SIMULATOR;
  const byRuntime = (a: SimDevice, b: SimDevice) => b.runtime.localeCompare(a.runtime, undefined, { numeric: true });
  const sim = want
    ? all.find((d) => d.udid === want || d.name === want)
    : [...all].sort(byRuntime).find((d) => d.name === "iPhone 17") ?? [...all].sort(byRuntime)[0];
  if (!sim) throw new Error(`Simulator "${want}" not found. Set IOS_SIMULATOR to a name or UDID from 'xcrun simctl list devices'.`);
  if (sim.state !== "Booted") {
    await onWait(`Booting ${sim.name}`);
    await run("xcrun", ["simctl", "boot", sim.udid]).catch(() => {});
  }
  await run("xcrun", ["simctl", "bootstatus", sim.udid, "-b"], { timeout: 300_000 });
  return sim;
}

// ---------- WebDriverAgent ----------

async function wda<T = unknown>(method: string, p: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
  const res = await fetch(`${WDA}${p}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as { value?: T & { error?: string; message?: string } };
  if (!res.ok) throw new Error(`WebDriverAgent ${method} ${p}: ${json.value?.message ?? res.status}`);
  return json.value as T;
}

const wdaUp = () => wda<{ ready?: boolean }>("GET", "/status", undefined, 3000).then(() => true, () => false);

/** Builds (first time only, a few minutes) and starts WebDriverAgent on the simulator. */
async function ensureWda(sim: SimDevice, onWait: (m: string) => Promise<void>) {
  if (await wdaUp()) return;
  if (!existsSync(WDA_PROJECT)) throw new Error("WebDriverAgent is missing. Run npm install.");
  const products = path.join(WDA_BUILD, "Build/Products");
  let xctestrun = existsSync(products) ? (await readdir(products)).find((f) => f.endsWith(".xctestrun")) : undefined;
  if (!xctestrun) {
    await onWait("Building WebDriverAgent for the simulator (first run only, takes a few minutes)");
    await run(
      "xcodebuild",
      ["build-for-testing", "-project", WDA_PROJECT, "-scheme", "WebDriverAgentRunner", "-destination", `platform=iOS Simulator,id=${sim.udid}`, "-derivedDataPath", WDA_BUILD, "CODE_SIGNING_ALLOWED=NO"],
      { timeout: 900_000, maxBuffer: 200 * 1024 * 1024 },
    );
    xctestrun = (await readdir(products)).find((f) => f.endsWith(".xctestrun"));
    if (!xctestrun) throw new Error("WebDriverAgent build finished but no .xctestrun was produced.");
  }
  await onWait("Starting WebDriverAgent");
  // A runner left from a crashed WebDriverAgent would hold the simulator; stop it first.
  await run("pkill", ["-f", `test-without-building.*${sim.udid}`]).catch(() => {});
  await sleep(1000);
  const child = spawn(
    "xcodebuild",
    ["test-without-building", "-xctestrun", path.join(products, xctestrun), "-destination", `platform=iOS Simulator,id=${sim.udid}`],
    { detached: true, stdio: "ignore", env: { ...process.env, TEST_RUNNER_USE_PORT: String(WDA_PORT) } },
  );
  child.unref();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await wdaUp()) return;
    await sleep(2000);
  }
  throw new Error("WebDriverAgent did not start within 3 minutes. Open Xcode once to accept its license, then retry.");
}

export async function ensureIosDevice(app: { bundleId: string; executable: string; appPath: string }, onWait: (m: string) => Promise<void>) {
  const sim = await pickSimulator(onWait);
  await ensureWda(sim, onWait);
  const scale = await wda<{ scale?: number }>("GET", "/wda/screen").then((v) => v.scale ?? 3, () => 3);
  return new IosDevice(sim, app, scale);
}

// ---------- device ----------

const EDIT = /^XCUIElementType(TextField|SecureTextField|TextView|SearchField)$/;
const CLICK = /^XCUIElementType(Button|Cell|Link|Switch|Tab|SegmentedControl|Image|Key|MenuItem|Slider|Stepper|Toggle)$/;

export class IosDevice implements MobileDevice {
  platform = "iOS" as const;
  private sid = "";
  private since = Date.now();
  constructor(
    private sim: SimDevice,
    private app: { bundleId: string; executable: string; appPath: string },
    private scale: number,
  ) {}

  async describe() {
    return `${this.sim.name} · ${this.sim.runtime.split(".").pop()?.replace(/-/g, " ").replace(/^iOS (\d+) (\d+)/, "iOS $1.$2")} (simulator ${this.sim.udid.slice(0, 8)})`;
  }
  async prepare() {}
  async install() {
    await run("xcrun", ["simctl", "install", this.sim.udid, this.app.appPath], { timeout: 300_000 });
  }
  /**
   * Fresh state without uninstalling (uninstalling while XCUITest tracks the app crashes WebDriverAgent):
   * stop the app, empty its data folder and the simulator keychain (this simulator is for testing only).
   */
  async resetApp() {
    if (this.sid) await this.call("POST", () => `/session/${this.sid}/wda/apps/terminate`, { bundleId: this.app.bundleId }).catch(() => {});
    await run("xcrun", ["simctl", "terminate", this.sim.udid, this.app.bundleId]).catch(() => {});
    const data = await run("xcrun", ["simctl", "get_app_container", this.sim.udid, this.app.bundleId, "data"]).then((r) => r.stdout.trim(), () => "");
    if (data) {
      for (const sub of ["Documents", "Library", "tmp", "SystemData"]) {
        const dir = path.join(data, sub);
        if (!existsSync(dir)) continue;
        for (const e of readdirSync(dir)) await rm(path.join(dir, e), { recursive: true, force: true }).catch(() => {});
      }
    } else {
      await this.install();
    }
    await run("xcrun", ["simctl", "keychain", this.sim.udid, "reset"]).catch(() => {});
    // grant common permissions up front, like adb install -g
    for (const service of ["photos", "camera", "microphone", "location", "contacts", "calendar"]) {
      await run("xcrun", ["simctl", "privacy", this.sim.udid, "grant", service, this.app.bundleId]).catch(() => {});
    }
  }
  async launch() {
    const t0 = Date.now();
    if (this.sid) await wda("DELETE", `/session/${this.sid}`).catch(() => {});
    await this.newSession();
    return Date.now() - t0;
  }

  private async newSession() {
    const s = await wda<{ sessionId: string }>("POST", "/session", {
      capabilities: { alwaysMatch: { bundleId: this.app.bundleId, shouldWaitForQuiescence: false, shouldUseTestManagerForVisibilityDetection: false } },
    });
    this.sid = (s as unknown as { sessionId?: string }).sessionId ?? "";
    if (!this.sid) {
      const st = await wda<{ sessionId: string }>("GET", "/status");
      this.sid = st.sessionId;
    }
  }

  /**
   * WebDriverAgent call with one recovery: if it stopped responding (it can crash inside XCUITest),
   * start it again, open a new session on the app and retry.
   */
  private async call<T>(method: string, p: () => string, body?: unknown): Promise<T> {
    try {
      return await wda<T>(method, p(), body);
    } catch (err) {
      if (await wdaUp()) throw err; // a real error answer, not a dead WebDriverAgent
      await ensureWda(this.sim, async () => {});
      await this.newSession();
      return wda<T>(method, p(), body);
    }
  }

  async screenshot(): Promise<Buffer> {
    const b64 = await this.call<string>("GET", () => "/screenshot");
    return Buffer.from(b64, "base64");
  }

  async nodes(): Promise<UiNode[]> {
    const xml = await this.call<string>("GET", () => `/session/${this.sid}/source`);
    const out: UiNode[] = [];
    for (const m of xml.matchAll(/<(XCUIElementType\w+)([^>]*?)\/?>/g)) {
      const a = (k: string) => decode(m[2].match(new RegExp(`\\b${k}="([^"]*)"`))?.[1] ?? "");
      if (a("visible") === "false") continue;
      const [x, y, w, h] = ["x", "y", "width", "height"].map((k) => Number(a(k)) * this.scale);
      if (!(w > 0 && h > 0)) continue;
      const cls = m[1];
      const value = a("value");
      const labelText = a("label");
      const editable = EDIT.test(cls);
      out.push({
        // Fields show their value (or placeholder) as text; other elements their label.
        text: editable ? (value || a("placeholderValue")) : cls === "XCUIElementTypeStaticText" ? labelText || value : labelText,
        desc: editable ? labelText || a("name") : cls === "XCUIElementTypeStaticText" ? "" : a("name") !== labelText ? a("name") : "",
        id: a("name"),
        cls,
        pkg: this.app.bundleId,
        clickable: CLICK.test(cls) && a("enabled") !== "false" && (cls !== "XCUIElementTypeImage" || !!a("name")),
        editable,
        password: cls === "XCUIElementTypeSecureTextField",
        enabled: a("enabled") !== "false",
        bounds: [Math.round(x), Math.round(y), Math.round(x + w), Math.round(y + h)],
      });
    }
    // The root Application/Window carry the app name, not screen content; plain containers add nothing.
    return out.filter((n) => !/^XCUIElementType(Application|Window)$/.test(n.cls) && (n.cls !== "XCUIElementTypeOther" || !!(n.text || n.desc)));
  }

  async tap(x: number, y: number) {
    await this.call("POST", () => `/session/${this.sid}/wda/tap`, { x: x / this.scale, y: y / this.scale });
  }
  async type(text: string) {
    if (text) await this.call("POST", () => `/session/${this.sid}/wda/keys`, { value: [...text] });
  }
  async clearField() {
    // Select-all is not reliable in every field; delete characters instead.
    await wda("POST", `/session/${this.sid}/wda/keys`, { value: Array(40).fill("\b") }).catch(() => {});
  }
  async hideKeyboard() {
    await wda("POST", `/session/${this.sid}/wda/keyboard/dismiss`, {}).catch(async () => {
      // Some keyboards have no dismiss key; "Done"/"Return" usually closes them.
      await wda("POST", `/session/${this.sid}/wda/keys`, { value: ["\n"] }).catch(() => {});
    });
  }
  /** iOS has no Back key: tap the navigation bar's back button, else swipe from the left edge. */
  async back() {
    const nodes = await this.nodes().catch(() => []);
    const bar = nodes.find((n) => n.cls === "XCUIElementTypeNavigationBar");
    const btn = bar && nodes.find((n) => n.cls === "XCUIElementTypeButton" && n.bounds[1] >= bar.bounds[1] && n.bounds[3] <= bar.bounds[3] && n.bounds[0] < bar.bounds[0] + 120 * this.scale);
    if (btn) return this.tap((btn.bounds[0] + btn.bounds[2]) / 2, (btn.bounds[1] + btn.bounds[3]) / 2);
    const close = nodes.find((n) => n.cls === "XCUIElementTypeButton" && /^(close|cancel|done|back|dismiss)$/i.test(n.text || n.desc));
    if (close) return this.tap((close.bounds[0] + close.bounds[2]) / 2, (close.bounds[1] + close.bounds[3]) / 2);
    await wda("POST", `/session/${this.sid}/wda/dragfromtoforduration`, { fromX: 2, fromY: 400, toX: 300, toY: 400, duration: 0.3 }).catch(() => {});
  }
  async openUrl(url: string) {
    await run("xcrun", ["simctl", "openurl", this.sim.udid, url], { timeout: 30_000 });
  }
  async pressEnter() {
    await this.type("\n");
  }

  async foreground() {
    const state = await this.call<number>("POST", () => `/session/${this.sid}/wda/apps/state`, { bundleId: this.app.bundleId });
    return { pkg: state === 4 ? this.app.bundleId : "com.apple.springboard", activity: "", window: "" };
  }
  async pid() {
    const state = await this.call<number>("POST", () => `/session/${this.sid}/wda/apps/state`, { bundleId: this.app.bundleId });
    return state >= 2 ? "running" : "";
  }
  async density() {
    return Math.round(this.scale * 160);
  }
  async clearLogs() {
    this.since = Date.now();
  }
  /** Crash reports the simulator wrote for this app since the last clearLogs(). */
  async crashLog() {
    const dir = path.join(os.homedir(), "Library/Logs/DiagnosticReports");
    if (!existsSync(dir)) return "";
    const files = readdirSync(dir).filter((f) => f.startsWith(`${this.app.executable}-`) && /\.(ips|crash)$/.test(f));
    const fresh = files.map((f) => path.join(dir, f)).filter((f) => statSync(f).mtimeMs > this.since);
    if (!fresh.length) return "";
    const text = await readFile(fresh.sort().at(-1)!, "utf8");
    return summarizeIps(text);
  }
  /** Error-level log lines from the app process (React Native JS errors appear as "[javascript]"). */
  async errorLog() {
    const mins = Math.max(1, Math.ceil((Date.now() - this.since) / 60_000) + 1);
    const { stdout } = await run(
      "xcrun",
      ["simctl", "spawn", this.sim.udid, "log", "show", "--style", "compact", "--last", `${mins}m`, "--predicate", `process == "${this.app.executable}" AND messageType == error`],
      { timeout: 120_000, maxBuffer: 50 * 1024 * 1024 },
    ).catch(() => ({ stdout: "" }));
    return stdout;
  }
  async close() {
    if (this.sid) await wda("DELETE", `/session/${this.sid}`).catch(() => {});
  }
}

/** First lines of an .ips crash report: exception type and the crashed thread's top frames. */
function summarizeIps(text: string) {
  const body = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : text;
  try {
    const j = JSON.parse(body) as {
      exception?: { type?: string; signal?: string };
      termination?: { indicator?: string };
      asi?: Record<string, string[]>;
      faultingThread?: number;
      threads?: { frames?: { symbol?: string; imageIndex?: number }[] }[];
      usedImages?: { name?: string }[];
    };
    const frames = j.threads?.[j.faultingThread ?? 0]?.frames?.slice(0, 12) ?? [];
    return [
      `Exception: ${j.exception?.type ?? "?"} (${j.exception?.signal ?? ""}) ${j.termination?.indicator ?? ""}`.trim(),
      ...Object.values(j.asi ?? {}).flat().slice(0, 3),
      ...frames.map((f, i) => `${i}  ${j.usedImages?.[f.imageIndex ?? -1]?.name ?? "?"}  ${f.symbol ?? ""}`),
    ].join("\n");
  } catch {
    return text.slice(0, 3000);
  }
}

function decode(s: string) {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#10;/g, " ").replace(/&amp;/g, "&");
}
