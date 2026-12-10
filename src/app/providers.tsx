"use client";

import { Theme } from "@astryxdesign/core/theme";
import { defaultThemeSlug, themes } from "../astryx-themes";
import { useThemeMode } from "./theme-switch";

/** Gives Astryx components their theme, in the mode picked in the theme switch. */
export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <Theme theme={themes[defaultThemeSlug]} mode={useThemeMode()}>
      {children}
    </Theme>
  );
}
