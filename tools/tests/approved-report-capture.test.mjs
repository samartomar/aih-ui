import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createReportAdapter } from '../server/report.mjs';

const consumer = process.env.AIH_TEST_REPORT_CONSUMER;
test('capture offline diagnostics and reopen the Core JSON without running checks again', { skip: !consumer }, async t => {
  const adapter = createReportAdapter(consumer);
  const server = createServer(async (req, res) => {
    if (!await adapter.handle(req, res, new URL(req.url, 'http://localhost').pathname)) res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, from = origin) => fetch(origin + path, {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json' }, body,
  });
  const forbidden = await post('/api/report-capture', '{}', 'http://example.invalid');
  assert.equal(forbidden.status, 403);
  const captureResponse = await post('/api/report-capture', '{}');
  assert.equal(captureResponse.status, 200);
  const captured = await captureResponse.json();
  const snapshot = JSON.parse(captured.json);
  assert.equal(snapshot.capture.acquisition, 'newly-acquired');
  assert.ok(snapshot.checks.some(check => check.outcome === 'skipped' && check.reason === 'network-off'));
  assert.match(captured.html, /network-off/i);
  assert.equal(snapshot.evidence.projection, 'redacted');
  const reopenedResponse = await post('/api/report-render', captured.json);
  assert.equal(reopenedResponse.status, 200);
  const reopened = await reopenedResponse.json();
  assert.equal(reopened.json, captured.json);
  assert.equal(reopened.html, captured.html);
  const refused = await post('/api/report-render', '{"schema":"urn:aihq:core:report:99.0.0"}');
  assert.equal(refused.status, 422);
});
