// The few DOM pieces the approved panels use, so their behavior runs without a browser.
class Element extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tag, children: [], attributes: {}, value: '', checked: false, disabled: false, hidden: false, files: [], own: '' });
  }
  get textContent() { return this.own + this.children.map(child => child.textContent).join(' '); }
  set textContent(text) { this.own = String(text ?? ''); this.children = []; }
  append(...nodes) {
    for (const value of nodes) {
      const child = value instanceof Element ? value : Object.assign(new Element('#text'), { own: String(value) });
      child.parent = this;
      this.children.push(child);
      if (this.tag === 'select' && this.children.length === 1) this.value = child.value;
    }
  }
  prepend(...nodes) { const rest = this.children; this.children = []; this.append(...nodes); this.children.push(...rest); }
  replaceChildren(...nodes) { this.children = []; this.own = ''; this.append(...nodes); }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() { document.activeElement = this; }
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  querySelectorAll(tags) { const wanted = tags.split(',').map(tag => tag.trim()); return this.all().filter(element => wanted.includes(element.tag)); }
  querySelector(tag) { return this.querySelectorAll(tag)[0] ?? null; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  set(value) { this.value = value; this.dispatchEvent(new Event('input')); this.dispatchEvent(new Event('change')); }
  tick(value = true) { this.checked = value; this.dispatchEvent(new Event('change')); }
}

export function page() {
  globalThis.document = Object.assign(new EventTarget(), { createElement: tag => new Element(tag), activeElement: null });
  globalThis.Option = class extends Element { constructor(text, value = text) { super('option'); this.own = text; this.value = value; } };
  const controller = new AbortController();
  return { signal: controller.signal, leave: () => controller.abort() };
}

export const button = (root, label) => root.all().find(element => element.tag === 'button' && element.own === label);
export const labelled = (root, text) => root.all().find(element => element.tag === 'label' && element.children.some(child => child.own.startsWith(text)))
  ?.all().find(element => ['input', 'select', 'textarea'].includes(element.tag));
export const settle = () => new Promise(done => setTimeout(done, 5));
