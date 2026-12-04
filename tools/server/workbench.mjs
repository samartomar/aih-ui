import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.mjs';
import { createApprovedAdapter } from './approved.mjs';
import { createApprovedSetup } from './approved-setup.mjs';
import { createAuthoringAdapter, journalFrictionEvidence } from './authoring.mjs';
import { createBatchAdapter } from './batch.mjs';
import { createCatalogSets } from './catalog-sets.mjs';
import { createTeamEntry } from './team-entry.mjs';
import { pinPluginHome } from './plugin-home-apply.mjs';
import { pluginHomeCodes } from './plugin-home-code.mjs';
import { createEnterpriseGithub } from './enterprise-github.mjs';
import { createPortableProfiles } from './portable-profiles.mjs';
import { createReadinessAdapter } from './readiness.mjs';
import { createReportAdapter } from './report.mjs';
import { SETTINGS_PATH } from './settings.mjs';
import { createStaticServer } from './static.mjs';
import { callServiceAsync } from './service-client.mjs';
import { verifyCatalogInputs } from '../workbench/catalog-verification.mjs';
import { publicMessage } from './public-message.mjs';
import { pageAssets } from './assets.mjs';
import { contractCheckSummary } from './contract-check-summary.mjs';
import { toolInspectionSummary, toolsSummary } from './tools-summary.mjs';

const UI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The ordinary preview and its regression share this composition boundary.
export async function createWorkbench({ consumerDir, runDir, summary, settingsPath, coreState, frameworkFixtureInventories, enterpriseGithubOptions, disposableMachineTrust = false }) {
  const project = process.env.AIH_CONSUMER_PROJECT;
  const entryDirectory = (settingsPath ?? SETTINGS_PATH).replace(/\.json$/, '') + '-team-entry';
  const pinnedHome = pinPluginHome();
  const pluginHome = pinnedHome?.status === 'on' ?
    { ...pinnedHome, codes: pluginHomeCodes(entryDirectory, pinnedHome.path) } : undefined;
  if (pinnedHome?.status === 'off') console.log(pinnedHome.reason);
  // The readiness journal is the friction input for what the person ran here. The readiness adapter is created first because the authoring host's journal provider closes over it
  // and reads it afresh on each improvements check; its child is forked lazily, on the first readiness request.
  const readiness = createReadinessAdapter(consumerDir, { managed: () => enterpriseGithub?.hasDestination === true });
  const enterpriseGithub = createEnterpriseGithub({
    recoveryDirectory: join(dirname(settingsPath ?? SETTINGS_PATH), 'enterprise-github-recovery'),
    ...enterpriseGithubOptions,
  });
  let teamEntry;
  const catalogSets = await createCatalogSets({ packages: summary?.packages ?? [],
    service: (request, env) => callServiceAsync(consumerDir, request, { env }),
    verify: directory => verifyCatalogInputs({ consumer: consumerDir, directory, versions: Object.fromEntries((summary?.packages ?? []).map(row => [row.name, row.version])) }),
    authority: { managed: enterpriseGithub.hasDestination === true, policyPins: () => enterpriseGithub.publishedPins(),
      // Without a session the configured GitHub account decides, as it does for every other operation.
      role: async request => teamEntry.roleOf(request) ?? ((await enterpriseGithub.access().catch(() => null))?.canPropose ? 'admin' : 'enterprise') },
    build: async inputs => await createApprovedAdapter(consumerDir, { enterpriseGithub, summary, project, inputs, stateDirectory: dirname(settingsPath ?? SETTINGS_PATH),
      role: request => teamEntry?.roleOf(request), home: pluginHome, homeMember: request => teamEntry?.memberNow(request) }) ??
    await createAuthoringAdapter(consumerDir, { coreState, frameworkFixtureInventories, frictionEvidence: await journalFrictionEvidence(consumerDir, () => readiness.records()) }) });
  teamEntry = createTeamEntry({ enterpriseGithub, directory: entryDirectory,
    sharedInvitations: join(dirname(settingsPath ?? SETTINGS_PATH), 'team-invitations') });
  const launchFile = await teamEntry.ready();
  if (launchFile) console.log('Team sign-in asks for the launch code in ' + launchFile);
  if (pluginHome) {
    const codeFile = await pluginHome.codes.file().catch(() => null);
    console.log(codeFile ? 'Codex skill changes in ' + pluginHome.path + ' ask for the review code in ' + codeFile :
      'The host cannot open a private code folder for Codex skill changes.');
  }
  const batch = createBatchAdapter(consumerDir, { managed: () => enterpriseGithub?.hasDestination === true });
  const report = createReportAdapter(consumerDir, { project, role: request => teamEntry.roleOf(request), managed: () => enterpriseGithub?.hasDestination === true, disposableMachineTrust });
  const profiles = createPortableProfiles();
  const approvedSetup = createApprovedSetup(consumerDir, { project, env: () => catalogSets.env() });
  // Started now and answered when done, so the page can show it loading; it never delays the server.
  const contractCheck = callServiceAsync(consumerDir, { op: 'contractCheck' }).then(contractCheckSummary);
  // Asked for when the page first loads and kept for this host's life: a restart reads Core again.
  const once = make => { let answer; return () => (answer ??= make()); };
  const tools = once(() => callServiceAsync(consumerDir, { op: 'tools' }).then(toolsSummary));
  const toolInspection = () => callServiceAsync(consumerDir, { op: 'toolInspection' }).then(toolInspectionSummary);
  const existingApi = createApi({ summary, settingsPath, contractCheck, tools, toolInspection });
  const servedAssets = new Set([...pageAssets(UI_ROOT).map(asset => asset.to), 'summary.json']);
  const server = createStaticServer(runDir, async (request, response, pathname) => {
    try { return await teamEntry.handle(request, response, pathname) || await enterpriseGithub.handle(request, response, pathname) || await batch.handle(request, response, pathname) || await readiness.handle(request, response, pathname) || await report.handle(request, response, pathname) || await profiles(request, response, pathname) || await approvedSetup(request, response, pathname) || await catalogSets.handle(request, response, pathname) || await catalogSets.current().handle(request, response, pathname) || await existingApi(request, response, pathname); }
    catch (error) {
      response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: publicMessage(error, 'The Workbench host could not complete this request.') })); return true;
    }
  }, { assets: servedAssets });
  server.on('close', () => { catalogSets.close(); readiness.close(); batch.close(); report.close(); });
  return { server, catalog: await catalogSets.current().catalog() };
}
