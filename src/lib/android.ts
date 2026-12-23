import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** uiautomator prints "ERROR: …" on stdout; cat's "No such file" on stderr is just the aftermath. */
function dumpFailure(err: unknown) {
  const e = err as { stdout?: string; stderr?: string };
  const lines = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /^ERROR:/i.test(l)) ?? lines[0] ?? "uiautomator dump failed";
}

export const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Library/Android/sdk");
const ADB = path.join(SDK, "platform-tools/adb");
const EMULATOR = path.join(SDK, "emulator/emulator");

function aapt2() {
  const dir = path.join(SDK, "build-tools");
  if (!existsSync(dir)) throw new Error(`Android build-tools not found in ${SDK}. Install Android Studio or set ANDROID_HOME.`);
  const versions = readdirSync(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const v of versions.reverse()) {
    const p = path.join(dir, v, "aapt2");
    if (existsSync(p)) return p;
  }
  throw new Error("aapt2 not found in Android build-tools.");
}

export type ApkInfo = { package: string; activity: string; version: string; label: string };

/** Reads package name, launch activity and version from an APK without installing it. */
export async function readApk(file: string): Promise<ApkInfo> {
  const { stdout } = await run(aapt2(), ["dump", "badging", file], { maxBuffer: 20 * 1024 * 1024 });
  const pkg = stdout.match(/^package: name='([^']+)'/m)?.[1];
  if (!pkg) throw new Error("This file does not look like a valid APK.");
  return {
    package: pkg,
    activity: stdout.match(/^launchable-activity: name='([^']+)'/m)?.[1] ?? "",
    version: stdout.match(/versionName='([^']*)'/)?.[1] ?? "",
    label: stdout.match(/^application-label:'([^']*)'/m)?.[1] ?? "",
  };
}

// ---------- device ----------

export class Device {
  constructor(public serial: string) {}

  async adb(args: string[], opts: { timeoutMs?: number; binary?: boolean } = {}) {
    const res = await run(ADB, ["-s", this.serial, ...args], {
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: 50 * 1024 * 1024,
      encoding: opts.binary ? "buffer" : "utf8",
    });
    return res.stdout as unknown as string;
  }
  shell(cmd: string, timeoutMs?: number) {
    return this.adb(["shell", cmd], { timeoutMs });
  }

  async install(apk: string, pkg?: string) {
    // -r replace, -g grant runtime permissions so permission dialogs do not block the crawl
    const once = async (timeoutMs: number) => {
      try {
        const out = await this.adb(["install", "-r", "-g", apk], { timeoutMs });
        return /Success/.test(out) ? null : out.trim().slice(-300);
      } catch (err) {
        const e = err as { killed?: boolean; stderr?: string; message: string };
        if (e.killed) return `timed out after ${timeoutMs / 1000}s (the emulator or this computer is too busy)`;
        return (e.stderr || e.message).trim().slice(-300);
      }
    };
    const first = await once(180_000);
    if (!first) return;
    // A busy or restarting emulator, or a nearly full /data, makes installs hang or fail. Wait for the
    // package manager, drop the old copy to free space (the app is reset after install anyway), then try once more.
    console.warn(`[android] install failed (${first}); retrying`);
    await this.waitForPackageManager(120_000);
    if (pkg) await this.adb(["uninstall", pkg], { timeoutMs: 120_000 }).catch(() => {});
    const second = await once(300_000);
    if (second) throw new Error(`APK install failed twice: ${second}`);
  }

