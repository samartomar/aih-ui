// The project's shared instructions are one marked block in a client's own entry file. Core owns the block only.
const limit = 24576;

/** The project entry file a client's published profile names, or null. */
export function instructionsFile(profile) {
  const places = profile?.places?.rule;
  const direct = places?.project?.always;
  if (direct?.merge === 'markdown' && typeof direct.file === 'string' && /^[A-Za-z0-9_-]+\.md$/.test(direct.file)) return direct.file;
  // A client that documents its entry file at user scope reads the same file name at the project root.
  const user = places?.user?.always;
  const name = user?.merge === 'markdown' && typeof user.file === 'string' ? user.file.split('/').at(-1) : '';
  return /^[A-Za-z0-9_-]+\.md$/.test(name) ? name : null;
}

export const instructionsId = file => 'project-instructions-' + file.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export function instructionsProblem(value) {
  return value === null || typeof value !== 'object' || typeof value.text !== 'string' || !value.text.trim() ||
    value.text.length > limit || value.text.includes('\0') || /<!--\s*workbench:(?:begin|end)/i.test(value.text);
}

export function instructionsChange(file) {
  return {
    schema: 'urn:aihq:core:change:0.1.0',
    id: 'workbench-' + instructionsId(file),
    description: 'Place reviewed project instructions in ' + file,
    targets: ['project'],
    inputs: { text: { type: 'string', required: true, maxLength: limit } },
    materials: [], prerequisites: [], checks: [],
    operations: [{
      id: 'block', purpose: 'Keep the reviewed instructions in one marked block', kind: 'text.block', scope: 'project',
      target: { root: 'project', segments: [{ literal: file }] }, blockId: 'workbench-instructions',
      startMarker: '<!-- workbench:begin project-instructions -->', endMarker: '<!-- workbench:end project-instructions -->',
      action: 'set', content: { input: 'text' }, requires: [], checks: [],
    }],
  };
}
