#!/usr/bin/env node
/**
 * Weekly data-refresh orchestrator, run by .github/workflows/data-refresh.yml.
 *
 * The automatic vs. human-decision split below is deliberate — see AGENTS.md
 * ("Weekly automated data refresh") for the rationale.
 *
 *   AUTOMATIC (applied, validated, auto-merged when green):
 *   - price updates for existing model families, including in-family version
 *     bumps (newest match wins; `checked` flags and order come from FAMILIES)
 *   - new Pareto operating points for existing curated (model, hardware) pairs
 *   - curated pairs whose runs vanished upstream are dropped from CURATED
 *   - a family missing from OpenRouter keeps its last snapshot entry; after
 *     3 consecutive missing weeks it is removed from FAMILIES
 *
 *   REPORTED ONLY (never applied automatically):
 *   - closed-provider models on OpenRouter matching no family (new FAMILIES
 *     entries are an intelligence-class curation decision)
 *   - eligible InferenceX (model, hardware) pairs not in CURATED
 *   - drift in the pinned Weka calls/session references
 *
 * Demand-estimate inputs and the Weka references are never touched.
 *
 * Usage:
 *   node scripts/weekly-refresh.mjs                         # dry run
 *   node scripts/weekly-refresh.mjs --write --body FILE.md  # apply, write PR body
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseSnapshot } from './refresh-pricing.mjs';
import { checkAlignment, parsePresets } from './check-default-alignment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const PRICING_SCRIPT = path.join(ROOT, 'scripts', 'refresh-pricing.mjs');
const PRESETS_SCRIPT = path.join(ROOT, 'scripts', 'refresh-presets.mjs');
const STATE_PATH = path.join(ROOT, '.github', 'data-refresh-state.json');
const API = 'https://inferencex.semianalysis.com';

/** Weeks a family may stay missing from OpenRouter before automatic removal. */
export const ESCALATE_AFTER = 3;

const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const round2 = value => Math.round(value * 100) / 100;

function fail(message) {
  throw new Error(message);
}

async function getJSON(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) fail(`GET ${url} returned HTTP ${response.status}`);
  return response.json();
}

function runScript(script, args) {
  console.log(`> node ${path.relative(ROOT, script)} ${args.join(' ')}`);
  try {
    execFileSync(process.execPath, [script, ...args], { cwd: ROOT, stdio: 'inherit' });
  } catch (error) {
    fail(`${path.relative(ROOT, script)} exited with code ${error.status ?? 'signal'}`);
  }
}

/**
 * Advance the missing-family counters. A label missing this week increments
 * its counter and escalates (removal) at ESCALATE_AFTER; labels no longer
 * missing reset. Escalated labels leave the state — they are being removed
 * from FAMILIES, so they cannot be reported missing again.
 */
export function advanceMissingState(state, missingLabels) {
  const previous = state?.missingFamilies || {};
  const counters = {};
  const escalated = [];
  for (const label of missingLabels) {
    const count = (previous[label] || 0) + 1;
    if (count >= ESCALATE_AFTER) escalated.push(label);
    else counters[label] = count;
  }
  return { state: { missingFamilies: counters }, escalated };
}

/** Remove the given FAMILIES entries (by label) from the script's source. */
export function removeFamilies(source, labels) {
  let next = source;
  for (const label of labels) {
    const line = new RegExp(`^\\s*\\{\\s*label:\\s*'${escapeRegExp(label)}'[^\\n]*\\},\\s*$`, 'm');
    if (!line.test(next)) fail(`FAMILIES entry not found for ${label}`);
    next = next.replace(line, '');
  }
  return next;
}

const providerOf = id => String(id).split('/')[0];

