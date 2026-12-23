/**
 * iOS Simulator driver: simctl for install/launch/reset, WebDriverAgent (XCUITest, from the
 * appium-webdriveragent package) for the UI tree, taps and typing. Needs Xcode on this Mac.
 *
 * Builds: a simulator build (zip of the .app from Products/Debug-iphonesimulator), or an .ipa made for
 * real iPhones, which is converted for the simulator on upload (see toSimulator).
 *
 * Coordinates: WDA works in points; nodes are returned in screenshot pixels (points × scale) so the
 * explorer, functional tests and Figma compare see the same numbers as on Android.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

export type IosAppInfo = { bundleId: string; version: string; label: string; executable: string; simulator: boolean; converted?: boolean };

/** Reads Info.plist of the .app inside an uploaded .zip/.ipa and unpacks it to `dest` (…/X.app). */
export async function unpackIosApp(archive: string, destDir: string): Promise<IosAppInfo & { appPath: string }> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "qa-lens-ios-"));
  try {
    await run("ditto", ["-x", "-k", archive, tmp], { timeout: 300_000 });
    const app = findApp(tmp);
    if (!app) throw new Error("No .app found in the zip. Zip the .app folder from Products/Debug-iphonesimulator.");
    let info = await plist(path.join(app, "Info.plist"));
    if (!info.simulator) {
      await toSimulator(app);
      info = { ...(await plist(path.join(app, "Info.plist"))), converted: true };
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

/**
 * Turns a build for real iPhones (.ipa) into one the simulator runs. On Apple Silicon the simulator runs
 * arm64 code, so each binary only needs its platform tag changed from iOS to iOS Simulator (vtool) and an
 * ad-hoc signature in place of the Apple one. Works for most apps; push, camera and other device-only
 * features still don't work in the simulator.
 */
async function toSimulator(app: string) {
  if (os.arch() !== "arm64") {
    throw new Error("This is a build for real iPhones (.ipa). It can only be converted for the simulator on an Apple Silicon Mac. Upload a simulator build instead: zip the .app from Products/Debug-iphonesimulator.");
  }
  const binaries = machOs(app);
  for (const bin of binaries) {
    const { stdout } = await run("otool", ["-l", bin]);
    if (/cryptid 1/.test(stdout)) {
      throw new Error("This .ipa is encrypted (downloaded from the App Store), so it cannot run on the simulator. Use a TestFlight, ad-hoc or development .ipa, or a simulator build.");
    }
    const { stdout: archs } = await run("lipo", ["-archs", bin]);
    if (!archs.split(/\s+/).includes("arm64")) throw new Error(`${path.relative(app, bin) || "The app"} has no arm64 code (${archs.trim()}), so it cannot be converted.`);
    if (archs.trim() !== "arm64") await run("lipo", [bin, "-thin", "arm64", "-output", bin]);
    const min = stdout.match(/minos (\d+(?:\.\d+)*)/)?.[1] ?? stdout.match(/LC_VERSION_MIN_IPHONEOS[\s\S]*?version (\d+(?:\.\d+)*)/)?.[1] ?? "14.0";
    const sdk = stdout.match(/sdk (\d+(?:\.\d+)*)/)?.[1] ?? min;
    try {
      await run("xcrun", ["vtool", "-arch", "arm64", "-set-build-version", "7", min, sdk, "-replace", "-output", `${bin}.sim`, bin]);
      await rename(`${bin}.sim`, bin);
    } catch (err) {
      throw new Error(`Could not convert ${path.relative(app, bin) || "the app"} for the simulator: ${(err as Error).message.split("\n").at(-2) ?? ""}`);
    }
  }
  // The Apple signature and provisioning no longer match; the simulator accepts an ad-hoc signature.
  for (const p of walk(app)) {
    const name = path.basename(p);
    if (name === "_CodeSignature" || name === "embedded.mobileprovision" || name === "SC_Info") await rm(p, { recursive: true, force: true });
  }
  const info = path.join(app, "Info.plist");
  await run("plutil", ["-replace", "CFBundleSupportedPlatforms", "-json", '["iPhoneSimulator"]', info]);
  await run("plutil", ["-replace", "DTPlatformName", "-string", "iphonesimulator", info]);
  // Sign the inside first (deepest paths first), then the app itself.
  const bundles = walk(app)
    .filter((p) => /\.(framework|appex|dylib|bundle)$/.test(p) && (p.endsWith(".dylib") ? binaries.includes(p) : existsSync(path.join(p, "Info.plist"))))
    .sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  for (const b of [...bundles, app]) {
    await run("codesign", ["--force", "--sign", "-", "--timestamp=none", b]).catch((err) => {
      throw new Error(`Could not sign ${path.relative(app, b) || "the app"} for the simulator: ${(err as Error).message}`);
    });
  }
}

/** Every file and folder under dir (no symlinks followed). */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    out.push(p);
    const st = lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) out.push(...walk(p));
  }
  return out;
}

