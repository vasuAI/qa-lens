"use client";

import type { UploadedStory } from "@/app/actions";

function storyMemoryKey(moduleId: string) {
  return `qa-lens-upload:${moduleId}`;
}

function fileMemoryKey(moduleId: string) {
  return `qa-lens-upload:${moduleId}:files`;
}

/** Keeps the stories from this visit so a refresh does not hide them while the user is still signed in. */
export function rememberStories(moduleId: string, stories: UploadedStory[]) {
  try {
    localStorage.setItem(storyMemoryKey(moduleId), JSON.stringify(stories));
  } catch {
    // Private mode can refuse storage. The story is still saved on the module.
  }
}

export function rememberedStories(moduleId: string): UploadedStory[] | null {
  try {
    const raw = localStorage.getItem(storyMemoryKey(moduleId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UploadedStory[];
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.story === "string") : null;
  } catch {
    return null;
  }
}

export function rememberFileNames(moduleId: string, names: string[]) {
  try {
    localStorage.setItem(fileMemoryKey(moduleId), JSON.stringify(names));
  } catch {
    // Private mode can refuse storage. The story is still saved on the module.
  }
}

export function rememberedFileNames(moduleId: string): string[] {
  try {
    const raw = localStorage.getItem(fileMemoryKey(moduleId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string" && name.length > 0) : [];
  } catch {
    return [];
  }
}

export function clearRememberedStories() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("qa-lens-upload:")) localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures on sign out.
  }
}
