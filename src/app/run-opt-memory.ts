/**
 * Run-tab checkbox choices for this browser tab.
 * Survives Inputs ↔ Run (and soft refresh) because the panel unmounts on every tab change.
 * Cleared on hard reload — unlike sessionStorage / localStorage.
 */

const memory = new Map<string, boolean>();

function key(moduleId: string, agent: string, name: string) {
  return `${moduleId}:${agent}:${name}`;
}

export function rememberedRunOpt(moduleId: string, agent: string, name: string): boolean | undefined {
  return memory.get(key(moduleId, agent, name));
}

export function rememberRunOpt(moduleId: string, agent: string, name: string, on: boolean) {
  memory.set(key(moduleId, agent, name), on);
}
