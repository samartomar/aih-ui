import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const [origin, fixturePath] = process.argv.slice(2);
if (!origin) throw new Error('Supply the URL of an isolated Workbench preview.');
const fixture = fixturePath ? JSON.parse(await readFile(fixturePath, 'utf8')) : undefined;
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 }, reducedMotion: 'reduce' });
  await page.goto(new URL('/#intake/individual/clients', origin).href);
  const filter = page.getByRole('combobox', { name: 'Tool registry' });
  await page.getByRole('checkbox', { name: 'Claude Code', exact: true }).waitFor();
  await filter.selectOption('ide');
  await page.getByRole('checkbox', { name: 'Cursor', exact: true }).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: 'Claude Code', exact: true }).count(), 0);
  await filter.selectOption('cli');
  await page.getByRole('combobox', { name: 'Select a tool alias' }).selectOption('claude');
  await page.getByRole('checkbox', { name: 'Codex CLI', exact: true }).check();
  assert.equal(await page.getByRole('checkbox', { name: 'Claude Code', exact: true }).isChecked(), true);
  await page.getByRole('link', { name: 'Catalog and your files', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Search Catalog' });
  await search.fill('duplicate-resolver');
  const item = page.getByRole('checkbox', { name: 'aih-duplicate-resolver', exact: true });
  await item.check();
  const inspect = page.getByRole('button', { name: 'Inspect', exact: true });
  await inspect.focus();
  await page.getByRole('heading', { name: 'aih-duplicate-resolver', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Return to Catalog results' }).click();
  assert.equal(await inspect.evaluate(element => document.activeElement === element), true);
  await page.getByRole('link', { name: 'Guides and Tool Setup', exact: true }).click();
  await page.goBack();
  assert.equal(await search.inputValue(), 'duplicate-resolver');
  assert.equal(await item.isChecked(), true);

  await page.getByRole('link', { name: 'Saved setup files', exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name: 'Export setup', exact: true }).click(),
  ]);
  const contents = await readFile(await download.path());
  const draft = JSON.parse(contents);
  assert.deepEqual(draft.clients, ['claude-code', 'codex']);
  assert.equal(draft.items.length, 1);
  await page.getByRole('button', { name: 'Reset draft', exact: true }).click();
  await page.getByLabel('Open a saved setup', { exact: true }).setInputFiles({
    name: 'saved-setup.json', mimeType: 'application/json', buffer: contents,
  });
  await page.getByRole('link', { name: 'CLI targets', exact: true }).click();
  for (const name of ['Claude Code', 'Codex CLI']) {
    assert.equal(await page.getByRole('checkbox', { name, exact: true }).isChecked(), true);
  }
  console.log('Two canonical client choices and the exact Catalog selection survive navigation and export/reopen.');

  await page.getByRole('link', { name: 'Profiles', exact: true }).click();
  await page.getByRole('combobox', { name: 'Start Profile from' }).selectOption('blank');
  await page.getByRole('button', { name: 'Create Profile', exact: true }).click();
  await page.getByLabel('Profile name', { exact: true }).fill('Setup fixture Profile');
  await page.getByLabel('First task', { exact: true }).fill('Review requirements');
  await page.getByRole('checkbox', { name: 'Codex CLI', exact: true }).check();
  await page.getByRole('searchbox', { name: 'Search Profile Catalog choices' }).fill('brainstorming');
  await page.getByRole('checkbox', { name: 'brainstorming · Superpowers', exact: true }).check();
  await page.getByLabel('Add a companion file').setInputFiles({ name: 'review.md', mimeType: 'text/markdown', buffer: Buffer.from('# Review\n') });
  await page.getByRole('button', { name: 'Save Profile', exact: true }).click();
  await page.getByRole('button', { name: 'Use this Profile', exact: true }).click();
  await page.getByRole('link', { name: 'Starting point', exact: true }).click();
  assert.equal(await page.getByLabel('First task', { exact: true }).inputValue(), 'Review requirements');
  await page.getByText('Guided setup', { exact: true }).click();
  await page.getByLabel('Setup goal', { exact: true }).fill('Add tests for this app');
  if (fixture?.guided) {
    await page.getByLabel('Inspect a folder').setInputFiles(fixture.guided);
    await page.getByText('found in package.json', { exact: true }).first().waitFor();
  }
  await page.reload();
  await page.getByLabel('Setup goal', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Setup goal', { exact: true }).inputValue(), 'Add tests for this app');
  console.log('Profile content, a companion, a first task and guided setup context remain available in the same role.');

  if (fixture?.content) {
    await page.getByRole('link', { name: 'Catalog and your files', exact: true }).click();
    await search.fill('superpowers.skill.brainstorming');
    await page.getByRole('combobox', { name: 'Tool fit', exact: true }).selectOption('claude-code');
    await page.getByRole('checkbox', { name: 'brainstorming', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.getByText('Content SHA-256', { exact: true }).waitFor();
    await page.getByText('Published source', { exact: true }).click();
    assert.match(await page.locator('details[open] pre').last().innerText(), /brainstorming/);
    await page.getByText('Check a Catalog document', { exact: true }).click();
    await page.getByLabel('Open content document bytes').setInputFiles(fixture.content);
    await page.getByText('Valid', { exact: true }).waitFor();
    await page.getByLabel('Content document in the project folder').fill(fixture.contentInProject);
    await page.getByRole('button', { name: 'Read content file' }).click();
    await page.getByText('Valid', { exact: true }).waitFor();
    const valid = JSON.parse(await readFile(fixture.content, 'utf8'));
    for (const [schema, result] of [['urn:example:wrong:1', 'invalid'], ['urn:aihq:catalog:content:99.0.0', 'unsupported-version']]) {
      await page.getByLabel('Open content document bytes').setInputFiles({
        name: 'checked.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...valid, schema })),
      });
      await page.getByText(new RegExp(`Catalog reader result.*${result}`, 'i')).waitFor();
    }
    console.log('Catalog filtered on a complete Claude plan, verified exact publisher text, and distinguished reader outcomes from disk and bytes.');
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    const category = page.getByRole('combobox', { name: 'Category', exact: true });
    await category.selectOption('domain-skills');
    await page.getByRole('combobox', { name: 'Type', exact: true }).selectOption('skill');
    const results = page.locator('.ix-catalog-list .ix-picker-row');
    const selection = results.first().getByRole('checkbox');
    await selection.check();
    for (const index of [0, 1]) {
      await results.nth(index).getByRole('button', { name: /^Pin for comparison:/ }).click();
    }
    const summary = page.getByText('Compare Catalog items (2)', { exact: true });
    const open = () => summary.evaluate(element => element.parentElement.open);
    assert.equal(await open(), false);
    for (const keyboard of [false, true]) {
      await summary.scrollIntoViewIfNeeded();
      if (keyboard) await summary.focus();
      const before = await page.evaluate(() => scrollY);
      const activate = () => keyboard ? summary.press('Enter') : summary.click();
      await activate();
      assert.equal(await open(), true);
      await activate();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await open(), false);
      assert.equal(await page.evaluate(() => scrollY), before);
      assert.equal(await summary.evaluate(element => document.activeElement === element), true);
      assert.equal(await selection.isChecked(), true);
      assert.equal(await category.inputValue(), 'domain-skills');
    }
    console.log('Comparison returned to the same scroll, focus, filter and selection with a pointer and keyboard.');

    await page.setViewportSize({ width: 1160, height: 620 });
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await page.getByRole('combobox', { name: 'Framework', exact: true }).selectOption({ label: 'Superpowers' });
    await search.fill('superpowers.skill');
    const brainstorm = page.getByRole('checkbox', { name: 'brainstorming', exact: true });
    const trigger = page.locator('.ix-picker-row').filter({ has: brainstorm }).getByRole('button', { name: 'Inspect', exact: true });
    const closedLimit = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    await brainstorm.hover();
    await page.getByText('Published source', { exact: true }).waitFor();
    const hoverPosition = await page.evaluate(() => scrollY);
    await page.mouse.move(1, 1);
    await trigger.evaluate((element, limit) => {
      const bounds = element.getBoundingClientRect();
      scrollTo({ top: Math.min(limit, Math.round(scrollY + bounds.top - innerHeight / 3)), behavior: 'instant' });
    }, closedLimit);
    await trigger.focus();
    const position = await page.evaluate(() => scrollY);
    assert.notEqual(hoverPosition, position);
    await trigger.press('Enter');
    await page.getByRole('button', { name: 'Return to Catalog results', exact: true }).click();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.evaluate(() => scrollY), position);
    assert.equal(await trigger.evaluate(element => document.activeElement === element), true);
    await page.setViewportSize({ width: 1200, height: 820 });
    console.log('Explicit Quick Look reopened at the current scroll after a passive hover.');
  }
  if (fixture?.source) {
    await page.getByRole('link', { name: 'Catalog and your files', exact: true }).click();
    await page.getByText('Inspect and record your sources', { exact: true }).click();
    await page.getByRole('combobox', { name: 'Artifact type', exact: true }).selectOption('skill');
    await page.getByLabel('Source link or folder', { exact: true }).fill(fixture.source);
    await page.getByRole('button', { name: 'Classify source' }).click();
    await page.getByText('recognised', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Read source material' }).click();
    await page.getByText('Catalog-discovered items, notices and unrecognized entries', { exact: true }).click();
    await page.getByText(/your-source\.skill\./).waitFor();
    await page.getByRole('button', { name: 'Preview source intake' }).click();
    await page.getByRole('button', { name: 'Add reviewed source to draft' }).click();
    await page.getByRole('button', { name: 'Preview source intake' }).click();
    await page.getByText('This exact source and artifact type are already in the draft.').waitFor();
    console.log('A project-local source shows material identity and discovery, queues explicitly, and rejects an exact duplicate.');
  }
  if (fixture?.workspace) {
    await page.getByRole('link', { name: 'Preview and verify', exact: true }).click();
    await page.getByText('Workspace declaration', { exact: true }).click();
    await page.getByLabel('Open workspace declaration').setInputFiles(fixture.workspace);
    for (const [member, path] of Object.entries(fixture.checkouts)) {
      const section = page.getByRole('button', { name: 'Check checkout for ' + member, exact: true }).locator('..');
      await section.getByLabel('Checkout path within the configured project').fill(path);
      await section.getByRole('button', { name: 'Check checkout for ' + member, exact: true }).click();
      await section.getByText('Matches the declared repository', { exact: true }).waitFor();
      await section.getByRole('button', { name: 'Bind this checkout', exact: true }).click();
      await section.getByRole('button', { name: 'Verify saved bindings', exact: true }).waitFor();
    }
    await page.reload();
    await page.getByText('Workspace declaration', { exact: true }).click();
    await page.getByRole('button', { name: 'Verify saved bindings', exact: true }).first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Verify saved bindings', exact: true }).count(), Object.keys(fixture.checkouts).length);
    console.log('Workspace declaration matched and retained bindings for distinct real checkouts.');
  }
} finally {
  await browser.close();
}
