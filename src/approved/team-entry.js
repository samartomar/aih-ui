import { action, downloadJson, facts, field, fileField, hint, input, node, section } from './dom.js';

const format = 'aih-team-invitation/1';
const roles = { admin: 'Enterprise Admin', enterprise: 'Enterprise User' };

async function request(name, body, signal) {
  const response = await fetch('/api/team-entry/' + name, body === undefined ? { signal, cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const value = await response.json();
  if (!response.ok) throw new Error(value.reason ?? 'Team entry is unavailable on this host.');
  return value;
}

const invitationFacts = invitation => facts([['Organization', invitation.organization], ['Role', roles[invitation.role]],
  ['Organization repository', invitation.destination.repository + ' · ' + invitation.destination.baseBranch],
  ['Invited GitHub account', invitation.login ?? 'Any account with repository access'], ['Invited by', invitation.invitedBy], ['Expires', invitation.expires]]);

// The one-time code stays in this view. It is never placed in an address, the draft or browser storage.
export function teamEntry(api) {
  const panel = section('Team access');
  const status = hint('');
  status.setAttribute('role', 'status');
  const body = node('div', null, 'ix-stack');
  panel.append(body, status);
  panel.hidden = true;
  const run = task => async event => {
    const button = event?.currentTarget;
    if (button) button.disabled = true;
    status.textContent = '';
    try { await task(); } catch (error) { if (!api.signal.aborted) status.textContent = error.message; } finally { if (button) button.disabled = false; }
  };
  const enter = role => {
    const [prefix, current, ...step] = location.hash.slice(1).split('/');
    if (current !== role) location.hash = [prefix, role, role === 'admin' ? 'org' : 'start'].join('/');
    else location.hash = [prefix, current, ...step].join('/');
    location.reload();
  };

  function invitationEntry() {
    const code = input('', () => { review.replaceChildren(); });
    code.autocomplete = 'off';
    code.spellcheck = false;
    code.type = 'password';
    const review = node('div', null, 'ix-stack');
    const inspect = async value => {
      const { invitation } = await request('inspect', { code: value }, api.signal);
      if (api.signal.aborted) return;
      review.replaceChildren(invitationFacts(invitation), hint('GitHub verifies the account and repository access configured on this host before you enter.'),
        action('Enter ' + invitation.organization + ' as ' + roles[invitation.role], run(async () => {
          await request('accept', { code: value, confirmed: true }, api.signal);
          code.value = '';
          enter(invitation.role);
        }), true));
    };
    const details = node('details');
    details.append(node('summary', 'Use a team invitation'), field('One-time invitation code', code),
      action('Read invitation', run(() => inspect(code.value.trim()))),
      fileField('Open an invitation file', '.json,application/json', file, message => { status.textContent = message; }), review);
    async function file(value) {
      if (value.size > 4096) throw new Error('Choose a Workbench team invitation.');
      const opened = JSON.parse(await value.text());
      if (opened?.format !== format || typeof opened.code !== 'string') throw new Error('Choose a Workbench team invitation.');
      await inspect(opened.code);
    }
    return details;
  }

  function inviteForm(state) {
    const role = node('select');
    for (const [id, name] of Object.entries(roles)) role.append(new Option(name, id));
    role.value = 'enterprise';
    const login = input('', () => {});
    const result = node('div', null, 'ix-stack');
    const create = action('Create one-use invitation', run(async () => {
      const organization = api.draft.organization?.trim() || api.published?.selection.organization;
      if (!organization) throw new Error('Name the organization before inviting a team member.');
      const { invitation, code } = await request('invite', { organization, role: role.value, ...(login.value.trim() && { login: login.value.trim() }) }, api.signal);
      const shown = node('output', code);
      result.replaceChildren(invitationFacts(invitation), hint('This code is shown once. Give it to the person you invited.'), field('One-time invitation code', shown),
        action('Download invitation', () => downloadJson('workbench-invitation.json', { format, organization: invitation.organization, role: invitation.role,
          repository: invitation.destination.repository, expires: invitation.expires, code })));
    }));
    const details = node('details');
    details.append(node('summary', 'Invite a team member'), field('Invited role', role), field('GitHub account (optional)', login), create, result,
      hint('An invitation grants no repository access. ' + state.destination.repository + ' still decides what the invited account can do.'));
    return details;
  }

  function show(state) {
    panel.hidden = state.status === 'personal';
    if (panel.hidden) return;
    if (state.status === 'signed-out') {
      body.replaceChildren(facts([['Team workspace', 'Signed out']]), hint('Team data on this host stays closed until GitHub verifies access again.'),
        action('Sign in with the configured GitHub account', run(async () => {
          const { role } = await request('sign-in', { role: api.role === 'admin' ? 'admin' : 'enterprise' }, api.signal);
          enter(role);
        }), true), invitationEntry());
      return;
    }
    body.replaceChildren(facts([['Organization', api.published?.selection.organization ?? (api.draft.organization || 'Not named yet')], ['Role', roles[state.role ?? api.role]],
      ['GitHub account', state.identity.login], ['Organization repository', state.destination.repository],
      ['Entered with', state.entry === 'session' ? 'Verified session' : 'Account configured on this host']]),
    action('Sign out of this team', run(async () => {
      await request('sign-out', {}, api.signal);
      location.reload();
    })), ...(api.role === 'admin' && state.canInvite ? [inviteForm(state)] : []), invitationEntry());
  }
  request('state', undefined, api.signal).then(show).catch(error => {
    if (api.signal.aborted) return;
    panel.hidden = false;
    body.replaceChildren(hint(error.message), invitationEntry());
  });
  return panel;
}
