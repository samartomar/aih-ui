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

const configuredLabel = trust => trust?.source === 'configured'
  ? 'the signer list configured for this Workbench' : 'the default Scan publisher list';

/** Rows that keep validity, identity, configured trust and signing times apart. */
export function verificationRows(evidence) {
  const verification = evidence.verification;
  if (!verification) return [];
  const signer = verification.signer;
  const valid = verification.verified === true;
  const rows = [
    ['Signature validity', valid ? 'Valid · the signature verifies for these exact summary bytes'
      : verification.status === 'unavailable' ? 'Unavailable · ' + (verification.reason ?? 'no signature bundle')
      : 'Not valid · ' + (verification.reason ?? verification.status ?? 'unverified')],
  ];
  if (valid && signer) {
    const identity = [signer.issuer, signer.subject].filter(Boolean).join(' · ');
    rows.push(['Signer identity', identity || 'The certificate carries no issuer or subject.']);
    rows.push(['Configured signer trust', verification.withdrawn ? 'Not trusted · the publisher withdrew this assessment'
      : signer.trusted === true ? 'Trusted · matches ' + configuredLabel(verification.trust) + (signer.identity ? ' as ' + signer.identity : '')
      : 'Not trusted · this signer is not in ' + configuredLabel(verification.trust) + '. The signature is still valid.']);
  }
  return rows;
}
