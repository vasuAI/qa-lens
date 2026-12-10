import "./layers.css"; // first: providers.tsx loads Astryx CSS, which would otherwise set the layer order
import type { Metadata } from "next";
import { Suspense } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { Sidebar } from "./sidebar";
import { Providers } from "./providers";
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
        <Providers>
          {/* Theme sets its own text styles, so the app's are set again inside it. */}
          <div className="flex min-h-screen flex-col font-sans text-[14px] leading-normal text-ink md:flex-row">
            {/* Signed-out pages (sign in, setup) render no sidebar. */}
            <Suspense fallback={null}>
              <Sidebar />
            </Suspense>
            <main className="min-w-0 flex-1">
              {/* The sign-in page fills the window; other pages keep the centred column. */}
              <div className="mx-auto w-full max-w-[1240px] px-4 py-6 has-[.login-page]:max-w-none! has-[.login-page]:p-0! md:px-8">{children}</div>
            </main>
          </div>
        </Providers>
      </body>
    </html>
  );
}
