// How a saved Scan assessment and its analyzers are described: signature validity, who signed, whether that
// signer is trusted by the configured list, and what each analyzer did, each as its own statement.

const reasons = {
  unavailable: 'Not run · the analyzer is missing or is not the supported release',
  timeout: 'Not run · timed out',
  failed: 'Not run · failed',
  cancelled: 'Not run · cancelled',
};

export function toolOutcome(report) {
  const outcome = report.result ?? report.outcome;
  if (outcome === 'not-run') return reasons[report.reason] ?? 'Not run' + (report.reason ? ' · ' + report.reason : '');
  return outcome;
}

const notRun = report => (report.result ?? report.outcome) === 'not-run';

/**
 * What produced a detector's result, each as Scan recorded it. Scan records the release it requires for an analyzer that
 * did not run, so for that analyzer the version is labelled as expected and never offered as one that was read.
 */
export function producerFacts(report) {
  const mode = { static: 'Static', ai: 'AI' }[report.mode] ?? report.mode;
  const version = report.version && notRun(report) ? 'expected ' + report.version : report.version;
  return [mode, version, report.ai?.provider, report.ai?.via, report.ai?.model,
    report.ai?.client?.name, report.ai?.client?.version, report.ai?.effort].filter(Boolean);
}

/** The coverage of a whole result in words, only when it is not complete. */
export function coverageNote(report) {
  const rows = [...(report.rollups ?? (report.rollup ? [report.rollup] : [])), ...(report.results ?? []).filter(item => item.status === 'assessed')]
    .filter(row => row.coverage && row.coverage !== 'complete');
  if (!rows.length) return null;
  const reasons = [...new Set(rows.map(row => row.reason).filter(Boolean))];
  return 'coverage ' + [...new Set(rows.map(row => row.coverage))].join(', ') + (reasons.length ? ' (' + reasons.join(', ') + ')' : '');
}

/** One sentence for the notes Scan attaches to an item, when an analyzer did not run: a note about what was attempted is not a result. */
export function notRunNotice(tools) {
  const missing = (tools ?? []).filter(notRun);
  if (!missing.length) return null;
  return 'The analyzer rows state what ran, whatever a note above says it attempted: ' + missing.map(tool => tool.tool + ' · ' + toolOutcome(tool)).join('; ') + '.';
}

const configuredLabel = trust => trust?.source === 'configured'
  ? 'the signer list configured for this Workbench' : 'the default Scan publisher list';

/** The operator's trust root, when it replaced Scan's own: which exact file, or why nothing could be checked with it. */
export const trustRootRows = root => !root ? [] : [
  ['Trust root', root.problem ? 'Set by this Workbench’s operator, but nothing could be checked with it: ' + root.problem + '. Scan’s default trust root is not used instead, so nothing is trusted.'
    : 'Set by this Workbench’s operator. It replaces Scan’s default trust root: a signature that is valid here was not checked against the default.'],
  ['Trust root SHA-256', root.sha256 ?? null],
];

/** A name that a signature carries, marked when only the operator's trust root vouches for it: anyone who holds that root can carry any name. */
export const signerName = (name, root) => name && root ? name + ' (under the configured trust root)' : name;

/** Rows that keep validity, identity, configured trust and signing times apart. */
export function verificationRows(evidence) {
  const verification = evidence.verification;
  if (!verification) return [];
  const signer = verification.signer;
  const valid = verification.verified === true;
  const root = verification.trust?.root;
  const rows = [
    ['Signature validity', valid ? 'Valid · the signature verifies for these exact summary bytes'
      : root?.problem ? 'Not checked · ' + root.problem
      : verification.status === 'unavailable' ? 'Unavailable · ' + (verification.reason ?? 'no signature bundle')
      : 'Not valid · ' + (verification.reason ?? verification.status ?? 'unverified')],
    ...trustRootRows(root),
  ];
  if (valid && signer) {
    const identity = [signer.issuer, signer.subject].filter(Boolean).join(' · ');
    rows.push(['Signer identity', signerName(identity, root) || 'The certificate carries no issuer or subject.']);
    rows.push(['Configured signer trust', verification.withdrawn ? 'Not trusted · the publisher withdrew this assessment'
      : verification.withdrawalUnreadable ? 'Not trusted · a configured withdrawal could not be read'
      : signer.trusted === true ? 'Trusted · matches ' + configuredLabel(verification.trust) + (signer.identity ? ' as ' + signer.identity : '') + (root ? ', under the configured trust root' : '')
      : 'Not trusted · this signer is not in ' + configuredLabel(verification.trust) + '. The signature is still valid.']);
  }
  return rows;
}
