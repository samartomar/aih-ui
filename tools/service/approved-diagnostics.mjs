import { arch, platform, release } from 'node:os';
import { isAbsolute } from 'node:path';
import * as core from '@aihq/core';
import * as contracts from '@aihq/core/contracts';
import * as harness from '@aihq/core/harness';
import * as runtime from '@aihq/core/harness/runtime';
import { reviewControls } from './machine-review.mjs';
import { readPublicCaPem, withRepairCertificate } from './repair-certificate.mjs';

function isRepairTarget(input) {
  return harness.repairIndex?.find(record => record.id === input.repair)?.targets?.includes(input.target);
}

export async function withPreparedRepair(input, use, { disposable = false } = {}) {
  if (!isRepairTarget(input) || !['file', 'native'].includes(input.route)) {
    return use({ status: 'invalid', reason: 'Choose a published repair, target, and route.' });
  }
  if (!core.prepare) return use({ status: 'unavailable', reason: 'Core does not publish repair preparation.' });
  const { certificate } = input;
  const osTrust = disposable && input.repair === 'node-os-trust';
  const jvmStore = disposable && input.repair === 'jvm-ca' ? process.env.AIH_MACHINE_JKS : undefined;
  const certificatePem = input.route === 'file' && !osTrust ? readPublicCaPem(certificate) : null;
  if (certificate !== undefined && !certificatePem) {
    return use({ status: 'invalid', code: 'CERTIFICATE_INPUT_INVALID', reason: 'Choose a PEM file containing only public CA certificates, up to 64 KiB, for the file trust route.' });
  }
  async function prepare(sources) {
    const network = osTrust && input.probeRegistry === true ? 'declared' : 'off';
    const result = await core.prepare({ schema: 'urn:aihq:core:repair-request:0.1.0', repair: input.repair,
      targets: [input.target], ...(osTrust ? { inputs: { originId: 'npm-registry' } } : { route: input.route }),
      ...(jvmStore && { inputs: { baselineStore: jvmStore } }),
      network, ...(sources && { sources }) }, reviewControls());
    const guidance = contracts.getGuidance?.({ kind: 'prepare', result, repair: { id: input.repair, targets: [input.target] } },
      { platform: process.platform });
    return use(result, guidance);
  }
  return certificatePem ? withRepairCertificate(certificatePem, prepare) : prepare();
}

export async function approvedDiagnostics({ input, hostProject }) {
  switch (input?.action) {
    case 'definitions':
      return {
        status: 'ok', platform: { os: platform(), release: release(), architecture: arch() },
        repairs: harness.repairIndex?.map(({ id, description, targets }) => ({ id, description, targets })) ?? [],
        capabilities: (harness.trustCapabilities?.cells ?? []).filter(cell => cell.network === 'off' && cell.platform?.os === platform())
          .map(({ id, definitionId, route, target, platform, projection }) => ({ id, definitionId, route, target, platform, projection })),
      };
    case 'project': {
      if (!isAbsolute(hostProject ?? '')) return { status: 'unavailable', reason: 'No project folder is connected to this host.' };
      if (!runtime.detectProjectFacts) return { status: 'unavailable', reason: 'Core does not publish project detection.' };
      const { facts, diagnostics, status } = await runtime.detectProjectFacts({ project: hostProject });
      return { status, facts, diagnostics };
    }
    case 'document':
      if (typeof input.text !== 'string') return { status: 'invalid', reason: 'Choose a Core document.' };
      try {
        const value = JSON.parse(input.text);
        if (input.kind === 'organization') return contracts.validateOrganizationPolicy(value);
        if (input.kind === 'snapshot') return contracts.validateSnapshot(value);
        return { status: 'invalid', reason: 'Choose the type of Core document.' };
      } catch { return { status: 'invalid', reason: 'The document could not be read as JSON.' }; }
    case 'inspect-profile':
      return (await import('./machine-inspection.mjs')).inspectAgainstProfile(input);
    case 'inspect-binding':
      return (await import('./machine-inspection.mjs')).inspectBinding({ ...input, hostProject });
    case 'repair-inspect': {
      if (!isRepairTarget(input)) return { status: 'invalid', reason: 'Choose a published repair and target.' };
      if (!core.inspect) return { status: 'unavailable', reason: 'Core does not publish machine inspection.' };
      const targets = [...new Set(['node', 'npm', input.target])];
      const { status, reason, observation, checks, observations } = await core.inspect({ target: targets, offline: true }, { budgetMs: 5000 });
      return { status, reason, observation, targets, checks, observations };
    }
    case 'repair':
      return withPreparedRepair(input, ({ status, review, reason, code, problems }, guidance) => ({ status, review, reason, code, problems, guidance }));
    default:
      return { status: 'invalid', reason: 'Choose a diagnostic operation.' };
  }
}
