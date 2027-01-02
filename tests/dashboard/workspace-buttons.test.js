'use strict';

const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.attributes = {};
    this.handlers = {};
    this.children = [];
    this.className = '';
    this.disabled = false;
    this.hidden = false;
    this.value = '';
    this.focused = false;
  }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key] ?? null; }
  addEventListener(key, handler) { this.handlers[key] = handler; }
  append(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  focus() { this.focused = true; }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      if (child instanceof FakeNode) {
        const hit = child.find(predicate);
        if (hit) return hit;
      }
    }
    return null;
  }
  get textContent() {
    return this.children.map(child => child instanceof FakeNode ? child.textContent : String(child ?? '')).join(' ');
  }
}

async function loadUiModule() {
  const source = await readFile(path.join(__dirname, '../../scripts/dashboard/workspace-ui.js'));
  return import('data:text/javascript;base64,' + source.toString('base64'));
}

test('createSetup includes mode switcher buttons between greenfield and existing', async () => {
  const { createSetup } = await loadUiModule();
  global.document = { createElement: tag => new FakeNode(tag) };
  const switched = [];
  const view = createSetup('greenfield', [], {
    onCreate: () => {},
    onHome: () => {},
    onResume: () => {},
    onSwitchMode: mode => switched.push(mode),
  });

  const existingBtn = view.find(node => node.tag === 'button' && node.textContent.trim() === 'Proyecto existente');
  const greenfieldBtn = view.find(node => node.tag === 'button' && node.textContent.trim() === 'Empezar desde cero');
  assert.ok(existingBtn, 'Setup should have a button to switch to Proyecto existente');
  assert.ok(greenfieldBtn, 'Setup should have a button for Empezar desde cero');
  assert.equal(greenfieldBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(existingBtn.getAttribute('aria-pressed'), 'false');

  existingBtn.handlers.click();
  assert.deepEqual(switched, ['existing']);
});

test('app.js wires #new-project to showSetup instead of showHome and handles #chat-toggle feedback', async () => {
  const appSource = await readFile(path.join(__dirname, '../../scripts/dashboard/app.js'), 'utf8');
  const htmlSource = await readFile(path.join(__dirname, '../../scripts/dashboard/index.html'), 'utf8');

  assert.match(appSource, /byId\('new-project'\)\.addEventListener\('click',\s*\(\)\s*=>\s*showSetup\('greenfield'\)\)/);
  assert.doesNotMatch(htmlSource, /id="chat-toggle"[^>]*\sdisabled(?=[\s>])/, 'Chat button should not be hard-disabled in HTML without feedback');
  assert.match(appSource, /Abre o crea un proyecto/, 'Clicking Chat without an active conversation should show a clear notice');
  assert.match(htmlSource, /id="chat-files"/, 'Chat form should allow attaching files/images');
  assert.match(htmlSource, /href="\/catalog"/, 'Topbar should provide a direct link to the ECC catalog');
});
