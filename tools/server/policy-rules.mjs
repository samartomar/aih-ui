import { createHash } from 'node:crypto';
import { repositoryIs } from './project-repository.mjs';

const obligations = ['permitted', 'recommended', 'required', 'prohibited'];
const list = (value, check) => Array.isArray(value) && value.length > 0 && value.length <= 32 &&
  value.every(check) && new Set(value).size === value.length;
const clientIs = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const scopeIs = value => value === 'project' || value === 'user';
export const ruleKey = ({ kind, subject, obligation, clients, scopes, repositories }) =>
  JSON.stringify([kind, subject, obligation, clients ?? null, scopes ?? null, repositories ?? null]);
const hashed = value => 'review-rule-' + createHash('sha256').update(value).digest('hex').slice(0, 24);

export const narrowedRule = rule => Boolean(rule.clients || rule.scopes || rule.repositories);

export function checkedRules(value) {
  if (!Array.isArray(value) || value.length > 64 || value.some(rule => !rule || !['framework', 'item', 'kind'].includes(rule.kind) ||
    typeof rule.subject !== 'string' || !rule.subject || rule.subject.length > 300 || rule.subject.includes('\0') ||
    !obligations.includes(rule.obligation) ||
    (rule.clients !== undefined && !list(rule.clients, clientIs)) || (rule.scopes !== undefined && !list(rule.scopes, scopeIs)) ||
    (rule.repositories !== undefined && !list(rule.repositories, repositoryIs))) ||
    new Set(value.map(ruleKey)).size !== value.length) return null;
  return value.map(({ kind, subject, obligation, clients, scopes, repositories }) => ({ kind, subject, obligation,
    ...(clients && { clients }), ...(scopes && { scopes }), ...(repositories && { repositories }) }));
}

// The sole unnarrowed permit or prohibition for a subject keeps the identifier of earlier policies.
export function ruleEntryId(rules, rule) {
  const single = rules.filter(row => row.kind === rule.kind && row.subject === rule.subject).length === 1;
  return hashed(single && !narrowedRule(rule) && ['permitted', 'prohibited'].includes(rule.obligation)
    ? rule.kind + ':' + rule.subject : ruleKey(rule));
}

// Every identifier a rule can have had, whatever other rules its policy held.
export const ruleCandidates = rule => [hashed(rule.kind + ':' + rule.subject), hashed(ruleKey(rule))];

// Core names entries by identifier. Attach each named entry so an author can find the conflicting rules.
export function ruleProblems(problems, document) {
  const entries = new Map((Array.isArray(document?.entries) ? document.entries : []).map(entry => [entry?.id, entry]));
  return (problems ?? []).slice(0, 50).map(({ path, reason, message }) => ({ path, reason, message,
    entries: [...String(message ?? '').matchAll(/`([^`]+)`/g)].flatMap(([, id]) => entries.has(id) ? [entries.get(id)] : [])
      .map(({ id, obligation, scopes, clients, repositories, content, change }) =>
        ({ id, obligation, scopes, clients, repositories, content, change })) }));
}