/** Human-readable pricing changes between two FRONTIER_MODELS snapshots. */
export function pricingLedger(before, after) {
  const beforeIds = new Map(before.map(m => [m.id, m]));
  const afterIds = new Set(after.map(m => m.id));
  const lines = [];
  const removed = before.filter(m => !afterIds.has(m.id));
  for (const model of after) {
    const prev = beforeIds.get(model.id);
    if (!prev) continue;
    const changes = [];
    if (prev.inputPrice !== model.inputPrice) changes.push(`input $${prev.inputPrice} → $${model.inputPrice}`);
    if (prev.cachedPrice !== model.cachedPrice) changes.push(`cached $${prev.cachedPrice} → $${model.cachedPrice}`);
    if (prev.outputPrice !== model.outputPrice) changes.push(`output $${prev.outputPrice} → $${model.outputPrice}`);
    if (prev.checked !== model.checked) changes.push(`enabled ${prev.checked} → ${model.checked}`);
    if (changes.length) lines.push(`- **${model.name}**: ${changes.join(', ')}`);
  }
  // Pair in-family version bumps (old id gone, new id from the same provider).
  const added = after.filter(m => !beforeIds.has(m.id));
  const paired = new Set();
  for (const gone of removed) {
    const replacement = added.find(m => !paired.has(m.id) && providerOf(m.id) === providerOf(gone.id));
    if (replacement) {
      paired.add(replacement.id);
      lines.push(`- **${gone.name} → ${replacement.name}** (in-family bump; prices below)`);
    } else {
      lines.push(`- **${gone.name}** (${gone.id}) removed`);
    }
  }
  for (const model of added) {
    if (!paired.has(model.id)) lines.push(`- **${model.name}** (${model.id}) added: input $${model.inputPrice}, cached $${model.cachedPrice}, output $${model.outputPrice}`);
  }
  return lines;
}

/** Human-readable preset changes between two SCENARIO_PRESETS snapshots. */
export function presetLedger(before, after) {
  const beforeIds = new Map(before.map(p => [p.id, p]));
  const afterIds = new Set(after.map(p => p.id));
  const lines = [];
  for (const preset of after) {
    const prev = beforeIds.get(preset.id);
    if (!prev) {
      lines.push(`- **${preset.label}** added`);
      continue;
    }
    const changes = Object.entries(preset.values)
      .filter(([field, value]) => String(prev.values[field]) !== String(value))
      .map(([field, value]) => `${field} ${prev.values[field]} → ${value}`);
    if (changes.length) lines.push(`- **${preset.label}**: ${changes.join(', ')}`);
  }
  for (const preset of before) {
    if (!afterIds.has(preset.id)) lines.push(`- **${preset.label}** removed`);
  }
  return lines;
}

/** Eligible (model, hardware) pairs on vLLM/SGLang stacks that CURATED does not cover. */
async function uncoveredPairs() {
  const options = await getJSON(`${API}/api/v1/views/options`);
  const familyOf = new Map(options.frameworks.map(f => [f.key, f.family]));
  const presetsModule = await import(`${pathToFileURL(PRESETS_SCRIPT).href}?curated=${Date.now()}`);
  const curated = new Set(presetsModule.CURATED.map(entry => `${entry.model}|${entry.hardware}`));
  const uncovered = [];
  for (const model of options.models || []) {
    const rows = await getJSON(`${API}/api/v1/benchmarks?model=${encodeURIComponent(model.name)}`);
    if (!Array.isArray(rows)) continue;
    const hardware = new Set(
      rows
        .filter(row => ['vllm', 'sglang'].includes(familyOf.get(row.framework)) && presetsModule.eligible(row))
        .map(row => row.hardware),
    );
    for (const key of hardware) {
      if (!curated.has(`${model.name}|${key}`)) uncovered.push(`${model.name} on ${key}`);
    }
  }
  return uncovered.sort();
}

/** Compare the pinned Weka calls/session buttons with the live dataset cards. */
export async function wekaDrift(html) {
  const pinned = [...html.matchAll(/data-calls-per-session="([^"]+)"/g)].map(m => Number(m[1]));
  const datasets = ['cc-traces-weka-062126', 'cc-traces-weka-062126-256k'];
  const results = [];
  for (const [index, dataset] of datasets.entries()) {
    const card = await getJSON(`${API}/api/v1/datasets/${dataset}`);
    const summary = card.summary || card;
    const live = round2(Number(summary.meanRequestsPerConversation));
    results.push({ dataset, pinned: pinned[index], live, drifted: pinned[index] !== live });
  }
  return results;
}