  /** Android's package manager restarts with the system; commands fail until it answers again. */
  async waitForPackageManager(maxMs: number) {
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      const ok = await this.shell("pm path android", 15_000).then((o) => o.includes("package:")).catch(() => false);
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 3000));
    }
    return false;
  }

  /** Cold-starts the app and returns Android's own launch time in ms. */
  async launch(pkg: string, activity: string): Promise<number | null> {
    const comp = activity ? `${pkg}/${activity}` : "";
    const out = comp
      ? await this.shell(`am start -W -S -n ${comp}`, 60_000)
      : await this.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 60_000);
    const t = out.match(/TotalTime:\s*(\d+)/)?.[1];
    return t ? Number(t) : null;
  }

  /**
   * A busy computer or a restarting emulator can stall one capture for a long time.
   * Retry with longer waits instead of failing the whole run on one slow picture.
   */
  async screenshot(): Promise<Buffer> {
    let last: unknown;
    for (const [i, timeoutMs] of [30_000, 60_000, 90_000].entries()) {
      try {
        const png = (await this.adb(["exec-out", "screencap", "-p"], { binary: true, timeoutMs })) as unknown as Buffer;
        // A real PNG starts with \x89PNG; an empty or broken capture is retried.
        if (png.length > 1000 && png[0] === 0x89) return png;
        last = new Error(`screenshot was empty (${png.length} bytes)`);
      } catch (err) {
        last = err;
      }
      console.warn(`[android] screenshot attempt ${i + 1} failed; retrying`);
      await this.waitForPackageManager(60_000);
    }
    const e = last as { killed?: boolean; message?: string };
    throw new Error(
      e?.killed
        ? "Could not take a screenshot: the emulator did not answer for 3 minutes (this computer or the emulator is too busy)"
        : `Could not take a screenshot: ${e?.message ?? last}`,
    );
  }

  /** Accessibility tree. The emulator often refuses a dump until the screen is idle, so retry. */
  async uiDump(): Promise<string> {
    let reason = "";
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        // Remove the previous file first, or a failed dump can return a stale tree.
        const out = await this.shell(
          "rm -f /sdcard/qa-lens-ui.xml; uiautomator dump /sdcard/qa-lens-ui.xml; cat /sdcard/qa-lens-ui.xml",
          45_000,
        );
        const xml = out.indexOf("<?xml");
        const hierarchy = out.indexOf("<hierarchy");
        if (hierarchy >= 0) return out.slice(xml >= 0 ? xml : hierarchy);
        reason = out.replace(/\s+/g, " ").trim().slice(0, 200);
      } catch (err) {
        reason = dumpFailure(err);
      }
      await sleep(700 * attempt);
    }
    throw new Error(`Could not read the Android screen (${reason}).`);
  }

  /** Makes the emulator predictable for automation (test device only). */
  async prepare() {
    for (const cmd of [
      "settings put secure stylus_handwriting_enabled 0", // Gboard "Try out your stylus" popup covers the app
      "settings put global window_animation_scale 0",
      "settings put global transition_animation_scale 0",
      "settings put global animator_duration_scale 0",
    ]) {
      await this.shell(cmd).catch(() => {});
    }
  }

  /** Clears the focused text field before typing. */
  async clearField() {
    await this.shell("input keycombination 113 29").catch(() => {}); // Ctrl+A
    await this.shell("input keyevent KEYCODE_DEL");
  }

  async tap(x: number, y: number) {
    await this.shell(`input tap ${Math.round(x)} ${Math.round(y)}`);
  }
  async type(text: string) {
    // adb input needs spaces as %s and shell-special characters escaped
    const safe = text.replace(/[^a-zA-Z0-9@._\- ]/g, "").replace(/ /g, "%s");
    if (safe) await this.shell(`input text ${safe}`);
  }
  async back() {
    await this.shell("input keyevent KEYCODE_BACK");
  }
  async hideKeyboard() {
    await this.shell("input keyevent 111"); // ESCAPE closes the soft keyboard without leaving the screen
  }

  async foreground(): Promise<{ pkg: string; activity: string; window: string }> {
    const out = await this.shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'");
    const focus = out.match(/mCurrentFocus=Window\{[^ ]+ [^ ]+ ([^}]+)\}/)?.[1] ?? "";
    const [pkg = "", activity = ""] = focus.split("/");
    return { pkg: pkg.trim(), activity: activity.trim(), window: focus };
  }

  async pid(pkg: string) {
    return (await this.shell(`pidof ${pkg} || true`)).trim();
  }

  async density(): Promise<number> {
    const out = await this.shell("wm density");
    const d = Number(out.match(/Override density:\s*(\d+)/)?.[1] ?? out.match(/Physical density:\s*(\d+)/)?.[1]);
    return d || 420;
  }

  async clearLogs() {
    await this.adb(["logcat", "-b", "all", "-c"]).catch(() => {});
  }
  /** Fatal crashes from the dedicated crash buffer. */
  async crashLog(pkg: string) {
    const out = await this.adb(["logcat", "-d", "-b", "crash", "-v", "brief"]);
    return out.includes(pkg) ? out : "";
  }
  /** JavaScript errors (React Native) and other app errors, error level only. */
  async errorLog() {
    return this.adb(["logcat", "-d", "-v", "brief", "*:E"]);
  }
}

