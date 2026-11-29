import assert from 'node:assert/strict';
import { test } from 'node:test';
import { permittedPublicGit } from '../service/public-git.mjs';

test('public source requests use only service-owned HTTPS origins', () => {
  for (const host of ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org']) {
    assert.equal(permittedPublicGit('https://' + host + '/group/project.git'), true);
  }
  for (const url of ['http://github.com/group/repo', 'https://example.test/repo', 'https://github.com:8443/repo',
    'https://user:pass@github.com/group/repo', 'https://github.com/group/repo?credential=test', 'invalid']) {
    assert.equal(permittedPublicGit(url), false);
  }
});
