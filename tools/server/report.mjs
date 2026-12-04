// V9 report rendering for the report page. The page posts a saved snapshot document; the host validates
// it with the installed Core and renders it with the Workbench's own renderer. This adapter also
// handles diagnostics and checks the format of supplied native verification results.
import { captureSnapshot, coreCommandHelp, loadReportRenderer, projectReportClaims, renderSnapshotText, SNAPSHOT_MAX_BYTES } from '../report/core-report.mjs';
import { createHash } from 'node:crypto';
import { createMachineTrust } from './machine-trust.mjs';
import { loadPublic } from '../workbench/local-packages.mjs';
import { publicMessage } from './public-message.mjs';
import { callServiceAsync } from './service-client.mjs';

const ROUTE = '/api/report-render';
const CAPTURE = '/api/report-capture';
const CLAIMS = '/api/report-claims';
const DIAGNOSTICS = '/api/report-diagnostics';
const MACHINE = '/api/machine-trust';
const NATIVE_DEFINITIONS = '/api/native-verification-definitions';
const NATIVE_RESULT = '/api/native-verification-result';
const NATIVE_REQUEST_FORMAT = 'urn:aihq:core:native-verification-request:0.1.0';
const NATIVE_RESULT_FORMAT = 'urn:aihq:core:native-verification-result:0.1.0';
const opusRequest = { schema: NATIVE_REQUEST_FORMAT, client: 'claude-code', model: 'claude-opus-5-5' };
const ROUTES = new Set([ROUTE, CAPTURE, CLAIMS, DIAGNOSTICS, MACHINE, NATIVE_DEFINITIONS, NATIVE_RESULT]);
const MODES = new Set(['report', 'demo']);
const OVERAGE = 64 * 1024;
// A machine-trust request carries a few fields and one bounded public certificate bundle.
const MACHINE_MAX_BYTES = 512 * 1024;

