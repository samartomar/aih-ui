// Ordinary machine trust reviews end with the service process that prepares them. A disposable guest can retain one
// repair or removal review for the user who requested it. Certificate input is public CA PEM only, up to 64 KiB.
import { randomUUID } from 'node:crypto';
import { platform } from 'node:os';
import { loadPublic } from '../workbench/local-packages.mjs';
import { applyLimit } from './apply-guard.mjs';
import { preparedReview, reviewMatches, reviewOutcome } from './project-review.mjs';
import { readPublicCaPem } from '../service/repair-certificate.mjs';
import { callServiceAsync } from './service-client.mjs';
import { startMachineApproval } from './machine-approval.mjs';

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
const REVIEW_LIFETIME_MS = 10 * 60_000;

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
export function createMachineTrust({ consumer, managed = () => false, disposableMachineTrust = false }) {
  let modules, busy = false;
  let active, held;
  const managedHost = () => typeof managed === 'function' ? managed() === true : managed === true;
  const canApply = role => disposableMachineTrust === true && (managedHost() ? role === 'enterprise' : role == null || role === 'individual');
  const load = () => modules ??= Promise.all([loadPublic(consumer, '@aihq/core', '.'), loadPublic(consumer, '@aihq/core', './harness')])
    .then(([core, harness]) => ({ core: core.api, harness: harness.api }));

  async function close() {
    clearTimeout(held?.timer);
    held = undefined;
    const worker = active;
    active = undefined;
    await worker?.close();
  }

  async function prepareHeld(request, session, role) {
    await close();
    const worker = active = startMachineApproval(consumer, request);
    const answer = await worker.prepared;
    if (worker !== active || !answer?.prepared) { await close(); return unavailable('Core could not prepare this machine trust operation.'); }
    const { prepared, guidance } = answer;
    const result = request.removal ? shown(prepared, { entries: removalEntries(prepared) }) :
      { status: prepared.status, code: prepared.code, reason: prepared.reason, problems: prepared.problems, review: prepared.review, guidance };
    if (!prepared.handle) { await close(); return result; }
    const id = randomUUID();
    held = { id, digest: prepared.review.reviewDigest, session, role, timer: setTimeout(close, REVIEW_LIFETIME_MS) };
    held.timer.unref();
    const { applyRefused, ...applicable } = result;
    return { ...applicable, id };
  }

  async function apply(input, session, role) {
    if (input.confirmed !== true || !reviewMatches(held, { ...input, session }) || role !== held.role) {
      return { status: 'refused', code: 'REVIEW_REQUIRED', reason: 'Confirm a current machine trust review from this Workbench session.' };
    }
    clearTimeout(held.timer);
    held = undefined;
    const result = await active.apply(input.reviewDigest);
    active = undefined;
    return result ? reviewOutcome(result) : unavailable('Core did not confirm the result. Inspect effective trust and Core’s records before preparing again.');
  }

  async function review(request) {
    const answer = await callServiceAsync(consumer, { op: 'machineReview', ...request });
    if (answer.ok !== true) throw new Error('The review process did not answer.');
    return answer.prepared ?? null;
  }
  // Null for input that is not public CA certificates, which never reaches Core.
  async function reviewWith(input, request) {
    const certificate = input.source === 'os' ? undefined : input.certificate;
    return certificate !== undefined && !readPublicCaPem(certificate) ? null : review({ request, certificate });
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

  async function prepareExport(input) {
    if (!['pem', 'pkcs7-der'].includes(input.format)) return invalid('Choose PEM or PKCS7 DER.');
    if (input.output !== undefined && (typeof input.output !== 'string' || !limitedOutput.test(input.output))) {
      return invalid('Name a relative destination of letters, digits, dots, dashes and slashes, such as exports/company.pem.');
    }
    const prepared = await reviewWith(input, { schema: EXPORT, format: input.format, ...(input.output && { output: input.output }), network: 'off' });
    return prepared ? shown(prepared) : badCertificate;
  }

  async function prepareSession(input, { harness }) {
    const record = harness.repairIndex?.find(row => row.id === input.repair);
    if (!record?.targets?.includes(input.target) || !CONTEXTS.includes(input.context)) return invalid('Choose a published repair, target and session context.');
    const applications = Array.isArray(input.applications) ? input.applications.slice(0, 8) : [];
    if (applications.some(app => !CLIENTS.includes(app?.clientId) || typeof app?.appPath !== 'string' || !/^\/[^\0\r\n]{0,4095}$/.test(app.appPath) ||
      !LAUNCHES.includes(app.launch) || !Array.isArray(app.targets) || !app.targets.length || app.targets.some(value => !record.targets.includes(value)))) {
      return invalid('Name each application with a published client, an absolute /Applications path, its targets and how it is launched.');
    }
    const session = { context: input.context, applications: input.context === 'terminal' ? [] :
      applications.map(app => ({ clientId: app.clientId, appPath: app.appPath, targets: app.targets, launch: app.launch })) };
    const prepared = await reviewWith(input, { schema: SESSION, repair: record.id, targets: [input.target], route: 'file', network: 'off', session });
    if (!prepared) return badCertificate;
    return shown(prepared, { request: { ...session, repair: record.id, targets: [input.target], route: 'file', hostPlatform: platform() } });
  }

  function removalEntries(prepared) {
    return (prepared.entries ?? []).map(entry => ({ managementId: text(entry.managementId, 140), disposition: text(entry.disposition, 40),
      status: text(entry.status, 30), reason: text(entry.reason, 120) }));
  }

  async function prepareRemoval(input, { harness }, session, role) {
    const published = new Set(harness.repairIndex?.map(row => row.id));
    if (typeof input.managementId !== 'string' || !(published.has(input.managementId) || EXPORT_ID.test(input.managementId))) {
      return invalid('Choose a published repair or a certificate export that Core manages.');
    }
    const removal = { target: {}, scope: 'user', removals: [{ managementId: input.managementId }] };
    if (canApply(role) && published.has(input.managementId)) return prepareHeld({ removal }, session, role);
    const prepared = await review({ removal });
    return shown(prepared, { entries: removalEntries(prepared) });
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
    close, canApply,
    // `role` is the signed-in role of the session, when this host requires one. The page cannot name it.
    async run(input, session, role) {
      if (typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session)) return invalid('Open a current Workbench review session.');
      if (!input || typeof input !== 'object') return invalid('Choose a machine trust operation.');
      if (input.action === 'apply' && role === 'admin') return { status: 'refused', code: 'ADMIN_ROUTE', reason: 'Machine trust changes are not applied from an administrator session.', applyRefused: reviewOnly };
      if (input.action === 'apply' && !canApply(role)) return { status: 'refused', ...reviewOnly, applyRefused: reviewOnly };
      if (input.action === 'verify-session' && managedHost()) return sessionRefusal;
      if (busy) return unavailable('Another machine trust operation is in progress.');
      busy = true;
      try {
        if (input.action === 'apply') return await apply(input, session, role);
        if (input.action === 'prepare-repair' && canApply(role)) return await prepareHeld({ input }, session, role);
        const api = await load();
        for (const name of ['prepare', 'prepareRemoval', 'list']) if (typeof api.core[name] !== 'function') return unavailable('The installed Core does not publish ' + name + '.');
        switch (input.action) {
          case 'prepare-export': return await prepareExport(input);
          case 'prepare-session': return await prepareSession(input, api);
          case 'prepare-removal': return await prepareRemoval(input, api, session, role);
          case 'inventory': return await inventory(api);
          case 'verify-session': return await verifySession(input, api);
          default: return invalid('Choose a machine trust operation.');
        }
      } catch { return { status: 'failed', reason: 'Core could not complete this machine trust operation.' }; } finally { busy = false; }
    },
  };
}
