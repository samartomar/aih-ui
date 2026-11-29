export async function setupRequest(action, body, signal) {
  const response = await fetch('/api/approved-setup', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, action }), signal,
  });
  return response.json();
}

export function setupMessage(result) {
  return result.reason ?? result.message ?? result.diagnostics?.[0]?.message ?? result.problems?.[0]?.message ?? result.status;
}

export async function fileBytes(file, limit) {
  if (file.size > limit) throw Error('This document exceeds the allowed size.');
  const data = new Uint8Array(await file.arrayBuffer());
  if (typeof data.toBase64 === 'function') return data.toBase64();
  let text = '';
  for (const byte of data) text += String.fromCharCode(byte);
  return btoa(text);
}
