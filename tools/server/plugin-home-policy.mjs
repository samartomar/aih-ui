const deny = (reason, diagnostics = []) => ({ status: 'blocked', code: 'AUTHORITY_DENIED', reason, diagnostics });

/** Core's native switch-off is a removal and has no admission report. Check the policy for the exact skill before changing it. */
export async function pluginHomePolicy({ contracts, reader, policy, catalog, common, action }) {
  const organization = JSON.parse(policy.text);
  const source = await catalog();
  const data = source?.planning?.data;
  if (!data?.repository || !data.commit || action.data?.repository !== data.repository || action.data?.commit !== data.commit ||
      !organization.sources?.published?.some(pin => pin.repository === data.repository && pin.commit === data.commit)) {
    return deny('The organization policy must pin the Catalog revision recorded for this plugin.');
  }
  const content = source.planning.contents.find(content => content.framework.id === action.framework);
  const skill = content?.items.find(item => item.id === action.item && item.kind === 'skill');
  const profile = source.planning.profiles.get('codex');
  if (!skill || !profile) return deny('The recorded skill is unavailable in the policy’s Catalog revision.');

  const { scope, target } = common;
  const permit = organization.entries?.some(entry => entry.obligation === 'permitted' && entry.content?.item === action.item &&
    (!entry.content.kind || entry.content.kind === skill.kind) && (!entry.content.framework || entry.content.framework === action.framework) &&
    !entry.content.recipe && (!entry.scopes || entry.scopes.includes(scope)) && (!entry.clients || entry.clients.includes(target.client.id)) &&
    (!entry.repositories || entry.repositories.includes(target.repository)));
  if (!permit) return deny('The organization policy must permit this exact skill for Codex at user scope.');

  const profiles = [profile], contents = source.planning.contents;
  const plan = reader.planInstall([action.item], contents, profiles, { scope, data });
  if (plan?.status !== 'ok' || !plan.plan?.length) return deny('Catalog could not place this skill at user scope for the policy check.');
  const result = await contracts.previewAdmission({ organization, request: {
    ...common, schema: 'urn:aihq:core:plan-request:0.1.0', plan, contents, profiles, files: [],
  } });
  if (result.status !== 'ok' || result.value.admitted !== true) {
    return deny('Core could not admit the skill under the organization policy.', result.value?.denials ?? result.problems);
  }
  const required = result.value.fulfilment?.filter(entry => entry.status === 'unknown' ||
    entry.status === 'fulfilled' && entry.managementIds?.includes(action.item));
  if (action.direction === 'off' && required?.length) {
    return deny('Core could not confirm that switching off this skill would satisfy the organization’s requirements.',
      required.map(entry => ({ ...entry, code: 'AUTHORITY_DENIED', message: 'Organization requirement: ' + entry.entry })));
  }
  return null;
}