/** Mach-O executables and libraries inside a bundle, found by their magic bytes. */
function machOs(app: string): string[] {
  const MAGIC = new Set(["feedfacf", "cffaedfe", "cafebabe", "bebafeca", "feedface", "cefaedfe"]);
  const buf = Buffer.alloc(4);
  return walk(app).filter((p) => {
    const st = lstatSync(p);
    if (!st.isFile() || st.size < 4096) return false;
    const fd = openSync(p, "r");
    try {
      readSync(fd, buf, 0, 4, 0);
    } finally {
      closeSync(fd);
    }
    return MAGIC.has(buf.toString("hex"));
  });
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

/** IOS_SIMULATOR (name or UDID) from .env, else a booted iPhone, else newest iPhone 17 / any iPhone. Boots it if needed. */
async function pickSimulator(onWait: (m: string) => Promise<void>): Promise<SimDevice> {
  const all = (await simulators()).filter((d) => /iPhone/.test(d.name));
  if (!all.length) throw new Error("No iPhone simulators found. Install an iOS runtime in Xcode > Settings > Components.");
  const want = process.env.IOS_SIMULATOR;
  const byRuntime = (a: SimDevice, b: SimDevice) => b.runtime.localeCompare(a.runtime, undefined, { numeric: true });
  const booted = [...all].filter((d) => d.state === "Booted").sort(byRuntime);
  const sim = want
    ? all.find((d) => d.udid === want || d.name === want)
    : booted[0] ?? [...all].sort(byRuntime).find((d) => d.name === "iPhone 17") ?? [...all].sort(byRuntime)[0];
  if (!sim) throw new Error(`Simulator "${want}" not found. Set IOS_SIMULATOR to a name or UDID from 'xcrun simctl list devices'.`);
  // Extra booted sims make XCTest app launches time out (XCTDaemonErrorDomain Code=5).
  for (const extra of booted.filter((d) => d.udid !== sim.udid)) {
    await onWait(`Shutting down extra simulator ${extra.name} (keeps WebDriverAgent launches reliable)`);
    await run("xcrun", ["simctl", "shutdown", extra.udid]).catch(() => {});
  }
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
  // WDA puts sessionId on the response root and sometimes also inside value — keep both.
  const json = (await res.json().catch(() => ({}))) as {
    value?: T & { error?: string; message?: string; sessionId?: string };
    sessionId?: string;
  };
  if (!res.ok) throw new Error(`WebDriverAgent ${method} ${p}: ${json.value?.message ?? res.status}`);
  const value = json.value;
  if (value && typeof value === "object" && json.sessionId && !(value as { sessionId?: string }).sessionId) {
    return { ...(value as object), sessionId: json.sessionId } as T;
  }
  return value as T;
}

const wdaUp = () => wda<{ ready?: boolean }>("GET", "/status", undefined, 3000).then(() => true, () => false);

/** Builds (first time only, a few minutes) and starts WebDriverAgent on the simulator. */
async function ensureWda(sim: SimDevice, onWait: (m: string) => Promise<void>) {
  if (await wdaUp()) return;
  if (!existsSync(WDA_PROJECT)) throw new Error("WebDriverAgent is missing. Run npm install.");
  const products = path.join(WDA_BUILD, "Build/Products");
  const runner = path.join(products, "Debug-iphonesimulator/WebDriverAgentRunner-Runner.app");
  const stamp = path.join(WDA_BUILD, "xcode-version.txt");
  const xcode = (await run("xcodebuild", ["-version"])).stdout.trim();
  let xctestrun = existsSync(products) ? (await readdir(products)).find((f) => f.endsWith(".xctestrun")) : undefined;
  // Rebuild when there is no build, when part of it was deleted, or when Xcode was updated since.
  const stale = !xctestrun || !existsSync(runner) || (existsSync(stamp) ? (await readFile(stamp, "utf8")).trim() !== xcode : false);
  if (stale) {
    await onWait("Building WebDriverAgent for the simulator (first run or after an Xcode update, takes a few minutes)");
    await rm(products, { recursive: true, force: true });
    const log = path.join(STORAGE_DIR, "wda-build.log");
    try {
      const { stdout } = await run(
        "xcodebuild",
        // Xcode 16+ rejects WDA's default IPHONEOS_DEPLOYMENT_TARGET=12.0; override for modern SDKs.
        ["build-for-testing", "-project", WDA_PROJECT, "-scheme", "WebDriverAgentRunner", "-destination", `platform=iOS Simulator,id=${sim.udid}`, "-derivedDataPath", WDA_BUILD, "CODE_SIGNING_ALLOWED=NO", "IPHONEOS_DEPLOYMENT_TARGET=15.0"],
        { timeout: 900_000, maxBuffer: 200 * 1024 * 1024 },
      );
      await writeFile(log, stdout);
    } catch (err) {
      const e = err as Error & { stdout?: string; stderr?: string };
      await writeFile(log, `${e.stdout ?? ""}\n${e.stderr ?? ""}`);
      throw new Error(`WebDriverAgent build failed: ${xcodeError(`${e.stdout ?? ""}\n${e.stderr ?? ""}`) ?? e.message}. Full log: storage/wda-build.log`);
    }
    xctestrun = (await readdir(products)).find((f) => f.endsWith(".xctestrun"));
    if (!xctestrun || !existsSync(runner)) throw new Error("WebDriverAgent build finished but the test runner is missing. See storage/wda-build.log.");
    await writeFile(stamp, xcode);
  }
  await onWait("Starting WebDriverAgent");
  // A runner left from a crashed WebDriverAgent would hold the simulator; stop it first.
  await run("pkill", ["-f", `test-without-building.*${sim.udid}`]).catch(() => {});
  await sleep(1000);
  const logPath = path.join(STORAGE_DIR, "wda-run.log");
  const out = openSync(logPath, "w");
  const child = spawn(
    "xcodebuild",
    ["test-without-building", "-xctestrun", path.join(products, xctestrun!), "-destination", `platform=iOS Simulator,id=${sim.udid}`],
    { detached: true, stdio: ["ignore", out, out], env: { ...process.env, TEST_RUNNER_USE_PORT: String(WDA_PORT) } },
  );
  closeSync(out);
  let exited: number | null = null;
  child.on("exit", (code) => (exited = code ?? -1));
  child.unref();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await wdaUp()) return;
    if (exited !== null) break; // xcodebuild gave up; no point waiting the full 3 minutes
    await sleep(2000);
  }
  const why = xcodeError(await readFile(logPath, "utf8").catch(() => ""));
  if (exited === null) child.kill();
  throw new Error(
    `WebDriverAgent did not start${exited === null ? " within 3 minutes" : ""}${why ? `: ${why}` : ""}. Full log: storage/wda-run.log`,
  );
}

