"use client";

import { useState, type CSSProperties } from "react";
import "./test-sheet.css";

type Check = { step: string; result: string; bug?: boolean };

const SHEETS: { where: string; title: string; frame: "browser" | "phone" | "api"; checks: Check[]; found: string }[] = [
  {
    where: "Website",
    title: "shop.example / login",
    frame: "browser",
    checks: [
      { step: "Right email and password", result: "Signs in" },
      { step: "Wrong password", result: "Shows an error" },
      { step: "Both fields empty", result: "No message", bug: true },
      { step: "Password is hidden", result: "Hidden" },
    ],
    found: "1 bug found: an empty form shows no message",
  },
  {
    where: "Mobile app",
    title: "Offers",
    frame: "phone",
    checks: [
      { step: "Open the app", result: "Opens" },
      { step: "Log in", result: "Signs in" },
      { step: "Scroll the home screen", result: "Scrolls" },
      { step: "Open today's offers", result: "Crashes", bug: true },
    ],
    found: "1 bug found: the offers screen crashes",
  },
  {
    where: "API",
    title: "POST /orders",
    frame: "api",
    checks: [
      { step: "Place an order", result: "Created" },
      { step: "Order with no phone number", result: "Accepted", bug: true },
      { step: "Apply a coupon", result: "Price drops" },
      { step: "Apply an expired coupon", result: "Refused" },
    ],
    found: "1 bug found: the phone number is not checked",
  },
];
const at = (seconds: number) => ({ "--at": `${seconds}s` }) as CSSProperties;

/** Sign-in page visual: the same kind of test sheet, filled in for a website, a mobile app and an API. */
export function TestSheet() {
  const [round, setRound] = useState(0);
  const [paused, setPaused] = useState(false);
  const current = round % SHEETS.length;
  const sheet = SHEETS[current];

  return (
    <div className={`w-full max-w-[520px] ${paused ? "ts-paused" : ""}`}>
      <div aria-hidden className="mb-6 flex justify-center gap-1">
        {SHEETS.map((s, i) => (
          <span key={s.where} className={`ts-tab ${i === current ? "ts-tab-on" : ""}`}>
            {s.where}
          </span>
        ))}
      </div>
      {/* The sheet's own animation ends with it sliding out, then the next one slides in. A new key restarts it. */}
      <div
        key={round}
        role="img"
        aria-label={`Example test sheet. ${sheet.where}, ${sheet.title}. ${sheet.found}`}
        className="ts-sheet"
        onAnimationEnd={(e) => e.target === e.currentTarget && setRound(round + 1)}
      >
        <div className="ts-stage">
          <div className={`ts-frame ts-${sheet.frame}`}>
            <div className="ts-top">
              {sheet.frame === "browser" && <span className="ts-dots" />}
              <span>{sheet.title}</span>
            </div>
            {sheet.checks.map((c, i) => (
              <div key={c.step} style={at(0.8 + i * 1.3)} className="relative grid h-16 grid-cols-[minmax(0,1fr)_auto_24px] items-center gap-3 border-t border-line px-4">
                <span className="ts-checking absolute inset-0 bg-hover" />
                <span className="relative">{c.step}</span>
                <span className={`ts-result relative ${c.bug ? "font-medium" : "text-ink-2"}`}>
                  {c.result}
                  {c.bug && (
                    <svg viewBox="0 0 300 120" preserveAspectRatio="none" className="ts-pen absolute -inset-x-4 -inset-y-3 h-[calc(100%+1.5rem)] w-[calc(100%+2rem)]">
                      <path
                        className="ts-stroke ts-ring"
                        pathLength={1}
                        d="M236 13C176 1 70 2 28 24-8 44 0 92 46 107c62 18 172 15 222-8 42-21 34-66-12-82C222 6 168 5 132 10"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="5"
                        strokeLinecap="round"
                      />
                    </svg>
                  )}
                </span>
                <svg viewBox="0 0 24 24" className="ts-pen relative size-6">
                  {!c.bug && (
                    <path
                      className="ts-stroke"
                      pathLength={1}
                      d="M4 13.5c2 1.600 3.600 3.400 5 5.500C11.500 13 15 8 20.500 4"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                </svg>
              </div>
            ))}
          </div>
        </div>
        <p style={at(5.6)} className="ts-result pt-5 text-center font-medium">
          {sheet.found}
        </p>
      </div>
      <div className="mt-3 text-center text-[13px]">
        <button type="button" onClick={() => setPaused(!paused)} className="rounded-md px-2 py-1 hover:underline motion-reduce:hidden">
          {paused ? "Play" : "Pause"}
        </button>
      </div>
    </div>
  );
}