export function createReportAdapter(consumerDir, { project, managed, role, disposableMachineTrust } = {}) {
  let renderer = null;
  const machine = createMachineTrust({ consumer: consumerDir, managed, disposableMachineTrust });
  const reply = (response, code, payload) => response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    .end(JSON.stringify(payload));
  const refuse = (response, code, reason, message) => reply(response, code, { status: 'error', diagnostics: [{ code: reason, message }] });
  // Nothing past the cap is buffered. A body up to OVERAGE past it is drained so the client can read the 413;
  // beyond that (or a declared length beyond it) reading stops and the connection is closed after the 413.
  async function readText(request, limit, strictUtf8) {
    if (Number(request.headers['content-length']) > limit + OVERAGE) return { tooLarge: true, close: true };
    const chunks = []; let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit + OVERAGE) return { tooLarge: true, close: true };
      if (size <= limit) chunks.push(chunk);
    }
    if (size > limit) return { tooLarge: true };
    const body = Buffer.concat(chunks);
    return { text: strictUtf8 ? new TextDecoder('utf-8', { fatal: true }).decode(body) : body.toString('utf8'),
      ...(strictUtf8 && { sha256: createHash('sha256').update(body).digest('hex') }) };
  }

  return {
    close: machine.close,
    async handle(request, response, pathname) {
      if (!ROUTES.has(pathname)) return false;
      if (request.method !== 'POST') { refuse(response, 405, 'METHOD_NOT_ALLOWED', `${pathname} accepts POST only.`); return true; }
      const origin = `http://${request.headers.host}`, port = request.socket.localPort;
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host) || request.headers['sec-fetch-site'] === 'cross-site'
        || request.headers.origin !== origin) { refuse(response, 403, 'FORBIDDEN', 'Same-origin report request required.'); return true; }
      if (!/^application\/json\s*(;|$)/i.test(request.headers['content-type'] ?? '')) { refuse(response, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.'); return true; }
      const mode = new URL(request.url, 'http://127.0.0.1').searchParams.get('mode') ?? 'report';
      if (!MODES.has(mode)) { refuse(response, 400, 'INVALID_REQUEST', 'mode must be report or demo.'); return true; }
      const limit = pathname === NATIVE_DEFINITIONS ? 1024 : pathname === MACHINE ? MACHINE_MAX_BYTES : SNAPSHOT_MAX_BYTES;
      const read = await readText(request, limit, pathname === NATIVE_RESULT).catch(() => undefined);
      if (read === undefined) { refuse(response, 400, 'INVALID_REQUEST', 'The request body could not be read.'); return true; }
      if (read.tooLarge) {
        if (read.close) { response.setHeader('connection', 'close'); response.on('finish', () => request.destroy()); }
        const subject = { [MACHINE]: 'A machine trust request', [NATIVE_DEFINITIONS]: 'A definition request',
          [NATIVE_RESULT]: 'A native verification result' }[pathname] ?? 'A snapshot';
        refuse(response, 413, 'PAYLOAD_TOO_LARGE', `${subject} is at most ${limit} bytes.`); return true;
      }
      let { text } = read;
      if (pathname === NATIVE_DEFINITIONS) {
        if (text.trim() !== '{}') {
          refuse(response, 400, 'INVALID_REQUEST', 'Use the Workbench definition list.');
          return true;
        }
        try {
          const { api, version } = await loadPublic(consumerDir, '@aihq/core', './harness');
          const acceptsModel = await loadPublic(consumerDir, '@aihq/core', './contracts').then(({ api }) =>
            Boolean(api.schemas?.[NATIVE_REQUEST_FORMAT]?.schema?.properties?.model) &&
            api.validateFormat?.(opusRequest)?.status === 'ok').catch(() => false);
          const definitions = api.nativeClientDefinitions.map(({ id, client, state, platform, clientVersions, isolation, authenticationMode }) =>
            ({ id, client, state, platform, clientVersions, isolationMechanism: isolation?.mechanism,
              ...(authenticationMode === 'signed-in-profile' && { authenticationMode }),
              ...(acceptsModel && client === opusRequest.client && { modelOption: opusRequest.model }) }));
          reply(response, 200, { status: 'ok', version, definitions });
        } catch {
          refuse(response, 502, 'NATIVE_DEFINITIONS_UNAVAILABLE', 'The installed Core does not publish native verification definitions.');
        }
        return true;
      }
      if (pathname === NATIVE_RESULT) {
        let result;
        try { result = JSON.parse(text); }
        catch { refuse(response, 400, 'INVALID_REQUEST', 'Choose the native verification JSON result from Core.'); return true; }
        if (result?.schema !== NATIVE_RESULT_FORMAT) {
          refuse(response, 422, 'SCHEMA_UNSUPPORTED', 'Choose a Core native verification result in the 0.1.0 format.');
          return true;
        }
        try {
          const { api } = await loadPublic(consumerDir, '@aihq/core', './contracts');
          if (!api.schemas?.[NATIVE_RESULT_FORMAT] || typeof api.validateFormat !== 'function') throw new Error();
          if (api.validateFormat(result).status !== 'ok') {
            refuse(response, 422, 'INPUT_INVALID', 'Core rejected the contents of the native verification result.');
            return true;
          }
          reply(response, 200, { status: 'ok', result, sha256: read.sha256 });
        } catch {
          refuse(response, 502, 'NATIVE_READER_UNAVAILABLE', 'The installed Core cannot read this native verification format.');
        }
        return true;
      }
      if (pathname === CLAIMS) {
        try {
          const claims = await projectReportClaims(consumerDir, text);
          reply(response, claims.status === 'ok' ? 200 : 422, claims);
        } catch { refuse(response, 502, 'CLAIMS_UNAVAILABLE', 'Core could not project the supplied claims.'); }
        return true;
      }
      if (pathname === MACHINE) {
        let input;
        try { input = JSON.parse(text); }
        catch { refuse(response, 400, 'INVALID_REQUEST', 'Choose a valid machine trust request.'); return true; }
        reply(response, 200, await machine.run(input, request.headers['x-aih-client'], role?.(request)));
        return true;
      }
      if (pathname === DIAGNOSTICS) {
        let input;
        try { input = JSON.parse(text); }
        catch { refuse(response, 400, 'INVALID_REQUEST', 'Choose a valid diagnostics request.'); return true; }
        try {
          const currentRole = role?.(request);
          const canApply = machine.canApply(currentRole);
          if (input?.action === 'repair' && canApply) {
            reply(response, 200, await machine.run({ ...input, action: 'prepare-repair' }, request.headers['x-aih-client'], currentRole));
            return true;
          }
          const result = input?.action === 'help' ? await coreCommandHelp(consumerDir, input.command) :
            await callServiceAsync(consumerDir, { op: 'approvedDiagnostics', input, hostProject: project });
          if (input?.action === 'definitions' && canApply && result.status === 'ok') result.disposableMachineTrust = true;
          reply(response, result.ok === false ? 502 : 200, result.ok === false ?
            { status: 'failed', reason: 'Core diagnostic operation unavailable.' } : result);
        } catch { refuse(response, 502, 'DIAGNOSTICS_UNAVAILABLE', 'Core could not run this diagnostic operation.'); }
        return true;
      }
      try { renderer ??= await loadReportRenderer(consumerDir); } catch (error) {
        refuse(response, 502, 'REPORT_UNAVAILABLE', publicMessage(error, 'The report data interface is unavailable.')); return true;
      }
      if (pathname === CAPTURE) {
        if (text.trim() !== '{}') { refuse(response, 400, 'INVALID_REQUEST', 'Use the Workbench capture action.'); return true; }
        try { text = await captureSnapshot(consumerDir, renderer); }
        catch { refuse(response, 502, 'CAPTURE_UNAVAILABLE', 'Core could not capture offline diagnostics.'); return true; }
      }
      const result = renderSnapshotText(renderer, text, { mode });
      if (result.status !== 'ok') {
        reply(response, 422, { status: 'error', diagnostics: result.errors.map(message => ({ code: result.code, message })) }); return true;
      }
      reply(response, 200, { status: 'ok', mode, coreVersion: renderer.version, html: result.html,
        json: renderer.data.exportSnapshot(result.snapshot) });
      return true;
    },
  };
}