/** The most telling error line of an xcodebuild log. */
function xcodeError(log: string): string | null {
  const lines = log.split("\n").map((l) => l.trim()).filter(Boolean);
  const hit =
    lines.find((l) => /license/i.test(l) && /agree|accept/i.test(l)) ??
    lines.find((l) => /^(xcodebuild: )?error:/i.test(l)) ??
    lines.find((l) => /Underlying Error:|Reason:|failed to|Testing failed/i.test(l));
  return hit ? hit.replace(/^xcodebuild: /, "").slice(0, 300) : null;
}

export async function ensureIosDevice(app: { bundleId: string; executable: string; appPath: string }, onWait: (m: string) => Promise<void>) {
  const sim = await pickSimulator(onWait);
  await ensureWda(sim, onWait);
  const scale = await wda<{ scale?: number }>("GET", "/wda/screen").then((v) => v.scale ?? 3, () => 3);
  return new IosDevice(sim, app, scale);
}

// ---------- device ----------

const EDIT = /^XCUIElementType(TextField|SecureTextField|TextView|SearchField)$/;
const CLICK = /^XCUIElementType(Button|Cell|Link|Switch|Tab|SegmentedControl|Image|MenuItem|Slider|Stepper|Toggle)$/;

/**
 * Whether an element is something a user would tap. Besides real buttons, cells and links:
 * - React Native (and Flutter) render Pressable/TouchableOpacity as a plain "Other" element that is
 *   accessible and has a label ("Continue", "English"), with no Button type or trait.
 * - Decorative images are skipped: React Native gives them their asset path as name ("assets/…/head.png")
 *   and marks them not accessible.
 */
