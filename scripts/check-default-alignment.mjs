#!/usr/bin/env node
/**
 * Verify that the hardcoded HTML input defaults mirror the DEFAULT_PRESET_ID
 * preset, so the first paint does not flash stale values (see AGENTS.md).
 *
 * The pinned regression constants catch most default-preset drift, but a
 * concurrency-only change would slip through them; this check closes that
 * gap. It runs in CI (pages.yml and the weekly data refresh) alongside the
 * snapshot freshness checks.
 *
 * Usage:
 *   node scripts/check-default-alignment.mjs   # exit 1 on mismatch
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html');

export function parsePresets(html) {
  const match = html.match(/const SCENARIO_PRESETS = (\[[\s\S]*?\]);/);
  if (!match) throw new Error('index.html is missing the SCENARIO_PRESETS array');
  return new Function(`return ${match[1]}`)();
}

/**
 * Compare every preset.values field against the HTML input's value attribute.
 * Returns { ok, defaultId, mismatches: [messages] }.
 */
export function checkAlignment(html) {
  const presets = parsePresets(html);
  const defaultId = (html.match(/const DEFAULT_PRESET_ID = '([^']+)'/) || [])[1];
  if (!defaultId) return { ok: false, defaultId: null, mismatches: ['DEFAULT_PRESET_ID not found in index.html'] };
  const preset = presets.find(p => p.id === defaultId);
  if (!preset) return { ok: false, defaultId, mismatches: [`default preset ${defaultId} not found in SCENARIO_PRESETS`] };

  const mismatches = [];
  for (const [field, value] of Object.entries(preset.values)) {
    const match = html.match(new RegExp(`id="${field}"[^>]*\\bvalue="([^"]*)"`));
    const actual = match ? match[1] : null;
    const aligned = actual !== null && (field === 'gpuType' ? actual === value : Number(actual) === Number(value));
    if (!aligned) mismatches.push(`${field}: HTML default ${actual ?? '(missing)'} != preset ${value}`);
  }
  return { ok: mismatches.length === 0, defaultId, mismatches };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const html = await readFile(INDEX_PATH, 'utf8');
  const result = checkAlignment(html);
  if (result.ok) {
    console.log(`Hardcoded HTML defaults mirror the ${result.defaultId} preset.`);
  } else {
    console.error(`Hardcoded HTML defaults are out of sync with the ${result.defaultId ?? 'default'} preset:`);
    for (const mismatch of result.mismatches) console.error(`  ${mismatch}`);
    console.error('Realign the value="..." attributes in index.html with the preset values.');
    process.exitCode = 1;
  }
}
