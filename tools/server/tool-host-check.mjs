import { publicMessage } from './public-message.mjs';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkProjectFolder } from '../consumer/project-folder.mjs';
import { selectedClientTarget } from '../workbench/client-target.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';

const unavailable = reason => ({ status: 'unavailable', reason });
const safePath = path => typeof path === 'string' && isAbsolute(path) &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
const hexDigest = /^[a-f0-9]{64}$/;
const baseName = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}$/;

function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

// Every file an acquisition would download, as the reviewed plan names it.
export function plannedDownloads(plan) {
  return (plan ?? []).filter(step => step.op === 'acquire').flatMap(step => [
    step.distribution && { role: 'artifact', aiSetup: step.aiSetup, ...step.distribution },
    ...(step.closure ?? []).map(wheel => ({ role: 'closure-wheel', aiSetup: step.aiSetup, ...wheel })),
    step.interpreter?.fallback && { role: 'fallback-interpreter', aiSetup: step.aiSetup, ...step.interpreter.fallback },
  ]).filter(entry => entry && baseName.test(entry.file ?? '') && hexDigest.test(entry.sha256 ?? ''));
}

/**
 * What a configured local artifact folder holds for the files a plan would download: present with the planned
 * SHA-256, present with different bytes, or absent. The folder is only read.
 */
export async function artifactCacheReadback(plan, folder) {
  const files = plannedDownloads(plan);
  if (!safePath(folder)) return { configured: false, files: files.map(({ role, aiSetup, file, sha256 }) => ({ role, aiSetup, file, sha256, state: 'not-configured' })) };
  const readable = await stat(folder).then(info => info.isDirectory(), () => false);
  if (!readable) return { configured: false, reason: 'The configured artifact folder is not readable.', files: [] };
  const rows = [];
  for (const entry of files) {
    const path = join(folder, entry.file);
    let state = 'absent', observed;
    try {
      const info = await stat(path);
      if (info.isFile() && info.size <= 600 * 1024 * 1024) {
        observed = await sha256Of(path);
        state = observed === entry.sha256 ? 'present' : 'different';
      }
    } catch { /* A missing file is reported as absent. */ }
    rows.push({ role: entry.role, aiSetup: entry.aiSetup, file: entry.file, sha256: entry.sha256, state, ...(state === 'different' && { observedSha256: observed }) });
  }
  return { configured: true, files: rows };
}

function reviewSummary(review) {
  return (review?.steps ?? []).map(step => ({
    op: step.op, sentence: step.sentence, aiSetup: step.acquire?.aiSetup ?? step.program?.aiSetup,
    ...(step.acquire && { acquire: step.acquire }), ...(step.interpreter && { interpreter: step.interpreter }),
    ...(step.program && { program: step.program }),
  }));
}

/**
 * A read-only Core review of the previewed Tool Setup on this computer: Core is asked to prepare it, the answer is
 * reported, and the prepared review is dropped. Nothing is acquired, run or written, and no handle leaves the host.
 */
export function createToolHostCheck({ consumer, catalog, project, readPolicy, artifacts = process.env.AIH_WORKBENCH_ARTIFACTS }) {
  let modules, checking = false;
  const load = () => modules ??= Promise.all([
    loadPublic(consumer, '@aihq/core', '.'),
    loadPublic(consumer, '@aihq/core', './contracts'),
    loadPublic(consumer, '@aihq/core', './harness'),
    loadPublic(consumer, '@aihq/catalog', './reader'),
  ]);

  async function installed(core, bound) {
    if (typeof core.list !== 'function') return { status: 'unavailable' };
    const inventory = await core.list({ target: { project: bound }, scope: 'user' }).catch(() => null);
    if (inventory?.status !== 'ok') return { status: 'unavailable', reason: inventory?.reason };
    return { status: 'ready', observation: inventory.observation,
      entries: inventory.entries.filter(entry => entry.aiSetup).map(entry => ({ managementId: entry.managementId, aiSetup: entry.aiSetup })) };
  }

  async function check({ items, client, platform, upstream }) {
    if (!safePath(project)) return unavailable('Start the host with an approved local project folder.');
    if (checking) return unavailable('A different tool check is in progress.');
    checking = true;
    let staging;
    try {
      const source = await catalog();
      if (!source) return unavailable('Start the host with prepared Catalog inputs.');
      const { response, requestParts } = source.prepareSelection(items, client, platform, upstream);
      const cell = platform;
      const cache = await artifactCacheReadback(response.plan.plan, artifacts);
      if (!requestParts) {
        return { status: 'not-attempted', cell, reason: 'Catalog has no qualified plan for ' + cell + ', so Core was not asked to prepare it.',
          unavailable: response.plan.unavailable ?? [], cache };
      }
      const [{ api: core }, { api: contracts }, { api: harness }, { api: reader, version }] = await load();
      const target = selectedClientTarget(harness, client);
      if (target?.surface !== 'cli') return unavailable('Choose a published Core CLI target.');
      const bound = await checkProjectFolder(project, { coreState: { resolveStateLocation: core.resolveStateLocation, stateLocation: contracts.stateLocation } });
      if (bound.status !== 'ok' || !safePath(bound.project)) return unavailable(bound.reason ?? 'The project folder is unavailable.');
      staging = await mkdtemp(join(tmpdir(), 'aih-workbench-tool-check-'));
      const controls = { logging: 'off', catalog: { version, readRecipe: reader.readRecipe, renderStep: reader.renderStep, planRecipe: reader.planRecipe },
        ...(cache.configured && { artifacts }) };
      let mode = 'vibe';
      if (readPolicy) {
        const managed = await readPolicy();
        if (managed?.status !== 'ready' || typeof managed.text !== 'string') return unavailable('Read the managed organization policy before checking this computer.');
        const policyPath = join(staging, 'organization.json');
        await writeFile(policyPath, managed.text, { flag: 'wx', mode: 0o600 });
        controls.organization = { provider: 'local', path: policyPath };
        mode = 'enterprise';
      }
      // Copied license notices need publisher bytes this review does not fetch. They belong to the project-file review.
      const reviewed = { ...requestParts, plan: { ...requestParts.plan, plan: requestParts.plan.plan.filter(step => step.op !== 'write') } };
      const request = { ...reviewed, mode, scope: 'project', target: { project: bound.project, client: target },
        schema: 'urn:aihq:core:plan-request:0.1.0', files: [], qualifications: source.qualificationDocuments?.() ?? [] };
      const result = await core.prepare(request, controls);
      const core_ = { status: result.status, ...(result.code && { code: result.code }), ...(result.reason && { reason: result.reason }),
        ...(result.step !== undefined && { step: result.step }), ...(result.review && { reviewDigest: result.review.reviewDigest, steps: reviewSummary(result.review) }),
        ...(Array.isArray(result.problems) && { problems: result.problems.slice(0, 20) }) };
      return { status: result.handle && result.review ? 'prepared' : 'refused', cell, core: core_, cache, installed: await installed(core, bound.project), discarded: true };
    } catch (error) {
      return unavailable(publicMessage(error, 'Core could not check this computer.'));
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      checking = false;
    }
  }

  return { check };
}