function isTappable(cls: string, a: (k: string) => string, wPt: number, hPt: number): boolean {
  if (cls === "XCUIElementTypeImage") {
    const name = a("name");
    if (!name) return false;
    return !(a("accessible") === "false" && /\/|\.(png|jpe?g|gif|webp|svg|pdf)$/i.test(name));
  }
  if (CLICK.test(cls)) return true;
  if (cls === "XCUIElementTypeOther") {
    const label = a("label");
    if (a("accessible") !== "true" || /scroll bar/i.test(label)) return false;
    // A labelled whole-screen or section container is not a button.
    if (label) return hPt <= 160 && wPt > 0;
    // Unlabelled but accessible and icon-sized: a checkbox or icon button ("I agree" box, eye icon).
    return wPt >= 12 && hPt >= 12 && wPt <= 48 && hPt <= 48;
  }
  return false;
}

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
  /** Accessibility scan: Dynamic Type at an accessibility size, or back to the default ("large"). */
  async setLargeText(on: boolean) {
    await run("xcrun", ["simctl", "ui", this.sim.udid, "content_size", on ? "accessibility-medium" : "large"], { timeout: 30_000 });
  }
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
    this.sid = "";
    await this.newSession();
    return Date.now() - t0;
  }

  /**
   * Open a WDA session on the app.
   * Prefer POST /session with bundleId (normal path). If XCUITest times out launching the app
   * (XCTDaemonErrorDomain Code=5), pre-launch with simctl and retry once.
   */
  private async newSession() {
    const caps = {
      alwaysMatch: {
        bundleId: this.app.bundleId,
        shouldWaitForQuiescence: false,
        shouldUseTestManagerForVisibilityDetection: false,
      },
    };
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (attempt === 2) {
          await run("xcrun", ["simctl", "terminate", this.sim.udid, this.app.bundleId]).catch(() => {});
          await run("xcrun", ["simctl", "launch", this.sim.udid, this.app.bundleId], { timeout: 120_000 });
          await sleep(3000);
        }
        const value = await wda<{ sessionId?: string }>("POST", "/session", { capabilities: caps }, 180_000);
        this.sid = value?.sessionId ?? "";
        if (!this.sid) throw new Error("WebDriverAgent opened a session but returned no session id");
        return;
      } catch (err) {
        lastErr = err as Error;
        if (this.sid) await wda("DELETE", `/session/${this.sid}`).catch(() => {});
        this.sid = "";
        const launchTimeout = /timed out attempting to launch|Code=5|no session id/i.test(lastErr.message);
        if (attempt === 1 && !launchTimeout) break;
        await sleep(2000);
      }
    }
    throw new Error(
      `WebDriverAgent could not control ${this.app.bundleId}: ${lastErr?.message ?? "unknown error"}. Keep a single Simulator booted, or erase it in Xcode › Window › Devices and Simulators.`,
    );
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
        clickable: a("enabled") !== "false" && isTappable(cls, a, w / this.scale, h / this.scale),
        editable,
        password: cls === "XCUIElementTypeSecureTextField",
        enabled: a("enabled") !== "false",
        bounds: [Math.round(x), Math.round(y), Math.round(x + w), Math.round(y + h)],
      });
    }
    // The root Application/Window carry the app name, not screen content; plain containers add nothing;
    // scroll indicators ("Vertical scroll bar, 4 pages") are not content either.
    // The on-screen keyboard and its suggestion/autofill bar are the system's, not the app's: never tap them.
    const kb = out.find((n) => n.cls === "XCUIElementTypeKeyboard");
    const kbTop = kb ? kb.bounds[1] - 56 * this.scale : Infinity;
    return out.filter(
      (n) =>
        n.bounds[1] < kbTop &&
        !/^XCUIElementType(Application|Window|Keyboard|Key)$/.test(n.cls) &&
        (n.cls !== "XCUIElementTypeOther" || !!(n.text || n.desc) || n.clickable) &&
        !/^(Vertical|Horizontal) scroll bar\b/.test(n.text),
    );
  }

  async tap(x: number, y: number) {
    await this.call("POST", () => `/session/${this.sid}/wda/tap`, { x: x / this.scale, y: y / this.scale });
  }

  async swipe(fromX: number, fromY: number, toX: number, toY: number, ms = 350) {
    await this.call("POST", () => `/session/${this.sid}/wda/dragfromtoforduration`, {
      fromX: fromX / this.scale,
      fromY: fromY / this.scale,
      toX: toX / this.scale,
      toY: toY / this.scale,
      duration: Math.max(0.15, ms / 1000),
    });
  }

  /** W3C / WDA id of the focused element, if any. */
  private async activeElementId(): Promise<string | null> {
    const el = await wda<Record<string, string>>("GET", `/session/${this.sid}/element/active`).catch(() => null);
    if (!el) return null;
    return el.ELEMENT || el.element || el["element-6066-11e4-a52e-4f735466cecf"] || null;
  }

  /**
   * Type into the focused field. Prefer element `/value` (XCUITest typeText) — raw `/wda/keys`
   * often mangles emails (`@`) and passwords (`#`) in React Native fields (e.g. "aycom" instead of the full address).
   */
  async type(text: string) {
    if (!text) return;
    const id = await this.activeElementId();
    if (id) {
      await wda("POST", `/session/${this.sid}/element/${id}/value`, { value: [...text] }, 30_000);
      return;
    }
    // Clipboard paste fallback (still better than per-key for special characters).
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn("xcrun", ["simctl", "pbcopy", this.sim.udid], { stdio: ["pipe", "ignore", "pipe"] });
        let err = "";
        child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err || `pbcopy exit ${code}`))));
        child.stdin?.end(text, "utf8");
      });
      await this.call("POST", () => `/session/${this.sid}/wda/keys`, { value: ["\uE03D", "v"] });
      return;
    } catch {
      await this.call("POST", () => `/session/${this.sid}/wda/keys`, { value: [...text] });
    }
  }
  async clearField() {
    const id = await this.activeElementId();
    if (id) {
      await wda("POST", `/session/${this.sid}/element/${id}/clear`).catch(() => {});
    }
    // Extra backspaces for RN fields that ignore clear / keep autofill leftovers.
    await wda("POST", `/session/${this.sid}/wda/keys`, { value: Array(80).fill("\b") }).catch(() => {});
  }
  /** Is the on-screen keyboard showing? (raw tree: nodes() hides the keyboard on purpose) */
  private async keyboardShown() {
    const xml = await this.call<string>("GET", () => `/session/${this.sid}/source`).catch(() => "");
    return /<XCUIElementTypeKeyboard\b[^>]*visible="true"/.test(xml);
  }
  async hideKeyboard() {
    if (!(await this.keyboardShown())) return;
    // 1. WDA's dismiss (works when the keyboard has a hide key or the field resigns on request).
    await wda("POST", `/session/${this.sid}/wda/keyboard/dismiss`, {}).catch(() => {});
    if (!(await this.keyboardShown())) return;
    // 2. Tap plain text near the top, outside any field: React Native and most apps close the keyboard
    //    on an outside tap, and a static heading does nothing else.
    const nodes = await this.nodes().catch(() => [] as UiNode[]);
    const heading = nodes.find((n) => n.cls === "XCUIElementTypeStaticText" && !n.clickable && n.bounds[1] > 60 * this.scale);
    if (heading) {
      await this.tap((heading.bounds[0] + heading.bounds[2]) / 2, (heading.bounds[1] + heading.bounds[3]) / 2).catch(() => {});
      await sleep(400);
      if (!(await this.keyboardShown())) return;
    }
    // 3. Return key: closes single-line fields in most apps.
    await wda("POST", `/session/${this.sid}/wda/keys`, { value: ["\n"] }).catch(() => {});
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