const section = (title, lines) => (lines.length ? `**${title}**\n${lines.join('\n')}\n` : '');

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const bodyIndex = args.indexOf('--body');
  const bodyFlag = args.find(a => a.startsWith('--body='));
  const bodyPath = bodyFlag
    ? bodyFlag.slice('--body='.length)
    : bodyIndex !== -1 && args[bodyIndex + 1] && !args[bodyIndex + 1].startsWith('--')
      ? args[bodyIndex + 1]
      : null;
  const today = new Date().toISOString().slice(0, 10);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'weekly-refresh-'));
  const presetsReport = path.join(tmp, 'presets.json');
  const pricingReport = path.join(tmp, 'pricing.json');

  const beforeHtml = await readFile(INDEX_PATH, 'utf8');

  const writeArgs = write ? ['--write'] : [];
  runScript(PRESETS_SCRIPT, [...writeArgs, '--prune', `--report=${presetsReport}`]);
  runScript(PRICING_SCRIPT, [...writeArgs, `--report=${pricingReport}`]);

  const pricing = JSON.parse(await readFile(pricingReport, 'utf8'));
  const presets = JSON.parse(await readFile(presetsReport, 'utf8'));

  // Escalate families that have been missing from OpenRouter for too long.
  let state = {};
  try {
    state = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  } catch {
    // No state yet — first run.
  }
  const missingLabels = pricing.missingFamilies.map(f => f.label);
  const { state: nextState, escalated } = advanceMissingState(state, missingLabels);
  if (escalated.length && write) {
    await writeFile(PRICING_SCRIPT, removeFamilies(await readFile(PRICING_SCRIPT, 'utf8'), escalated));
    runScript(PRICING_SCRIPT, ['--write', `--report=${pricingReport}`]);
  }
  const stateMeaningful = Object.keys(nextState.missingFamilies).length > 0;
  const stateExisted = Object.keys(state.missingFamilies || {}).length > 0;
  if (write && (stateMeaningful || stateExisted)) {
    await writeFile(STATE_PATH, `${JSON.stringify({ ...nextState, lastRun: today }, null, 2)}\n`);
  }

  const afterHtml = await readFile(INDEX_PATH, 'utf8');
  const alignment = checkAlignment(afterHtml);

  let uncovered = [];
  let weka = [];
  try {
    uncovered = await uncoveredPairs();
    weka = await wekaDrift(afterHtml);
  } catch (error) {
    console.error(`warning: candidate/Weka reporting failed (non-fatal): ${error.message}`);
  }

  const pricingLines = pricingLedger(parseSnapshot(beforeHtml), parseSnapshot(afterHtml));
  const presetLines = presetLedger(parsePresets(beforeHtml), parsePresets(afterHtml));
  const dropped = presets.deadCurated.map(entry => `- ${entry.model} on ${entry.hardware} — no eligible runs upstream; replace it in CURATED if a successor exists.`);
  const missingLines = missingLabels.map(label => {
    if (escalated.includes(label)) return `- ${label} — missing ${ESCALATE_AFTER} consecutive weeks; ${write ? '**removed from FAMILIES**' : 'would be removed from FAMILIES'}.`;
    const weeks = nextState.missingFamilies[label];
    return `- ${label} — missing ${weeks} of ${ESCALATE_AFTER} consecutive weeks before automatic removal (snapshot entry kept).`;
  });
  const candidateLines = pricing.candidates.map(c => `- ${c.id} (${c.name}) — add a FAMILIES entry to include it.`);
  const uncoveredLines = uncovered.slice(0, 20).map(pair => `- ${pair} — add a CURATED entry to feature it.`);
  if (uncovered.length > 20) uncoveredLines.push(`- … and ${uncovered.length - 20} more`);
  const wekaLines = weka.map(w => `- ${w.dataset}: pinned ${w.pinned}, live ${w.live}${w.drifted ? ' — **DRIFTED**; update the references (see AGENTS.md)' : ' (ok)'}`);

  const body = [
    `Weekly data refresh — ${today}.`,
    '',
    'Automatic changes, applied by this PR:',
    '',
    section('Frontier pricing', pricingLines) || '**Frontier pricing**: no changes.',
    section('Scenario presets', presetLines) || '**Scenario presets**: no changes.',
    section('Curated pairs dropped (no eligible runs upstream)', dropped),
    section('Families missing from OpenRouter', missingLines),
    '',
    'Reported for human curation — never applied automatically:',
    '',
    section('New frontier-model candidates', candidateLines) || '**New frontier-model candidates**: none.',
    section('Uncovered benchmark pairs', uncoveredLines) || '**Uncovered benchmark pairs**: none.',
    section('Weka calls/session references', wekaLines) || '**Weka calls/session references**: not checked (API unavailable).',
    '',
    `**Default-preset alignment**: ${alignment.ok ? `ok (${alignment.defaultId}).` : `MISMATCH — ${alignment.mismatches.join('; ')}`}`,
    '',
    '---',
    '',
    'Rules and escalation policy: see "Weekly automated data refresh" in AGENTS.md.',
  ].join('\n');

  if (bodyPath) await writeFile(bodyPath, `${body}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, `${body}\n`);
  console.log(`\n${body}`);
  if (!write) console.log('\nDry run. Re-run with --write to apply.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
}
