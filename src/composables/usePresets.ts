import { reactive } from 'vue'
import { compactSettings } from '../domain/settings'
import { GLOBAL_SCOPE, type GenerationSettings } from '../domain/types'
import { getStore } from '../storage'
import { plain } from '../storage/plain'
import { writes } from './useStorage'

/** Generation defaults keyed by scope: '' for global, otherwise the model name. */
const presets = reactive(new Map<string, GenerationSettings>())

async function loadPresets() {
  const rows = await getStore().listPresets()
  presets.clear()
  for (const row of rows) presets.set(row.scope, row.settings)
}

/** Forgets the in-memory presets (sign-out) without touching the server. */
function resetPresets() {
  presets.clear()
}

async function savePreset(scope: string, settings: GenerationSettings) {
  const compact = compactSettings(plain(settings))
  if (compact) presets.set(scope, compact)
  else presets.delete(scope)
  // Reads the current value when it runs, so quick successive edits become one request
  writes.enqueue(`preset:${scope}`, async () => {
    const current = presets.get(scope)
    if (current) await getStore().putPreset({ scope, settings: plain(current) })
    else await getStore().deletePreset(scope)
  })
}

export function usePresets() {
  return {
    presets,
    globalPreset: () => presets.get(GLOBAL_SCOPE),
    modelPreset: (model: string) => presets.get(model),
    loadPresets,
    resetPresets,
    savePreset,
  }
}