/** Returns a booted device, starting the configured emulator when none is attached. */
export async function ensureDevice(onWait: (msg: string) => Promise<void>): Promise<Device> {
  const serial = await firstDevice();
  if (serial) return waitForBoot(new Device(serial), onWait);

  const avd = process.env.ANDROID_AVD || (await listAvds())[0];
  if (!avd) throw new Error("No Android device attached and no emulator (AVD) found. Create one in Android Studio > Device Manager.");
  await onWait(`Starting emulator ${avd}`);
  const child = spawn(EMULATOR, ["-avd", avd, "-no-snapshot-save", "-no-boot-anim"], { detached: true, stdio: "ignore" });
  child.unref();

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const s = await firstDevice();
    if (s) return waitForBoot(new Device(s), onWait);
  }
  throw new Error("The emulator did not start within 3 minutes.");
}

async function firstDevice() {
  const { stdout } = await run(ADB, ["devices"]);
  return stdout
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .find(([, state]) => state === "device")?.[0];
}

async function listAvds() {
  const { stdout } = await run(EMULATOR, ["-list-avds"]).catch(() => ({ stdout: "" }));
  return stdout.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("INFO"));
}

async function waitForBoot(d: Device, onWait: (msg: string) => Promise<void>) {
  const deadline = Date.now() + 180_000;
  let told = false;
  while (Date.now() < deadline) {
    const booted = (await d.shell("getprop sys.boot_completed").catch(() => "")).trim() === "1";
    if (booted) return d;
    if (!told) await onWait("Waiting for the device to finish booting");
    told = true;
    await sleep(3000);
  }
  throw new Error("The device did not finish booting within 3 minutes.");
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- UI tree ----------

export type UiNode = {
  text: string;
  desc: string;
  id: string;
  cls: string;
  pkg: string;
  clickable: boolean;
  editable: boolean;
  password: boolean; // secure text entry (dots)
  enabled: boolean;
  bounds: [number, number, number, number];
  /** Placeholder / hint text (Android `hint`); read by screen readers as the field's name. */
  hint?: string;
  focusable?: boolean;
};

export function parseUi(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  for (const m of xml.matchAll(/<node ([^>]*?)\/?>/g)) {
    const a = (k: string) => decode(m[1].match(new RegExp(`\\b${k}="([^"]*)"`))?.[1] ?? "");
    const b = a("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!b) continue;
    const cls = a("class");
    nodes.push({
      text: a("text"),
      desc: a("content-desc"),
      id: a("resource-id"),
      cls,
      pkg: a("package"),
      clickable: a("clickable") === "true",
      password: a("password") === "true",
      enabled: a("enabled") !== "false",
      editable: /EditText/.test(cls),
      bounds: [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])],
      hint: a("hint"),
      focusable: a("focusable") === "true",
    });
  }
  return nodes;
}

function decode(s: string) {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#10;/g, " ").replace(/&amp;/g, "&");
}

export const label = (n: UiNode) => (n.text || n.desc || n.id.split("/").pop() || n.cls.split(".").pop() || "element").slice(0, 60);
export const center = (n: UiNode) => [(n.bounds[0] + n.bounds[2]) / 2, (n.bounds[1] + n.bounds[3]) / 2] as const;

// ---------- platform-neutral device, used by the mobile explorer and functional tests ----------

