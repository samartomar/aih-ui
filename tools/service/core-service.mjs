/**
 * Backend worker for the Policy Workbench preview: the operation dispatcher.
 *
 * This directory is COPIED INTO the throwaway consumer that tools/preview.mjs
 * creates, and is run from there. Every package import in these modules is a
 * bare specifier resolved through that consumer's installed packages: no
 * `npm link`, no sibling checkout, no `dist/` deep import, no source fallback.
 * If a name is not a public export of the installed tarball, the worker fails
 * to load - which is the point.
 *
 * Protocol: one JSON request on stdin, one JSON response on stdout.
 *   { "op": "...", ... }  ->  { "ok": true, ... } | { "ok": false, "error": "..." }
 *
 * Where the work actually happens:
 *   core-targets.mjs       Core's supported AI client ids and labels
 *   tools.mjs              the header's tool list (Harness listTools) and its inspection
 *   contract-check.mjs     the start-up contract check
 */
const OPS = {
  async repositoryScan(request) {
    const { repositoryScan } = await import('./repository-scan.mjs');
    return repositoryScan(request);
  },
  async importRepositoryScan(request) {
    const { importRepositoryScan } = await import('./import-repository-scan.mjs');
    return importRepositoryScan(request);
  },
  async scanRetained(request) {
    const { scanRetained } = await import('./scan-retained.mjs');
    return scanRetained(request);
  },
  async scanRetainedMany(request) {
    const { scanRetainedMany } = await import('./scan-retained.mjs');
    return scanRetainedMany(request);
  },
  async scanAdvisoryEndpoint() {
    const { scanAdvisoryEndpoint } = await import('./scan-advisories.mjs');
    return scanAdvisoryEndpoint();
  },
  async scanAdvisories(request) {
    const { scanAdvisories } = await import('./scan-advisories.mjs');
    return scanAdvisories(request);
  },
  async scanCoverage(request) {
    const { scanCoverage } = await import('./scan-coverage.mjs');
    return scanCoverage(request);
  },
  async selfScanMatch(request) {
    const { selfScanMatch } = await import('./self-scan-match.mjs');
    return selfScanMatch(request);
  },
  async sourceAssociation(request) {
    const { sourceAssociation } = await import('./source-association.mjs');
    return sourceAssociation(request);
  },
  async approvedCatalog() {
    const { approvedCatalog } = await import('./approved-source.mjs');
    return approvedCatalog();
  },
  async approvedSetup(request) {
    const { approvedSetup } = await import('./approved-setup.mjs');
    return approvedSetup(request);
  },
  async approvedAssessments(request) {
    const { approvedAssessments } = await import('./approved-source.mjs');
    return approvedAssessments(request);
  },
  async policyEvidence(request) {
    const { policyEvidence } = await import('./input-identities.mjs');
    return policyEvidence(request);
  },
  async inputIdentities() {
    const { inputIdentities } = await import('./input-identities.mjs');
    return inputIdentities();
  },
  async contractMatrix(request) {
    const { contractMatrix } = await import('./input-identities.mjs');
    return contractMatrix(request);
  },
  async approvedEvidence(request) {
    const { approvedEvidence } = await import('./approved-source.mjs');
    return approvedEvidence(request);
  },
  /** Loaded only when asked for, so a Core that predates the export fails this one operation and says so. */
  async coreTargets() {
    const { coreTargets } = await import("./core-targets.mjs");
    return coreTargets();
  },
  /** The header's tool list: Harness listTools with each unobserved tool's refusal, or why Core does not publish it. */
  async tools() {
    const { tools } = await import("./tools.mjs");
    return tools();
  },
  /** Each tool's existence/run state from Core's offline inspection. */
  async toolInspection() {
    const { toolInspection } = await import("./tools.mjs");
    return toolInspection();
  },
  async machineReview(request) {
    const { machineReview } = await import('./machine-review.mjs');
    return machineReview(request);
  },
  /** The administrator's removal review of installed authored changes; nothing it prepares outlives this process. */
  async removalReview(request) {
    const { removalReview } = await import('./removal-review.mjs');
    return removalReview(request);
  },
  async approvedDiagnostics(request) {
    const { approvedDiagnostics } = await import('./approved-diagnostics.mjs');
    return approvedDiagnostics(request);
  },
  /** The start-up contract check: Core's checkContracts over the installed declarations, or why it cannot run. */
  async contractCheck() {
    const { contractCheck } = await import("./contract-check.mjs");
    return contractCheck();
  },
};

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let request;
  try {
    request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: `malformed request: ${error.message}` }));
    return;
  }
  const operation = Object.hasOwn(OPS, request.op) ? OPS[request.op] : undefined;
  if (operation === undefined) {
    process.stdout.write(JSON.stringify({ ok: false, error: `unknown op: ${String(request.op)}` }));
    return;
  }
  try {
    const { hostCatalog, ...input } = request;
    const { setHostCatalog } = await import('./catalog-snapshot.mjs');
    setHostCatalog(hostCatalog);
    const value = await operation(input);
    process.stdout.write(JSON.stringify({ ok: true, ...value }));
  } catch (error) {
    // Report the failure; never substitute a success or a generated stand-in.
    process.stdout.write(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
  }
}

await main();
