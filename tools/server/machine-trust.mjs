// Machine trust reviews on this host: CA repairs, their removal, certificate export and the macOS trust session.
//
// Every review is prepared through Core's public `prepare`, `prepareRemoval`, `list` and `verifyMacosSession`, and is
// shown only. These changes reach this account, run programs or both, so no prepared handle is kept, no staged
// certificate file outlives its review, and Apply is refused on every host and for every role.
// Nothing here reads or writes a secret. Certificate input is public CA PEM only, up to 64 KiB.
import { platform } from 'node:os';
import { loadPublic } from '../workbench/local-packages.mjs';
import { applyLimit } from './apply-guard.mjs';
import { preparedReview } from './project-review.mjs';
import { readPublicCaPem, withRepairCertificate } from '../service/repair-certificate.mjs';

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

const reviewOnly = { code: 'REVIEW_ONLY', reason: 'Review only. The Workbench does not offer Apply for machine trust: these changes reach this account outside the project, and some run a program.' };
const sessionRefusal = { status: 'refused', code: 'MANAGED_HOST', reason: 'This host takes its authority from an organization policy. Session verification is not run here.' };

// `managed` says whether this host takes its authority from an organization destination.
export function createMachineTrust({ consumer, managed = () => false }) {
  let modules, busy = false;
  const managedHost = () => typeof managed === 'function' ? managed() === true : managed === true;
  const load = () => modules ??= Promise.all([loadPublic(consumer, '@aihq/core', '.'), loadPublic(consumer, '@aihq/core', './harness'),
    loadPublic(consumer, '@aihq/core', './contracts')]).then(([core, harness, contracts]) => ({ core: core.api, harness: harness.api, contracts: contracts.api }));

  // The staged certificate is removed as soon as Core has reviewed it.
  async function prepareWith(input, core, build) {
    const run = sources => core.prepare(build(sources), { logging: 'off' });
    if (input.source === 'os' || input.certificate === undefined) return run({ os: true, supplied: [] });
    const pem = readPublicCaPem(input.certificate);
    return pem ? withRepairCertificate(pem, run) : null;
  }
  const badCertificate = { status: 'invalid', code: 'CERTIFICATE_INPUT_INVALID', reason: 'Choose a PEM file containing only public CA certificates, up to 64 KiB.' };

  // The answer names no review id and keeps no handle. Guidance is Core's own.
  function shown(prepared, extra = {}) {
    const { status } = preparedReview(prepared);
    const limit = applyLimit(prepared.review, '');
    return { status: prepared.status, code: text(prepared.code, 80), reason: text(prepared.reason), problems: problems(prepared.problems),
      ...(prepared.review && { review: summarizeReview(prepared.review) }),
      ...(['ready', 'partial'].includes(status) && { applyRefused: { ...reviewOnly, reach: limit?.kind ?? 'user' } }), ...extra };
  }

  async function prepareRepair(input, { harness, core, contracts }) {
    const record = harness.repairIndex?.find(row => row.id === input.repair);
    if (!record?.targets?.includes(input.target)) return invalid('Choose a published repair and target.');
    if (!['file', 'native'].includes(input.route)) return invalid('Choose the file or native trust route.');
    const build = sources => ({ schema: REQUEST, repair: record.id, targets: [input.target], route: input.route, network: 'off', ...(sources && { sources }) });
    const prepared = input.route === 'file' ? await prepareWith(input, core, build) : await core.prepare(build(), { logging: 'off' });
    if (!prepared) return badCertificate;
    const guidance = contracts.getGuidance?.({ kind: 'prepare', result: prepared, repair: { id: record.id, targets: [input.target] } }, { platform: platform() });
    return shown(prepared, { guidance: (guidance?.items ?? []).slice(0, 20).map(item => ({ summary: text(item?.summary) })) });
  }

  async function prepareExport(input, { core }) {
    if (!['pem', 'pkcs7-der'].includes(input.format)) return invalid('Choose PEM or PKCS7 DER.');
    if (input.output !== undefined && (typeof input.output !== 'string' || !limitedOutput.test(input.output))) {
      return invalid('Name a relative destination of letters, digits, dots, dashes and slashes, such as exports/company.pem.');
    }
    const prepared = await prepareWith(input, core, sources => ({ schema: EXPORT, format: input.format, ...(input.output && { output: input.output }), sources, network: 'off' }));
    return prepared ? shown(prepared) : badCertificate;
  }

  async function prepareSession(input, { harness, core }) {
    const record = harness.repairIndex?.find(row => row.id === input.repair);
    if (!record?.targets?.includes(input.target) || !CONTEXTS.includes(input.context)) return invalid('Choose a published repair, target and session context.');
    const applications = Array.isArray(input.applications) ? input.applications.slice(0, 8) : [];
    if (applications.some(app => !CLIENTS.includes(app?.clientId) || typeof app?.appPath !== 'string' || !/^\/[^\0\r\n]{0,4095}$/.test(app.appPath) ||
      !LAUNCHES.includes(app.launch) || !Array.isArray(app.targets) || !app.targets.length || app.targets.some(value => !record.targets.includes(value)))) {
      return invalid('Name each application with a published client, an absolute /Applications path, its targets and how it is launched.');
    }
    const session = { context: input.context, applications: input.context === 'terminal' ? [] :
      applications.map(app => ({ clientId: app.clientId, appPath: app.appPath, targets: app.targets, launch: app.launch })) };
    const prepared = await prepareWith(input, core, sources => ({ schema: SESSION, repair: record.id, targets: [input.target], route: 'file', network: 'off', sources, session }));
    if (!prepared) return badCertificate;
    return shown(prepared, { request: { ...session, repair: record.id, targets: [input.target], route: 'file', hostPlatform: platform() } });
  }

  async function prepareRemoval(input, { core, harness }) {
    const published = new Set(harness.repairIndex?.map(row => row.id));
    if (typeof input.managementId !== 'string' || !(published.has(input.managementId) || EXPORT_ID.test(input.managementId))) {
      return invalid('Choose a published repair or a certificate export that Core manages.');
    }
    const prepared = await core.prepareRemoval({ target: {}, scope: 'user', removals: [{ managementId: input.managementId }] }, { logging: 'off' });
    return shown(prepared, { entries: (prepared.entries ?? []).map(entry => ({ managementId: text(entry.managementId, 140), disposition: text(entry.disposition, 40),
      status: text(entry.status, 30), reason: text(entry.reason, 120) })) });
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
    // `role` is the signed-in role of the session, when this host requires one. The page cannot name it.
    async run(input, session, role) {
      if (typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session)) return invalid('Open a current Workbench review session.');
      if (!input || typeof input !== 'object') return invalid('Choose a machine trust operation.');
      if (input.action === 'apply' && role === 'admin') return { status: 'refused', code: 'ADMIN_ROUTE', reason: 'Machine trust changes are not applied from an administrator session.', applyRefused: reviewOnly };
      if (input.action === 'apply') return { status: 'refused', ...reviewOnly, applyRefused: reviewOnly };
      if (input.action === 'verify-session' && managedHost()) return sessionRefusal;
      if (busy) return unavailable('Another machine trust operation is in progress.');
      busy = true;
      try {
        const api = await load();
        for (const name of ['prepare', 'prepareRemoval', 'list']) if (typeof api.core[name] !== 'function') return unavailable('The installed Core does not publish ' + name + '.');
        switch (input.action) {
          case 'prepare-repair': return await prepareRepair(input, api);
          case 'prepare-export': return await prepareExport(input, api);
          case 'prepare-session': return await prepareSession(input, api);
          case 'prepare-removal': return await prepareRemoval(input, api);
          case 'inventory': return await inventory(api);
          case 'verify-session': return await verifySession(input, api);
          default: return invalid('Choose a machine trust operation.');
        }
      } catch { return { status: 'failed', reason: 'Core could not complete this machine trust operation.' }; } finally { busy = false; }
    },
  };
}