/** What the explorer needs from a phone, whatever the platform. Nodes are in screenshot pixels. */
export interface MobileDevice {
  platform: "Android" | "iOS";
  describe(): Promise<string>;
  prepare(): Promise<void>;
  install(keepData?: boolean): Promise<void>;
  /** Fresh state, as after a new install. */
  resetApp(): Promise<void>;
  /** Starts the app; returns the launch time in ms when known. */
  launch(): Promise<number | null>;
  screenshot(): Promise<Buffer>;
  /** Every element on screen (pkg = owning app). */
  nodes(): Promise<UiNode[]>;
  tap(x: number, y: number): Promise<void>;
  /** Drag gesture in screenshot pixels (scroll / reveal off-screen content). */
  swipe(fromX: number, fromY: number, toX: number, toY: number, ms?: number): Promise<void>;
  type(text: string): Promise<void>;
  clearField(): Promise<void>;
  hideKeyboard(): Promise<void>;
  back(): Promise<void>;
  pressEnter(): Promise<void>;
  /** Opens a deep link in the app. */
  openUrl(url: string): Promise<void>;
  foreground(): Promise<{ pkg: string; activity: string; window: string }>;
  pid(): Promise<string>;
  density(): Promise<number>;
  /** Accessibility scan: system text size bigger than normal (true) or back to normal (false). */
  setLargeText(on: boolean): Promise<void>;
  clearLogs(): Promise<void>;
  crashLog(): Promise<string>;
  errorLog(): Promise<string>;
}

/** Android device bound to one app build. */
export class AndroidApp implements MobileDevice {
  platform = "Android" as const;
  constructor(
    public device: Device,
    private app: { pkg: string; activity: string; apk: string },
  ) {}
  async describe() {
    const model = (await this.device.shell("getprop ro.product.model")).trim();
    const os = (await this.device.shell("getprop ro.build.version.release")).trim();
    return `${model} · Android ${os} (${this.device.serial})`;
  }
  prepare = () => this.device.prepare();
  setLargeText = async (on: boolean) => {
    await this.device.shell(`settings put system font_scale ${on ? 1.3 : 1.0}`);
  };
  // On a failed install the retry uninstalls first to free space, unless the app's data (login) must be kept.
  install = (keepData = false) => this.device.install(this.app.apk, keepData ? undefined : this.app.pkg);
  resetApp = async () => {
    // Right after an install the package manager can still be busy; retry before giving up.
    for (let i = 1; ; i++) {
      try {
        await this.device.shell(`pm clear ${this.app.pkg}`);
        return;
      } catch (err) {
        if (i >= 4) throw err;
        await sleep(3000 * i);
      }
    }
  };
  launch = () => this.device.launch(this.app.pkg, this.app.activity);
  screenshot = () => this.device.screenshot();
  nodes = async () => parseUi(await this.device.uiDump());
  tap = (x: number, y: number) => this.device.tap(x, y);
  swipe = async (fromX: number, fromY: number, toX: number, toY: number, ms = 350) => {
    await this.device.shell(
      `input swipe ${Math.round(fromX)} ${Math.round(fromY)} ${Math.round(toX)} ${Math.round(toY)} ${Math.max(100, Math.round(ms))}`,
    );
  };
  type = (t: string) => this.device.type(t);
  clearField = () => this.device.clearField();
  hideKeyboard = () => this.device.hideKeyboard();
  back = () => this.device.back();
  pressEnter = async () => {
    await this.device.shell("input keyevent KEYCODE_ENTER");
  };
  openUrl = async (url: string) => {
    await this.device.shell(`am start -W -a android.intent.action.VIEW -d '${url.replace(/'/g, "")}' ${this.app.pkg}`, 30_000);
  };
  foreground = () => this.device.foreground();
  pid = () => this.device.pid(this.app.pkg);
  density = () => this.device.density();
  clearLogs = () => this.device.clearLogs();
  crashLog = () => this.device.crashLog(this.app.pkg);
  errorLog = () => this.device.errorLog();
}
