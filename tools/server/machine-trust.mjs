// Machine trust work on this host: CA repairs, their removal, certificate export and the macOS trust session.
//
// Every operation goes through Core's public `prepare`, `apply`, `prepareRemoval`, `list` and `verifyMacosSession`.
// A review is held in this process (Core's prepared handle cannot leave it), bound to the browser session that asked
// for it and to the digest Core returned. Apply needs that exact id, digest and an explicit confirmation, and Core
// re-checks its own sources, configuration files and custody before it writes: a change is refused as stale. A new
// review, a cancel or a close drops the held handle and removes any staged public certificate file.
// Nothing here reads or writes a secret. Certificate input is public CA PEM only, up to 64 KiB.
import { X509Certificate, createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { homedir, platform, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadPublic } from '../workbench/local-packages.mjs';
import { readPublicCaPem } from '../service/repair-certificate.mjs';

const REQUEST = 'urn:aihq:core:repair-request:0.1.0';
const EXPORT = 'urn:aihq:core:export-request:0.1.0';
const SESSION = 'urn:aihq:core:macos-session-request:0.1.0';
const VERIFY = 'urn:aihq:core:macos-session-verification-request:0.1.0';
const EXPORT_ID = /^ca-export-[a-f0-9]{64}$/;
const CLIENTS = ['claude', 'codex', 'cursor', 'gemini', 'copilot', 'windsurf', 'opencode', 'kimi', 'kiro', 'antigravity', 'zed'];
const CONTEXTS = ['terminal', 'desktop', 'both'];
const LAUNCHES = ['finder', 'dock'];
const unavailable = reason => ({ status: 'unavailable', reason });
const invalid = reason => ({ status: 'invalid', reason });
const text = (value, limit = 600) => typeof value === 'string' ? value.slice(0, limit) : undefined;
const hex = bytes => createHash('sha256').update(bytes).digest('hex');
const limitedOutput = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/;

function problems(rows) {
  return (rows ?? []).slice(0, 20).map(row => ({ path: text(row?.path, 200), reason: text(row?.reason, 120), code: text(row?.code, 120), message: text(row?.message) }));
}

function summarizeReview(review) {
  const trust = review?.environment?.facts?.trust;
  const dispositions = {};
  for (const certificate of trust?.certificates ?? []) dispositions[certificate.disposition] = (dispositions[certificate.disposition] ?? 0) + 1;
  return {
    request: text(review?.request, 40), scope: text(review?.scope, 40), reviewDigest: text(review?.reviewDigest, 80),
    environment: review?.environment && {
      job: text(review.environment.job, 40), repair: text(review.environment.repair, 80), targets: review.environment.targets?.map(value => text(value, 40)),
      route: text(review.environment.route, 20), network: text(review.environment.network, 20),
      unavailable: problems(review.environment.unavailable),
    },
    steps: (review?.steps ?? []).slice(0, 40).map(step => ({ step: step.step, op: text(step.op, 40), effect: text(step.effect, 40), root: text(step.root, 20),
      path: text(step.path, 400), sentence: text(step.sentence), cantPromise: text(step.cantPromise) })),
    conflicts: (review?.conflicts ?? []).slice(0, 20).map(row => ({ step: row.step, kind: text(row.kind, 60), path: text(row.path, 400), choices: row.choices })),
    warnings: (review?.warnings ?? []).slice(0, 20).map(row => text(typeof row === 'string' ? row : row?.message ?? row?.code)),
    trust: trust && {
      route: text(trust.route, 20),
      targets: trust.targets?.map(target => ({ id: text(target.id, 40), route: text(target.route, 20), admission: text(target.admission, 20), reason: text(target.reason, 120),
        verification: target.verification && { status: text(target.verification.status, 20), reason: text(target.verification.reason, 120) },
        secondarySources: target.secondarySources?.map(source => ({ id: text(source.id, 80), disposition: text(source.disposition, 20) })) })),
      sources: trust.sources?.map(source => ({ id: text(source.id, 80), kind: text(source.kind, 40), completeness: text(source.completeness, 20), reason: text(source.reason, 120),
        certificates: source.fingerprints?.length })),
      certificateCount: trust.certificates?.length ?? 0, dispositions,
      certificates: (trust.certificates ?? []).slice(0, 24).map(certificate => ({ fingerprint: text(certificate.fingerprint, 80), subject: text(certificate.subject, 300),
        notBefore: text(certificate.notBefore, 40), notAfter: text(certificate.notAfter, 40), disposition: text(certificate.disposition, 30),
        reasons: certificate.reasons?.map(reason => text(reason, 120)) })),
      outputs: trust.outputs?.map(output => ({ path: text(output.path, 600), format: text(output.format, 20), certificateCount: output.certificateCount, effect: text(output.effect, 20),
        beforeSha256: text(output.beforeSha256, 80), afterSha256: text(output.afterSha256, 80), managementId: text(output.managementId, 140) })),
    },
  };
}

function summarizeRun(run) {
  return {
    status: text(run?.status, 30), completion: text(run?.completion, 30), reason: text(run?.reason, 160), code: text(run?.code, 60), reviewDigest: text(run?.reviewDigest, 80),
    steps: (run?.steps ?? []).slice(0, 40).map(step => ({ step: step.step, application: text(step.application, 30), verification: step.verification &&
      { status: text(step.verification.status, 30), reason: text(step.verification.reason, 120) } })),
    members: (run?.members ?? []).slice(0, 40).map(member => ({ managementId: text(member.managementId, 140), kind: text(member.kind, 30), path: text(member.path, 600),
      pointer: text(member.pointer, 200), intent: text(member.intent, 20), outcome: text(member.outcome, 30), check: text(member.check, 30) })),
    targets: run?.environment?.targets?.map(target => ({ id: text(target.id, 40), configuration: text(target.configuration, 30), verification: text(target.verification, 30), reason: text(target.reason, 120) })),
    outputs: run?.environment?.outputs?.map(output => ({ path: text(output.path, 600), format: text(output.format, 20), sha256: text(output.sha256, 80), certificateCount: output.certificateCount, status: text(output.status, 20) })),
    diagnostics: problems(run?.environment?.diagnostics ?? run?.diagnostics),
  };
}

// `managed` says whether this host takes its authority from an organization destination. Core's public repair and export
// preparation take no organization document, so a managed host cannot have Core decide admission: it shows the review and
// refuses every Apply here, before Core runs.
export function createMachineTrust({ consumer, managed = () => false }) {
  let modules, held, busy = false;
  const managedHost = () => typeof managed === 'function' ? managed() === true : managed === true;
  const managedRefusal = { code: 'MANAGED_HOST', reason: 'This host takes its authority from an organization policy. Machine trust changes are shown here as a review only; apply them from a host that is not managed.' };
  const load = () => modules ??= Promise.all([loadPublic(consumer, '@aihq/core', '.'), loadPublic(consumer, '@aihq/core', './harness'),
    loadPublic(consumer, '@aihq/core', './contracts')]).then(([core, harness, contracts]) => ({ core: core.api, harness: harness.api, contracts: contracts.api }));

  async function close() {
    const current = held;
    held = undefined;
    if (current?.staging) await rm(current.staging, { recursive: true, force: true }).catch(() => {});
  }

  // The staged certificate stays until the review is applied, replaced or cancelled, because Core re-reads it at Apply.
  async function stage(pem) {
    const staging = await mkdtemp(join(tmpdir(), 'aih-machine-trust-'));
    const file = join(staging, 'certificate.pem');
    await writeFile(file, pem, { mode: 0o600, flag: 'wx' });
    return { staging, file };
  }

  async function sourcesFor(input, staged) {
    if (input.source === 'os' || input.certificate === undefined) return { os: true, supplied: [] };
    const pem = readPublicCaPem(input.certificate);
    if (!pem) return null;
    Object.assign(staged, await stage(pem));
    return { os: false, supplied: [{ id: 'workbench-certificate', file: staged.file }] };
  }

  async function hold(kind, session, prepared, request, staged, extra = {}) {
    const result = { status: prepared.status, code: text(prepared.code, 80), reason: text(prepared.reason), problems: problems(prepared.problems) };
    if (prepared.review) result.review = summarizeReview(prepared.review);
    if (managedHost()) {
      if (staged.staging) await rm(staged.staging, { recursive: true, force: true }).catch(() => {});
      return { ...result, applyRefused: managedRefusal };
    }
    const preparedRemoval = kind === 'removal' && prepared.status === 'ok' && prepared.entries?.length === 1 && prepared.entries[0].disposition === 'prepared';
    if ((prepared.status === 'ready' || preparedRemoval) && prepared.handle && prepared.review?.reviewDigest) {
      const id = randomUUID();
      held = { id, kind, session, digest: prepared.review.reviewDigest, handle: prepared.handle, request, staging: staged.staging, ...extra };
      result.id = id;
    } else if (staged.staging) await rm(staged.staging, { recursive: true, force: true }).catch(() => {});
    return result;
  }

  async function prepareRepair(input, session, { harness, core }) {
    const record = harness.repairIndex?.find(row => row.id === input.repair);
    if (!record?.targets?.includes(input.target)) return invalid('Choose a published repair and target.');
    if (!['file', 'native'].includes(input.route)) return invalid('Choose the file or native trust route.');
    const staged = {};
    const request = { schema: REQUEST, repair: record.id, targets: [input.target], route: input.route, network: 'off' };
    if (input.route === 'file') {
      const sources = await sourcesFor(input, staged);
      if (!sources) return { status: 'invalid', code: 'CERTIFICATE_INPUT_INVALID', reason: 'Choose a PEM file containing only public CA certificates, up to 64 KiB.' };
      request.sources = sources;
    }
    const prepared = await core.prepare(request, { logging: 'off' });
    return hold('repair', session, prepared, request, staged, { repair: record.id, target: input.target });
  }

  async function prepareExport(input, session, { core }) {
    if (!['pem', 'pkcs7-der'].includes(input.format)) return invalid('Choose PEM or PKCS7 DER.');
    if (input.output !== undefined && (typeof input.output !== 'string' || !limitedOutput.test(input.output))) {
      return invalid('Name a relative destination of letters, digits, dots, dashes and slashes, such as exports/company.pem.');
    }
    const staged = {};
    const sources = await sourcesFor(input, staged);
    if (!sources) return { status: 'invalid', code: 'CERTIFICATE_INPUT_INVALID', reason: 'Choose a PEM file containing only public CA certificates, up to 64 KiB.' };
    const request = { schema: EXPORT, format: input.format, ...(input.output && { output: input.output }), sources, network: 'off' };
    const prepared = await core.prepare(request, { logging: 'off' });
    return hold('export', session, prepared, request, staged, { format: input.format });
  }

  async function prepareSession(input, session, { harness, core }) {
    const record = harness.repairIndex?.find(row => row.id === input.repair);
    if (!record?.targets?.includes(input.target) || !CONTEXTS.includes(input.context)) return invalid('Choose a published repair, target and session context.');
    const applications = Array.isArray(input.applications) ? input.applications.slice(0, 8) : [];
    if (applications.some(app => !CLIENTS.includes(app?.clientId) || typeof app?.appPath !== 'string' || !/^\/[^\0\r\n]{0,4095}$/.test(app.appPath) ||
      !LAUNCHES.includes(app.launch) || !Array.isArray(app.targets) || !app.targets.length || app.targets.some(value => !record.targets.includes(value)))) {
      return invalid('Name each application with a published client, an absolute /Applications path, its targets and how it is launched.');
    }
    const staged = {};
    const sources = await sourcesFor(input, staged);
    if (!sources) return { status: 'invalid', code: 'CERTIFICATE_INPUT_INVALID', reason: 'Choose a PEM file containing only public CA certificates, up to 64 KiB.' };
    const request = { schema: SESSION, repair: record.id, targets: [input.target], route: 'file', network: 'off', sources,
      session: { context: input.context, applications: input.context === 'terminal' ? [] : applications.map(app => ({ clientId: app.clientId, appPath: app.appPath, targets: app.targets, launch: app.launch })) } };
    const prepared = await core.prepare(request, { logging: 'off' });
    return { ...(await hold('session', session, prepared, request, staged)), request: { context: request.session.context, applications: request.session.applications,
      repair: record.id, targets: request.targets, route: request.route, hostPlatform: platform() } };
  }

  async function prepareRemoval(input, session, { core, harness }) {
    const published = new Set(harness.repairIndex?.map(row => row.id));
    if (typeof input.managementId !== 'string' || !(published.has(input.managementId) || EXPORT_ID.test(input.managementId))) {
      return invalid('Choose a published repair or a certificate export that Core manages.');
    }
    const prepared = await core.prepareRemoval({ target: {}, scope: 'user', removals: [{ managementId: input.managementId }] }, { logging: 'off' });
    const result = await hold('removal', session, prepared, undefined, {}, { managementId: input.managementId });
    result.entries = (prepared.entries ?? []).map(entry => ({ managementId: text(entry.managementId, 140), disposition: text(entry.disposition, 40), status: text(entry.status, 30), reason: text(entry.reason, 120) }));
    return result;
  }

  // Reads the written export back so the page can show what is actually in it.
  async function inspectExport(path, format) {
    const root = resolve(homedir());
    const full = typeof path === 'string' && isAbsolute(path) ? resolve(path) : '';
    const inside = relative(root, full);
    if (!full || inside === '' || inside.startsWith('..') || isAbsolute(inside)) return { status: 'unavailable', reason: 'The export is outside this account home and was not read.' };
    let handle;
    try {
      handle = await open(full, 'r');
      const info = await handle.stat();
      if (!info.isFile() || info.size > 4 * 1024 * 1024) return { status: 'unavailable', reason: 'The export is not a regular file within the size limit.' };
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(bytes, 0, info.size, 0);
      const content = bytes.subarray(0, bytesRead);
      const base = { status: 'read', path: inside.split(sep).join('/'), bytes: bytesRead, sha256: hex(content), format };
      if (format === 'pem') {
        const blocks = content.toString('utf8').match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g) ?? [];
        const parsed = blocks.map(block => { try { return new X509Certificate(block); } catch { return null; } });
        return { ...base, certificates: parsed.filter(Boolean).length, blocks: blocks.length, subjects: parsed.filter(Boolean).slice(0, 8).map(item => item.subject.replace(/\n/g, ' ')),
          readableAsPem: blocks.length > 0 && parsed.every(Boolean) };
      }
      return { ...base, derSequence: content[0] === 0x30, readableAsPem: false };
    } catch { return { status: 'unavailable', reason: 'The export could not be read back.' }; }
    finally { await handle?.close(); }
  }

  async function apply(input, session, { core }) {
    if (managedHost()) return { status: 'refused', ...managedRefusal, applyRefused: managedRefusal };
    if (input.role === 'admin') return { status: 'refused', code: 'ADMIN_ROUTE', reason: 'Machine trust changes are not applied from the Enterprise Admin route.' };
    const current = held;
    if (!current || input.id !== current.id || current.session !== session) return { status: 'rejected', reason: 'This review is no longer current. Prepare it again.', diagnostics: [{ code: 'REVIEW_STALE' }] };
    if (input.reviewDigest !== current.digest) return { status: 'rejected', reason: 'The digest you reviewed does not match the held review.', diagnostics: [{ code: 'REVIEW_STALE' }] };
    if (input.confirmed !== true) return invalid('Confirm the reviewed change first.');
    if (!['repair', 'export', 'removal'].includes(current.kind)) return invalid('This review cannot be applied here.');
    held = undefined;
    try {
      const run = await core.apply(current.handle, { approved: true, origin: 'interactive', reviewDigest: current.digest });
      const result = { status: run.completion === 'complete' && run.status === 'ok' ? 'applied' : text(run.completion ?? run.status, 30) ?? 'failed', run: summarizeRun(run), kind: current.kind };
      if (current.kind === 'export' && run.environment?.outputs?.[0]?.path) result.inspected = await inspectExport(run.environment.outputs[0].path, current.format);
      if (current.kind === 'export') result.managementId = run.members?.find(member => EXPORT_ID.test(member.managementId))?.managementId;
      return result;
    } finally {
      if (current.staging) await rm(current.staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function inventory({ core, harness }) {
    const listed = await core.list({ target: {}, scope: 'user' });
    if (listed.status !== 'ok') return { status: text(listed.status, 30) ?? 'unavailable', reason: text(listed.reason) };
    const published = new Set(harness.repairIndex?.map(row => row.id));
    return { status: 'ok', observation: text(listed.observation, 20), entries: listed.entries.filter(entry => published.has(entry.managementId) || EXPORT_ID.test(entry.managementId))
      .map(entry => ({ managementId: entry.managementId, installState: text(entry.installState, 30), members: entry.members.map(member => ({ kind: text(member.kind, 30), path: text(member.path, 600), pointer: text(member.pointer, 200), state: text(member.state, 30) })) })) };
  }

  async function verifySession(input, { core }) {
    if (typeof input.managementId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.managementId)) return invalid('Choose the Core management ID of a session.');
    const result = await core.verifyMacosSession({ schema: VERIFY, managementId: input.managementId });
    return { status: text(result.status, 30), reason: text(result.reason, 160), configuration: text(result.configuration, 30), verification: text(result.verification, 30),
      managementId: text(result.managementId, 140), checks: (result.checks ?? []).slice(0, 20).map(check => ({ id: text(check.id, 80), outcome: text(check.outcome, 20), reason: text(check.reason, 80) })),
      diagnostics: problems(result.diagnostics), hostPlatform: platform() };
  }

  return {
    close,
    async run(input, session) {
      if (typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session)) return invalid('Open a current Workbench review session.');
      if (!input || typeof input !== 'object') return invalid('Choose a machine trust operation.');
      if (busy) return unavailable('Another machine trust operation is in progress.');
      busy = true;
      try {
        const api = await load();
        for (const name of ['prepare', 'apply', 'prepareRemoval', 'list']) if (typeof api.core[name] !== 'function') return unavailable('The installed Core does not publish ' + name + '.');
        switch (input.action) {
          case 'prepare-repair': await close(); return await prepareRepair(input, session, api);
          case 'prepare-export': await close(); return await prepareExport(input, session, api);
          case 'prepare-session': await close(); return await prepareSession(input, session, api);
          case 'prepare-removal': await close(); return await prepareRemoval(input, session, api);
          case 'apply': return await apply(input, session, api);
          case 'cancel': if (held?.id === input.id && held.session === session) await close(); return { status: 'cancelled' };
          case 'inventory': return await inventory(api);
          case 'verify-session': return await verifySession(input, api);
          default: return invalid('Choose a machine trust operation.');
        }
      } catch { return { status: 'failed', reason: 'Core could not complete this machine trust operation.' }; } finally { busy = false; }
    },
  };
}
