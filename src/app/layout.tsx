import type { Metadata } from "next";
import { Suspense } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { Sidebar } from "./sidebar";
import { THEME_INIT } from "./theme-switch";
import "./globals.css";

const geist = Geist({ variable: "--font-geist", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "QA Lens",
  description: "AI-assisted QA: test cases, API, web and mobile agents, Figma compare and severity-ranked issue reports.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} h-full`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT }} />
      </head>
      <body className="min-h-full font-sans text-[14px] leading-normal">
        <div className="flex min-h-screen flex-col md:flex-row">
          {/* Signed-out pages (sign in, setup) render no sidebar. */}
          <Suspense fallback={null}>
            <Sidebar />
          </Suspense>
          <main className="min-w-0 flex-1">
            <div className="mx-auto w-full max-w-[1240px] px-4 py-6 md:px-8">{children}</div>
          </main>
        </div>
      </body>
    </html>
  );
}
