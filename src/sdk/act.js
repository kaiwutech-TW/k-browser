// @ts-check
// Acting on a ref: locate -> move the pointer -> re-check -> press -> release, for every press.
//
// The re-check runs after the pointer has arrived, not before it set off: a page can swap the target, lay a cover
// over it, or move / turn the frame it is in on the first mousemove. It narrows the race, it cannot close it (the
// page can still change between the check and the press). Before every press:
//   1. the node is still connected (stale_ref), its role and name are what the snapshot showed and an optional
//      context text is still around it (target_changed);
//   2. the OOPIF boundaries on the way are measured again: still only translated, and not moved (geometry);
//   3. a hit test at the press point finds the target or a node inside it (shadow trees and slots included),
//      level by level through OOPIFs; anything else is occluded;
//   4. right before the send, synchronously: the frames' stamps are unchanged (stale_ref). What is already known
//      to be stale is never sent.
// Keys typed into a ref are bound to it the same way: before each key, the ref's frame is unchanged and the
// keyboard focus is still in it (not_focused). A wheel over a ref is checked once before its first segment (the
// node may scroll away from under the pointer after that, as it does for a person), each segment is stamp-guarded.
//
// Coordinates (measured in Chrome for Testing 149):
// - A same-process iframe needs nothing: the root session's quads are main-frame viewport coordinates, and its hit
//   test returns the node inside the iframe.
// - An OOPIF's quads are relative to its own viewport. Adding the content box of its iframe element (in the parent's
//   coordinates) is exact under borders, padding, translation and scrolling, and wrong under scale, rotation and CSS
//   zoom. So those are refused (unsupported_transform), detected from the iframe element and its ancestors' computed
//   style plus the content box against the child's viewport size. An axis-aligned box proves nothing on its own
//   (a 90° or 180° rotation keeps it axis-aligned).
// - The root session's hit test over an OOPIF returns the iframe element: the test continues in the child session.
// - DOM.getNodeForLocation takes document coordinates (viewport + that frame's scroll offset), Input takes viewport
//   coordinates.

import { SdkError } from './cdp.js';
import { droppable } from './input.js';
import { clipboardShortcut, parseCombo } from './keys.js';
import { Handle } from './world.js';

/** @typedef {import('./snapshot.js').RefEntry} RefEntry */
/** @typedef {import('./frames.js').Stamp} Stamp */
/** @typedef {import('./input.js').Point} Point */
/** A frame owned by another session than its parent's (an OOPIF), with how to get from its coordinates to the parent's.
 * @typedef {{ stamp: Stamp, parent: Stamp, owner: number, origin: Point, width: number, height: number }} Boundary */
/** @typedef {{ quad: number[], local: Point, main: Point, boundaries: Boundary[], viewport: { width: number, height: number } }} Located */
/** @typedef {{ context?: string, fast?: boolean }} ActOptions */
/** A node inside a ref's node that is pressed in its place, with its own role and name. @typedef {{ backendNodeId: number, role: string, name: string }} Part */
/** @typedef {import('./index.js').Tab} Tab */

const PICK_TRIES = 8;
const STILL_MS = 40; // a little over two frames at 60 Hz
const STILL_TRIES = 12; // about half a second at most
const MOVED_PX = 0.5; // an OOPIF boundary that moved more than this after the pointer arrived: not pressed

/** @param {any} n */
const axRole = (n) => String(n?.role?.value ?? '');
/** @param {any} n */
const axName = (n) => String(n?.name?.value ?? '');

// --- functions run in the isolated world (named, so tests can tell them apart) ---

/** @this {Node} */
function kbConnected() {
  return this.isConnected;
}

/**
 * Is `this` (the hit node) the target or inside it in the composed tree? Up through slots (a slotted node's parent
 * there is its slot), shadow roots (to their hosts, user-agent ones too: a date field's year part) and parents.
 * A slot in a closed shadow tree hides itself from `assignedSlot`, so the target's own slots are also asked what they
 * hold. A hit on a ::before / ::after counts as a hit on the element that generates it: the browser sends the click
 * to that element (a CSSPseudoElement, whose `element` it is).
 * @this {any} @param {Node} target
 */
function kbWithin(target) {
  /** @type {any} */ let n = this && this.nodeType === undefined && this.element ? this.element : this;
  while (n) {
    if (n === target) return true;
    n = n.assignedSlot || n.parentNode || (n.nodeType === 11 ? n.host : null);
  }
  /** @type {any} */ const t = target;
  const slots = t.nodeType === 1 ? [...(t.localName === 'slot' ? [t] : []), ...t.querySelectorAll('slot')] : [];
  for (const s of slots) {
    for (const a of s.assignedNodes({ flatten: true })) if (a === this || a.contains(this)) return true;
  }
  return false;
}

/** Text near the node: its row / list item / option, else its parent. @this {Element} @param {string} text */
function kbContextHas(text) {
  const el = this.nodeType === 1 ? this : this.parentElement;
  const scope = el && (el.closest('tr, [role="row"], li, [role="listitem"], [role="option"], [role="treeitem"], [role="article"]') || el.parentElement || el);
  const norm = (/** @type {string} */ s) => s.replace(/\s+/g, ' ').trim();
  return !!scope && norm(scope.textContent || '').includes(norm(text));
}

/** Why the iframe element (this) is not just translated: transforms, scale, rotate or zoom on it or an ancestor. @this {Element} */
function kbTransformProblems() {
  const pure2d = /^matrix\(1, 0, 0, 1, [-\d.e]+, [-\d.e]+\)$/;
  const pure3d = /^matrix3d\(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, [-\d.e]+, [-\d.e]+, [-\d.e]+, 1\)$/;
  const out = [];
  /** @type {any} */ let el = this;
  while (el) {
    const cs = getComputedStyle(el);
    const label = el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '');
    if (cs.transform && cs.transform !== 'none' && !pure2d.test(cs.transform) && !pure3d.test(cs.transform)) out.push(`${label} transform: ${cs.transform}`);
    if (cs.scale && cs.scale !== 'none') out.push(`${label} scale: ${cs.scale}`);
    if (cs.rotate && cs.rotate !== 'none') out.push(`${label} rotate: ${cs.rotate}`);
    if (cs.zoom && cs.zoom !== '1' && cs.zoom !== 'normal') out.push(`${label} zoom: ${cs.zoom}`);
    const p = el.assignedSlot || el.parentNode;
    el = p && p.nodeType === 11 ? p.host : p && p.nodeType === 1 ? p : null;
  }
  return out;
}

function kbViewport() {
  return [innerWidth, innerHeight];
}

/** Has the node (or something inside it, shadow trees included, closed ones too) got the keyboard focus? @this {Element} */
function kbFocused() {
  if (!document.hasFocus()) return false;
  if (this.matches(':focus, :focus-within')) return true;
  /** @type {any} */ let a = this.ownerDocument.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  for (/** @type {any} */ let n = a; n; n = n.assignedSlot || n.parentNode || (n.nodeType === 11 ? n.host : null)) if (n === this) return true;
  return false;
}

/** @this {any} */
function kbSelectState() {
  if (this.tagName !== 'SELECT') return null;
  return { multiple: this.multiple, selectedIndex: this.selectedIndex, value: this.value,
    options: [...this.options].map((/** @type {any} */ o) => ({ value: o.value, label: o.label, disabled: o.disabled })) };
}

/**
 * Is all of the field's content selected? Text inputs and textareas by their selection offsets. A contenteditable:
 * both ends of the selection inside the field, and what is left outside it is provably nothing:
 *   - text: only collapsible white space (space, tab, newline) under `white-space: normal` or `nowrap`. Anything
 *     else counts, &nbsp;, pre-wrap white space and zero-width characters (soft hyphen, word joiner) included;
 *   - elements: empty ones that show nothing, and at most one <br>, as the field's last leaf (the placeholder that
 *     Chrome's own select-all leaves out). A second <br> is a blank line; an image or a control is content.
 * Rendering is not used to decide: zero width does not mean no content (a blank line's box is 0 wide, 22 px high),
 * and Chrome's innerText and Selection.toString() disagree on blank lines. null when it cannot tell.
 * @this {any}
 */
function kbAllSelected() {
  if (typeof this.value === 'string' && typeof this.selectionStart === 'number') {
    return this.value.length === 0 || (this.selectionStart === 0 && this.selectionEnd === this.value.length);
  }
  if (!this.isContentEditable) return null;
  const root = this.getRootNode();
  const sel = root !== document && root.getSelection ? root.getSelection() : document.getSelection();
  if (!sel || sel.rangeCount !== 1) return false;
  const r = sel.getRangeAt(0);
  const inside = (/** @type {Node} */ n) => n === this || this.contains(n);
  if (!inside(r.startContainer) || !inside(r.endContainer)) return false; // reaches beyond the field
  /** @type {Node[]} */ const leaves = [];
  const walk = (/** @type {Node} */ n) => {
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === 3) leaves.push(c);
      else if (c.nodeType === 1) { if (c.childNodes.length) walk(c); else leaves.push(c); }
    }
  };
  walk(this);
  const REPLACED = /^(img|svg|video|audio|canvas|iframe|object|embed|input|textarea|select|button|hr|math|picture)$/;
  const index = (/** @type {Node} */ n) => Array.prototype.indexOf.call(n.parentNode?.childNodes ?? [], n);
  let outsideBreaks = 0;
  for (let i = 0; i < leaves.length; i++) {
    const n = leaves[i];
    if (n.nodeType === 3) {
      const t = /** @type {Text} */ (n);
      let rest = t.data;
      if (r.intersectsNode(t)) {
        const a = r.startContainer === t ? r.startOffset : 0;
        const b = r.endContainer === t ? r.endOffset : t.data.length;
        rest = t.data.slice(0, a) + t.data.slice(b);
      }
      if (!rest) continue;
      const ws = t.parentElement ? getComputedStyle(t.parentElement).whiteSpace : 'normal';
      if (!/^[ \t\n\r\f]*$/.test(rest) || !/^(normal|nowrap)$/.test(ws)) return false;
    } else {
      const p = /** @type {Node} */ (n.parentNode);
      const covered = r.comparePoint(p, index(n)) === 0 && r.comparePoint(p, index(n) + 1) === 0;
      if (covered) continue;
      const name = /** @type {Element} */ (n).localName;
      if (REPLACED.test(name)) return false;
      if (name === 'br') {
        outsideBreaks += 1;
        if (outsideBreaks > 1 || i !== leaves.length - 1) return false;
      }
    }
  }
  return true;
}

/** @this {any} A field that takes no typing: an <input> / <textarea> readonly or disabled, or an element made
 * contenteditable="false". Keys would go nowhere. */
function kbReadOnly() {
  if (this.localName === 'input' || this.localName === 'textarea') return this.readOnly === true || this.disabled === true;
  return this.hasAttribute('contenteditable') && !this.isContentEditable;
}

/** @this {any} 'date' / 'month' for the fields whose whole value can be typed, another type for the other date and
 * time fields, null for anything else */
function kbDateKind() {
  if (this.localName !== 'input') return null;
  const t = String(this.type);
  return ['date', 'month', 'time', 'datetime-local', 'week'].includes(t) ? t : null;
}

/** @this {any} */
function kbValue() {
  return this.value;
}

/** @this {any} The text a field holds: its value (an <input>, a <textarea>) or what it shows (an editor) */
function kbText() {
  const value = typeof this.value === 'string' && (this.localName === 'input' || this.localName === 'textarea');
  return { value, multiline: this.localName === 'textarea', text: value ? this.value : String(this.innerText ?? this.textContent ?? '') };
}

/** @this {any} */
function kbIsNumber() {
  return this.localName === 'input' && this.type === 'number';
}

/** @this {any} An <input> without selection offsets (number, email): select-all cannot be checked by offsets */
function kbNoSelection() {
  return this.localName === 'input' && this.selectionStart === null;
}

/** @this {any} null when the field is provably empty: no value and no unparsable text left (a number field's value is
 * "" for "-" too, with validity.badInput); else what is left, or "(text it cannot parse)" */
function kbLeftOver() {
  if (this.value !== '') return this.value;
  return this.validity && this.validity.badInput ? '(text it cannot parse)' : null;
}

function kbIsMac() {
  // @ts-ignore userAgentData is not in every lib
  const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  return /mac/i.test(p);
}

// click, dblclick, key and scroll go through it too: a first press that rebuilt the button, a wheel
// segment that navigated, a keydown that took effect before the connection dropped all went in.
// Stops K-Browser makes itself: their code already tells the caller not to go on (the tab is with the user, a dialog
// is open), so it is kept and only the count of what went in is added.
const STOPS = new Set(['handed_off', 'dialog_open']);

/**
 * Run the part of an action that sends input. If it stops after some input already went in (the field or the
 * <select> was replaced by the page, the focus moved), what went in may have taken effect: that is result_unknown,
 * never a plain "not done" an agent would repeat.
 * @template T @param {Tab} tab @param {() => Promise<T>} fn @returns {Promise<T>}
 */
async function sending(tab, fn) {
  const before = tab.input.sent;
  try {
    return await fn();
  } catch (e) {
    const n = tab.input.sent - before;
    if (n === 0 || !(e instanceof SdkError) || e.code === 'result_unknown') throw e;
    const gone = `${n} input event(s) had already gone in, so it may have taken effect: read the page before doing it again`;
    if (STOPS.has(e.code)) {
      e.message += ` (${gone})`;
      throw e;
    }
    throw new SdkError('result_unknown', `${e.message} — but ${gone}`);
  }
}

// --- locating ---

/** @param {Tab} tab @param {string} frameId */
function stampOrGone(tab, frameId) {
  const s = tab.tree.stamp(frameId);
  if (!s) throw new SdkError('stale_ref', `frame ${frameId} is gone or changing process; take a new snapshot`);
  return s;
}

/** The OOPIF boundaries between a frame and the main frame, innermost first, with their offsets and checks.
 * @param {Tab} tab @param {string} frameId @returns {Promise<Boundary[]>} */
async function boundariesOf(tab, frameId) {
  /** @type {Boundary[]} */
  const out = [];
  for (let f = tab.tree.frames.get(frameId); f?.parentId;) {
    const parent = tab.tree.frames.get(f.parentId);
    if (!parent) throw new SdkError('stale_ref', `frame ${f.id} lost its parent; take a new snapshot`);
    if (f.sessionId !== parent.sessionId) out.push(await boundary(tab, stampOrGone(tab, f.id), stampOrGone(tab, parent.id)));
    f = parent;
  }
  return out;
}

/** @param {Tab} tab @param {Stamp} stamp @param {Stamp} parent @returns {Promise<Boundary>} */
async function boundary(tab, stamp, parent) {
  const { client, worlds } = tab;
  const owner = await client.call('DOM.getFrameOwner', { frameId: stamp.frameId }, parent.sessionId)
    .catch((e) => { throw new SdkError('stale_ref', `the iframe element of frame ${stamp.frameId} is gone (${e.message}); take a new snapshot`); });
  const box = await client.call('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, parent.sessionId)
    .catch((e) => { throw new SdkError('not_visible', `the iframe element of frame ${stamp.frameId} has no box (${e.message})`); });
  const c = /** @type {number[]} */ (box.model.content);
  const objectId = await worlds.resolve(parent, owner.backendNodeId);
  let problems;
  try {
    problems = /** @type {string[]} */ (await worlds.callOn(parent, objectId, kbTransformProblems));
  } finally {
    await worlds.release(parent, objectId);
  }
  const [width, height] = /** @type {number[]} */ (await worlds.run(stamp.frameId, kbViewport));
  const axisAligned = Math.abs(c[1] - c[3]) < 0.5 && Math.abs(c[2] - c[4]) < 0.5 && Math.abs(c[5] - c[7]) < 0.5 && Math.abs(c[6] - c[0]) < 0.5
    && c[2] > c[0] && c[7] > c[1];
  if (!axisAligned) problems.push(`its box is not an upright rectangle (${c.map(Math.round).join(',')})`);
  else if (Math.abs(c[2] - c[0] - width) > 1 || Math.abs(c[7] - c[1] - height) > 1) {
    problems.push(`its box is ${Math.round(c[2] - c[0])}x${Math.round(c[7] - c[1])} but its page is ${width}x${height} (scaled)`);
  }
  if (problems.length) {
    throw new SdkError('unsupported_transform', `the target is in a cross-site frame shown scaled, rotated or zoomed (${problems.join('; ')}); `
      + 'K-Browser does not guess click points there');
  }
  return { stamp, parent, owner: owner.backendNodeId, origin: { x: c[0], y: c[1] }, width, height };
}

/** @param {Tab} tab @param {RefEntry} e @returns {Promise<number[]>} the biggest content quad, in its session's viewport */
async function quadOf(tab, e) {
  let r;
  try {
    r = await tab.client.call('DOM.getContentQuads', { backendNodeId: e.backendNodeId }, e.stamp.sessionId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // a node taken out of the document has no box either: say it is gone, not hidden
    if (/compute/i.test(msg) && await connected(tab, e)) throw new SdkError('not_visible', `${describe(e)} has no visible box (${msg})`);
    throw new SdkError('stale_ref', `${describe(e)} is gone (${msg}); take a new snapshot`);
  }
  const quads = /** @type {number[][]} */ (r.quads ?? []).filter((q) => area(q) >= 1);
  if (!quads.length) throw new SdkError('not_visible', `${describe(e)} has no visible box`);
  return quads.reduce((a, b) => (area(b) > area(a) ? b : a));
}

/** Is the node still in its document? false when it cannot be told (gone with its frame). @param {Tab} tab @param {RefEntry} e */
async function connected(tab, e) {
  try {
    const obj = await tab.worlds.resolve(e.stamp, e.backendNodeId);
    try {
      return await tab.worlds.callOn(e.stamp, obj, kbConnected) === true;
    } finally {
      await tab.worlds.release(e.stamp, obj);
    }
  } catch {
    return false;
  }
}

/** @param {Tab} tab */
async function mainViewport(tab) {
  const m = await tab.client.call('Page.getLayoutMetrics', {}, tab.sessionId);
  return { width: m.cssLayoutViewport.clientWidth, height: m.cssLayoutViewport.clientHeight };
}

/** A local point -> main-frame viewport, or null if some frame on the way does not show it.
 * @param {Point} local @param {Boundary[]} boundaries @param {{ width: number, height: number }} viewport */
function toMain(local, boundaries, viewport) {
  let p = local;
  for (const b of boundaries) {
    if (p.x < 0 || p.y < 0 || p.x >= b.width || p.y >= b.height) return null;
    p = { x: p.x + b.origin.x, y: p.y + b.origin.y };
  }
  if (p.x < 0 || p.y < 0 || p.x >= viewport.width || p.y >= viewport.height) return null;
  return p;
}

/** @param {Tab} tab @param {RefEntry} e @returns {Promise<Located | null>} */
async function measure(tab, e) {
  const boundaries = await boundariesOf(tab, e.stamp.frameId);
  const quad = await quadOf(tab, e);
  const viewport = await mainViewport(tab);
  for (let i = 0; i < PICK_TRIES; i++) {
    const local = tab.input.pointIn(quad);
    const main = toMain(local, boundaries, viewport);
    if (main) return { quad, local, main, boundaries, viewport };
  }
  return null;
}

/** Wait briefly while the node's box is still moving (a page scrolling smoothly after typing, an animation), so the point
 * is picked where it will be, not where it was. One that keeps moving is measured anyway: the hit test
 * before the press still refuses a point that something else now covers. @param {Tab} tab @param {RefEntry} e */
async function still(tab, e) {
  let q = await quadOf(tab, e);
  for (let i = 0; i < STILL_TRIES; i++) {
    await tab.input.sleep(STILL_MS);
    const n = await quadOf(tab, e);
    if (n.every((v, k) => Math.abs(v - q[k]) < 1)) return;
    q = n;
  }
}

/** Where to press: a random point inside the node that every frame on the way shows (scrolled into view if needed).
 * @param {Tab} tab @param {RefEntry} e @returns {Promise<Located>} */
export async function locate(tab, e) {
  await still(tab, e);
  const first = await measure(tab, e);
  if (first) return first;
  await tab.client.call('DOM.scrollIntoViewIfNeeded', { backendNodeId: e.backendNodeId }, e.stamp.sessionId)
    .catch((err) => { throw new SdkError('not_visible', `${describe(e)} could not be scrolled into view (${err.message})`); });
  const again = await measure(tab, e);
  if (!again) throw new SdkError('not_visible', `${describe(e)} is outside the visible part of the page even after scrolling it into view`);
  return again;
}

// --- the checks ---

/** @param {RefEntry} e */
function describe(e) {
  return `${e.role} ${JSON.stringify(e.name)}`;
}

/** A synchronous check for right before a send: the ref and every frame on the way are still the same documents.
 * @param {Tab} tab @param {string} ref @param {Boundary[]} [boundaries] @returns {import('./input.js').Guard} */
function guardFor(tab, ref, boundaries = []) {
  return () => {
    tab.entry(ref);
    for (const b of boundaries) {
      if (!tab.tree.same(b.stamp) || !tab.tree.same(b.parent)) throw new SdkError('stale_ref', `ref ${ref}: a frame on the way to it has changed; not sent; take a new snapshot`);
    }
  };
}

/** What is at a point of a session's viewport: { backendNodeId, frameId } or null.
 * @param {Tab} tab @param {string} sessionId @param {Point} p */
async function hitAt(tab, sessionId, p) {
  const m = await tab.client.call('Page.getLayoutMetrics', {}, sessionId);
  const v = m.cssLayoutViewport;
  try {
    // with user-agent shadow trees: a date field's year / month / day parts are nodes of their own (refs), and without
    // it the hit would be the <input> around them, which is not inside the part (measured in Chrome for Testing 149)
    return await tab.client.call('DOM.getNodeForLocation', { x: Math.round(p.x + v.pageX), y: Math.round(p.y + v.pageY), includeUserAgentShadowDOM: true }, sessionId);
  } catch (err) {
    if (err instanceof SdkError && err.code === 'cdp_error') return null; // "No node found at given location"
    throw err;
  }
}

/** What was hit, for the error message: its role and name; when it has no name (a backdrop, an overlay), also its tag,
 * id and class, and a hint, so the caller can tell a leftover menu backdrop from the page really covering the target.
 * @param {Tab} tab @param {string} sessionId @param {any} hit */
async function whatIs(tab, sessionId, hit) {
  if (!hit) return 'nothing (outside the page)';
  /** @type {{ role: string, name: string } | null} */ let ax = null;
  try {
    const r = await tab.client.call('Accessibility.getPartialAXTree', { backendNodeId: hit.backendNodeId, fetchRelatives: false }, sessionId);
    const n = (r.nodes ?? []).find((/** @type {any} */ x) => x.backendDOMNodeId === hit.backendNodeId) ?? r.nodes?.[0];
    if (n && axRole(n)) ax = { role: axRole(n), name: axName(n) };
  } catch { /* fall through */ }
  if (ax?.name) return `${ax.role} ${JSON.stringify(ax.name.slice(0, 80))}`;
  let tag = '';
  try {
    const d = await tab.client.call('DOM.describeNode', { backendNodeId: hit.backendNodeId }, sessionId);
    /** @type {string[]} */ const at = d.node?.attributes ?? [];
    const attr = (/** @type {string} */ k) => { const i = at.indexOf(k); return i >= 0 && i % 2 === 0 ? String(at[i + 1] ?? '').replace(/["<>]/g, '').slice(0, 60) : ''; };
    if (d.node?.localName) tag = `<${d.node.localName}${attr('id') ? ` id="${attr('id')}"` : ''}${attr('class') ? ` class="${attr('class')}"` : ''}>`;
    if (d.node?.pseudoType) {
      const owner = hit.frameId ? await pseudoOwner(tab, hit).catch(() => null) : null;
      return `the ${d.node.localName || `::${d.node.pseudoType}`} of ${owner ?? 'another element'} (CSS-generated content laid over the target: `
        + 'a click there goes to that element, not to the target)';
    }
  } catch { /* fall through */ }
  const what = [ax ? `${ax.role} ""` : '', tag].filter(Boolean).join(' ') || 'another element';
  return `${what} (it has no name: maybe the backdrop of a menu or dialog that is still open; press Escape, or take a new snapshot to see what is on top)`;
}

/** The element that generates a ::before / ::after that was hit, as <tag id class>, or null.
 * @param {Tab} tab @param {{ backendNodeId: number, frameId: string }} hit */
async function pseudoOwner(tab, hit) {
  const stamp = tab.tree.stamp(hit.frameId);
  if (!stamp) return null;
  const obj = await tab.worlds.resolve(stamp, hit.backendNodeId);
  try {
    return /** @type {string | null} */ (await tab.worlds.callOn(stamp, obj, kbDescribeOwner));
  } finally {
    await tab.worlds.release(stamp, obj);
  }
}

/** @this {any} */
function kbDescribeOwner() {
  const el = this && this.element;
  if (!el || el.nodeType !== 1) return null;
  const clean = (/** @type {string} */ v) => String(v).replace(/["<>]/g, '').slice(0, 60);
  return `<${el.localName}${el.id ? ` id="${clean(el.id)}"` : ''}${el.getAttribute('class') ? ` class="${clean(el.getAttribute('class'))}"` : ''}${el.getAttribute('aria-label') ? ` aria-label="${clean(el.getAttribute('aria-label'))}"` : ''}>`;
}

/**
 * Everything that must still hold right before a press (steps 1-3 at the top of this file). Throws; returns nothing.
 * The caller sends with guardFor() for step 4. `part`: a node inside the ref's node (in its user-agent shadow tree,
 * a date field's year part) checked in its place; the context is the ref's, checked once on the ref itself.
 * @param {Tab} tab @param {string} ref @param {Located} loc @param {ActOptions} o @param {Part | null} [part]
 */
export async function verify(tab, ref, loc, o, part = null) {
  const { client, worlds } = tab;
  const e = part ? { ...tab.entry(ref), ...part } : tab.entry(ref);
  guardFor(tab, ref, loc.boundaries)();

  // 2. the frames on the way: measured again now that the pointer is there
  const now = await boundariesOf(tab, e.stamp.frameId);
  for (let i = 0; i < loc.boundaries.length; i++) {
    const was = loc.boundaries[i];
    const is = now[i];
    if (!is || is.stamp.frameId !== was.stamp.frameId || is.owner !== was.owner
      || Math.abs(is.origin.x - was.origin.x) > MOVED_PX || Math.abs(is.origin.y - was.origin.y) > MOVED_PX) {
      throw new SdkError('target_changed', `ref ${ref}: the frame it is in moved after the pointer arrived; not pressed`);
    }
  }
  if (now.length !== loc.boundaries.length) throw new SdkError('stale_ref', `ref ${ref}: the frames on the way to it changed; take a new snapshot`);

  const target = await worlds.resolve(e.stamp, e.backendNodeId);
  /** @type {string | null} */ let hitObject = null;
  try {
    // 1. the node itself
    if (await worlds.callOn(e.stamp, target, kbConnected) !== true) {
      throw new SdkError('stale_ref', `ref ${ref}: the node is no longer in the document; take a new snapshot`);
    }
    const ax = await client.call('Accessibility.getPartialAXTree', { backendNodeId: e.backendNodeId, fetchRelatives: false }, e.stamp.sessionId);
    if (!tab.tree.same(e.stamp)) throw new SdkError('stale_ref', `ref ${ref}: the frame changed during the check; take a new snapshot`);
    const n = (ax.nodes ?? []).find((/** @type {any} */ x) => x.backendDOMNodeId === e.backendNodeId);
    if (!n || axRole(n) !== e.role || axName(n) !== e.name) {
      throw new SdkError('target_changed', `ref ${ref} was ${describe(e)} and is now ${n ? `${axRole(n)} ${JSON.stringify(axName(n))}` : 'not in the accessibility tree'}; not pressed`);
    }
    if (!part && o.context !== undefined && await worlds.callOn(e.stamp, target, kbContextHas, [o.context]) !== true) {
      throw new SdkError('target_changed', `ref ${ref}: ${JSON.stringify(o.context)} is no longer next to ${describe(e)}; not pressed`);
    }

    // 3. hit test, from the main frame down through each OOPIF to the target's frame
    let p = loc.main;
    let sid = tab.sessionId;
    for (const b of [...now].reverse()) {
      const hit = await hitAt(tab, sid, p);
      if (!hit || hit.backendNodeId !== b.owner || hit.frameId !== b.parent.frameId) {
        throw new SdkError('occluded', `${describe(e)} is covered by ${await whatIs(tab, sid, hit)} at (${Math.round(loc.main.x)}, ${Math.round(loc.main.y)}); not pressed`);
      }
      p = { x: p.x - b.origin.x, y: p.y - b.origin.y };
      sid = b.stamp.sessionId;
    }
    const hit = await hitAt(tab, sid, p);
    let inside = !!hit && hit.frameId === e.stamp.frameId && hit.backendNodeId === e.backendNodeId;
    if (!inside && hit && hit.frameId === e.stamp.frameId) {
      hitObject = await worlds.resolve(e.stamp, hit.backendNodeId);
      inside = await worlds.callOn(e.stamp, hitObject, kbWithin, [new Handle(target)]) === true;
    }
    if (!inside) {
      throw new SdkError('occluded', `${describe(e)} is covered by ${await whatIs(tab, sid, hit)} at (${Math.round(loc.main.x)}, ${Math.round(loc.main.y)}); not pressed`);
    }
  } finally {
    await worlds.release(e.stamp, target);
    if (hitObject) await worlds.release(e.stamp, hitObject);
  }
}

/** Throws not_focused unless the ref's node (or something in it) has the keyboard focus. @param {Tab} tab @param {string} ref */
async function assertFocused(tab, ref) {
  const e = tab.entry(ref);
  if (await tab.onNode(ref, kbFocused) !== true) throw new SdkError('not_focused', `${describe(e)} does not have the keyboard focus; nothing more typed`);
}

// focused and still editable, in one call per key (a second round trip per key would slow typing down)
const kbFocusedEditable = `function () { if ((${kbFocused}).call(this) !== true) return false; return (${kbReadOnly}).call(this) ? 'read-only' : true; }`;

/** Before each key of `type`: the field still has the focus, and still takes typing. @param {Tab} tab @param {string} ref */
async function assertTypable(tab, ref) {
  const e = tab.entry(ref);
  const r = await tab.onNode(ref, kbFocusedEditable);
  if (r === 'read-only') throw new SdkError('unsupported', `${describe(e)} became read-only while typing; nothing more typed`);
  if (r !== true) throw new SdkError('not_focused', `${describe(e)} does not have the keyboard focus; nothing more typed`);
}

// --- actions (each holds the tab's input lock for its whole run; whatever it left pressed is released) ---

/** locate -> move -> (check -> press -> release) x clicks. Caller holds the lock.
 * @param {Tab} tab @param {string} ref @param {ActOptions} o @param {number} clicks @param {Part | null} [part] */
async function pointAndPress(tab, ref, o, clicks, part = null) {
  if (!Number.isInteger(clicks) || clicks < 1 || clicks > 3) throw new SdkError('bad_argument', `clickCount must be 1, 2 or 3, not ${clicks}`);
  const fast = !!o.fast;
  const e = part ? { ...tab.entry(ref), ...part } : tab.entry(ref);
  const loc = await locate(tab, e);
  const moves = await tab.input.moveTo(loc.main, { fast, viewport: loc.viewport });
  await tab.input.pause(40, 120, fast);
  const guard = guardFor(tab, ref, loc.boundaries);
  for (let i = 1; i <= clicks; i++) {
    try {
      await verify(tab, ref, loc, o, part);
    } catch (err) {
      if (i > 1 && err instanceof SdkError) err.message += ` (after ${i - 1} of ${clicks} presses)`;
      throw err;
    }
    await tab.input.press(i, { guard });
    await tab.input.pause(40, 90, fast);
    await tab.input.release(i);
    if (i < clicks) await tab.input.pause(60, 110, fast);
  }
  return { ref, role: e.role, name: e.name, frameId: e.stamp.frameId, point: { x: Math.round(loc.main.x), y: Math.round(loc.main.y) },
    moves, crossFrames: loc.boundaries.length };
}

/** @param {Tab} tab @param {string} ref @param {ActOptions & { clickCount?: number }} [o] */
export function click(tab, ref, o = {}) {
  return tab.input.locked(async () => ({ action: 'click', ...await sending(tab, () => pointAndPress(tab, ref, o, o.clickCount ?? 1)) }));
}

/** Two press/release pairs (clickCount 1 then 2), each checked before it is pressed.
 * @param {Tab} tab @param {string} ref @param {ActOptions} [o] */
export function dblclick(tab, ref, o = {}) {
  return tab.input.locked(async () => ({ action: 'dblclick', ...await sending(tab, () => pointAndPress(tab, ref, o, 2)) }));
}

/**
 * Click the field, then type; before every key the field must still have the keyboard focus. `replace: true`
 * selects all of the field's text first with the platform's select-all shortcut (Meta+A on macOS, Control+A
 * elsewhere), so the typing replaces it. `whole: true` puts each line in at once instead of key by key (as an input
 * method commits a phrase; Enter between lines, as typing a line break does): for a long text, and for a URL an
 * editor would link half-way while it is typed.
 * @param {Tab} tab @param {string} ref @param {string} text @param {ActOptions & { replace?: boolean, whole?: boolean }} [o]
 */
export function type(tab, ref, text, o = {}) {
  return tab.input.locked(async () => {
    const fast = !!o.fast;
    if (await tab.onNode(ref, kbReadOnly) === true) {
      throw new SdkError('unsupported', `${describe(tab.entry(ref))} is read-only (readonly or disabled): nothing typed; if a date picker or a button sets it, use that`);
    }
    const kind = await tab.onNode(ref, kbDateKind);
    if (kind === 'date' || kind === 'month') return typeDate(tab, ref, text, kind, o);
    if (kind) {
      throw new SdkError('unsupported', `${describe(tab.entry(ref))} is an <input type=${kind}>: K-Browser types a whole value only into date and month fields; `
        + 'type into its parts instead (the spinbutton refs inside it), one by one; nothing typed');
    }
    const r = await pointAndPress(tab, ref, o, 1);
    // before every key: still focused, and still editable (a page may lock the field after the first character;
    // the rest would go nowhere while the next step, a submit, goes on)
    const check = () => assertTypable(tab, ref);
    const guard = guardFor(tab, ref);
    if (o.replace) await selectAll(tab, ref, fast, check, guard);
    // a number or email field has no caret position to check, and a page that rewrites it on every key can put the
    // caret back at the start (533 became 330 in a React form): its value is read back, and must be the text when
    // the field was empty before typing
    const opaque = await tab.onNode(ref, kbNoSelection) === true;
    const was = opaque ? await tab.onNode(ref, kbValue) : null;
    const typed = await sending(tab, () => tab.input.type(text, { fast, check, guard, whole: o.whole === true }));
    if (opaque) {
      const value = await tab.onNode(ref, kbValue);
      const same = value === text || (await tab.onNode(ref, kbIsNumber) === true && value !== '' && Number(value) === Number(text));
      if (was === '' && !same) {
        throw new SdkError('result_unknown', `typed ${JSON.stringify(text)} into ${describe(tab.entry(ref))}, but its value is ${JSON.stringify(value)} (the page may have moved the caret while it was typed); read it, and type it again with replace`);
      }
      return { action: 'type', ...r, ...typed, fieldValue: value };
    }
    return { action: 'type', ...r, ...typed,
      ...(typed.inserted ? { note: `${typed.inserted} character(s) were inserted as text (Input.insertText), not typed as keys` } : {}) };
  });
}

/**
 * Select all of a focused field's text with the platform's select-all shortcut, and prove it: what is typed next
 * replaces it. A field whose selection cannot be read (number, email) is emptied with Backspace instead.
 * @param {Tab} tab @param {string} ref @param {boolean} fast @param {() => Promise<void>} check @param {() => void} guard
 * @returns {Promise<'selected' | 'emptied'>}
 */
async function selectAll(tab, ref, fast, check, guard) {
  const mac = await tab.onNode(ref, kbIsMac) === true;
  await tab.input.key(mac ? 'Meta+a' : 'Control+a', { fast, check, guard, commands: ['selectAll'] });
  const all = await tab.onNode(ref, kbAllSelected);
  if (all === null && await tab.onNode(ref, kbNoSelection) === true) {
    // a number or email field has no selection offsets to read: clear it with Backspace (what select-all selected
    // goes), then prove it is empty. A partial selection would have left something: then the field has changed
    await sending(tab, () => tab.input.key('Backspace', { fast, check, guard }));
    const left = await tab.onNode(ref, kbLeftOver);
    if (left !== null) {
      throw new SdkError('result_unknown', `${describe(tab.entry(ref))}: select-all and Backspace did not empty the field (it shows ${JSON.stringify(left)}); nothing typed, but the field has changed: read it before trying again`);
    }
    return 'emptied';
  }
  if (all !== true) {
    throw new SdkError('unsupported', `${describe(tab.entry(ref))}: ${all === false ? 'select-all did not select the whole field' : 'cannot tell whether select-all selected the whole field'}; nothing typed`);
  }
  return 'selected';
}

/**
 * Put a whole text into a field at once: click the field (the same checks as any click; it gets the focus), then
 * drop the text on it as a piece of text dragged in from another window (one trusted drop; see Input.drop). For long
 * text, several lines, and URLs an editor would link half-way when typed key by key. No clipboard is involved.
 * `replace: true` empties the field first (select-all, proven, then Backspace, proven empty): a drop goes in at the
 * point it lands on, it does not replace a selection. Without replace the text goes in at that point, among what
 * the field already holds.
 * A page with drop handling of its own may take no dropped text (measured: the Threads composer), or take it a
 * moment later. A field whose text is the same right after the drop is therefore neither done nor "not done":
 * result_unknown, and nothing else is tried here (putting the text in another way on a guess would put it in twice
 * when the page was only slow). The caller reads the field, and uses type with `whole` if the text is not there.
 * Before each of the drop's three events the point is checked again as before a press (still this field, nothing
 * over it). Afterwards the field is read, and the action succeeds only if the text is provably in it: its text
 * changed, and for a field with a value the value is the text as given (with replace: the whole value; without:
 * somewhere in it), line breaks as the field keeps them and nothing else forgiven. Anything else is an error, so
 * that later steps do not run: a field whose text did not change, a value that is not the text, a field the page
 * replaced (all result_unknown).
 * @param {Tab} tab @param {string} ref @param {string} text @param {ActOptions & { replace?: boolean }} [o]
 */
export function drop(tab, ref, text, o = {}) {
  return tab.input.locked(async () => {
    const fast = !!o.fast;
    droppable(text); // before the click and the emptying: a call that cannot drop changes nothing
    const e = tab.entry(ref);
    if (await tab.onNode(ref, kbReadOnly) === true) {
      throw new SdkError('unsupported', `${describe(e)} is read-only (readonly or disabled): nothing dropped; if a date picker or a button sets it, use that`);
    }
    const kind = await tab.onNode(ref, kbDateKind);
    if (kind) throw new SdkError('unsupported', `${describe(e)} is an <input type=${kind}>: it takes no dropped text; type into it instead; nothing dropped`);
    const r = await pointAndPress(tab, ref, o, 1);
    const check = () => assertTypable(tab, ref);
    await check(); // the click gave it the focus: it is a field that takes text
    if (o.replace && await selectAll(tab, ref, fast, check, guardFor(tab, ref)) === 'selected') {
      await sending(tab, () => tab.input.key('Backspace', { fast, check, guard: guardFor(tab, ref) }));
      const left = await tab.onNode(ref, kbText);
      // empty means empty: a value of "", or an editor showing nothing (its one empty line reads as a line break).
      // White space left behind would stay in front of the text
      if (!left || !(left.value ? left.text === '' : /^\n?$/.test(left.text))) {
        throw new SdkError('result_unknown', `${describe(e)}: select-all and Backspace did not empty the field (it shows ${JSON.stringify(String(left?.text ?? '').slice(0, 80))}); `
          + 'nothing dropped, but the field has changed: read it before trying again');
      }
    }
    const was = await tab.onNode(ref, kbText);
    const loc = await locate(tab, e);
    const done = await sending(tab, () => tab.input.drop(text, loc.main, { fast, guard: guardFor(tab, ref, loc.boundaries), before: () => verify(tab, ref, loc, o) }));
    // the drop went in: an editor that rebuilt the field afterwards is not a failure of the drop
    const now = await tab.onNode(ref, kbText).catch(() => null);
    const changed = !was || !now ? null : was.text !== now.text;
    // what the field makes of the text: a textarea keeps line breaks (as \n), a single-line field shows each as a space
    const lines = text.replace(/\r\n?/g, '\n');
    const expected = now?.multiline ? lines : lines.replace(/\n/g, ' ');
    const exact = now?.value ? (o.replace ? now.text === expected : now.text.includes(expected)) : null;
    // Not provably in the field: an error, so that the steps after it (a Save, a Post) do not run on a field that is
    // empty or holds something else. A note would be read only after they ran.
    const emptied = o.replace ? ' The field was emptied first and is empty now: what it held is gone.' : '';
    if (!now) {
      throw new SdkError('result_unknown', `dropped the text on ${describe(e)}, but the page replaced the field right after, so what it holds now is not known: take a new snapshot and read it before going on`);
    }
    if (changed === false) {
      throw new SdkError('result_unknown', `dropped the text on ${describe(e)}, but its text is the same as before the drop: the page takes no dropped text here, or handles it a moment later.${emptied} `
        + 'Read the field again first; only if the text is not there, put it in with type and whole: true (each line at once)');
    }
    if (exact === false) {
      throw new SdkError('result_unknown', `dropped the text on ${describe(e)}, but the field does not hold it as given (the page or the field changed it, or cut it): read the field before going on`);
    }
    return { action: 'drop', ...r, dropped: done.dropped, ...(changed === null ? {} : { changed }), ...(exact === null ? {} : { exact }) };
  });
}

// A page may open a file dialog only while the click still counts as the user's own (Chrome: about 5 s).
const CHOOSER_WAIT_MS = 5000;

/**
 * Put a file of the client's own file area (by its plain name) into the file dialog a click on the ref opens: for an
 * upload button whose file input is hidden, or made at the click. The bridge intercepts the dialog, so it is never
 * shown, and fills only one opened from the frame the ref is in (KBrowser.armFileChooser); the interception ends with
 * this call whatever happens. The click is a real one: when no dialog comes it has still gone in (no_file_chooser).
 * @param {Tab} tab @param {string} ref @param {string} name @param {ActOptions} [o]
 */
export function chooseFile(tab, ref, name, o = {}) {
  return tab.input.locked(async () => {
    const e = tab.entry(ref);
    const sid = e.stamp.sessionId;
    /** @type {(outcome: Record<string, any>) => void} */ let settle = () => {};
    /** @type {Promise<Record<string, any>>} */
    const done = new Promise((resolve) => { settle = resolve; });
    const within = (/** @type {number} */ ms) => Promise.race([done, tab.input.sleep(ms).then(() => null)]);
    const off = tab.client.onEvent((ev) => { if (ev.method === 'KBrowser.fileChooserDone' && ev.sessionId === sid) settle(ev.params); });
    try {
      await tab.client.call('KBrowser.armFileChooser', { name, frameId: e.stamp.frameId }, sid);
      /** @type {Awaited<ReturnType<typeof pointAndPress>>} */ let r;
      try {
        r = await sending(tab, () => pointAndPress(tab, ref, o, 1));
      } catch (err) {
        await tab.client.call('KBrowser.disarmFileChooser', {}, sid).catch(() => {});
        throw err;
      }
      let outcome = await within(CHOOSER_WAIT_MS);
      if (!outcome) {
        const { disarmed } = await tab.client.call('KBrowser.disarmFileChooser', {}, sid);
        if (!disarmed) outcome = await within(3000); // the bridge is settling it right now: its outcome is on the way
      }
      const went = 'The click itself went in: take a new snapshot before going on';
      if (!outcome || outcome.reason === 'timeout') {
        throw new SdkError('no_file_chooser', `clicked ${describe(e)}, but the page opened no file dialog within ${CHOOSER_WAIT_MS / 1000} s: nothing was uploaded. `
          + `${went} (it may have opened a menu that holds the real upload button)`);
      }
      if (outcome.filled !== true) {
        if (outcome.reason === 'handed_off') throw new SdkError('handed_off', 'the tab was handed to the user before a file dialog opened: nothing was uploaded');
        if (outcome.reason === 'other_frame') {
          throw new SdkError('unsupported', `clicking ${describe(e)} opened a file dialog from another frame than its own: it was not filled, nothing was uploaded. ${went}`);
        }
        if (outcome.reason === 'no_input') {
          throw new SdkError('unsupported', `clicking ${describe(e)} asked for a file without a file input (a file picker API): K-Browser cannot fill that, nothing was uploaded. ${went}`);
        }
        throw new SdkError('result_unknown', `clicking ${describe(e)} opened a file dialog, but putting the file in failed (${String(outcome.message ?? outcome.reason).slice(0, 200)}): read the page before trying again`);
      }
      return { action: 'upload', ...r, uploaded: name, multiple: outcome.multiple === true };
    } finally {
      off();
    }
  });
}

const DATE_FORMAT = { date: /^(\d{4})-(\d{2})-(\d{2})$/, month: /^(\d{4})-(\d{2})$/ };
const DATE_PARTS = { date: ['year', 'month', 'day'], month: ['year', 'month'] };

/**
 * A date or month field takes its whole value (YYYY-MM-DD, YYYY-MM): each of its parts (year, month, day, in the
 * order the page's locale shows them) is clicked and its digits typed, as a person does. Clicking the field as a
 * whole would land on whichever part is under the point (a typed "20260101" then all goes into the day), and a part
 * cannot be focused from script (DOM.focus: "Element is not focusable"); the year part never moves on by itself
 * (it takes up to 6 digits). Afterwards the field's value must be the text, or the result is unknown.
 * @param {Tab} tab @param {string} ref @param {string} text @param {'date' | 'month'} kind @param {ActOptions} o
 */
async function typeDate(tab, ref, text, kind, o) {
  const fast = !!o.fast;
  const e = tab.entry(ref);
  const m = DATE_FORMAT[kind].exec(text);
  if (!m) throw new SdkError('bad_argument', `${describe(e)} is a ${kind} field: give the text as ${kind === 'date' ? 'YYYY-MM-DD' : 'YYYY-MM'} (e.g. ${kind === 'date' ? '2026-01-15' : '2026-01'}), not ${JSON.stringify(text)}`);
  const want = Object.fromEntries(DATE_PARTS[kind].map((k, i) => [k, m[i + 1]]));
  const parts = await dateParts(tab, e, kind);
  // the field itself, as a click target would be (role, name, context, nothing over it), before any part is pressed
  await verify(tab, ref, await locate(tab, e), o);
  const check = () => assertTypable(tab, ref);
  const guard = guardFor(tab, ref);
  const run = sending(tab, async () => {
    /** @type {any} */ let first = null;
    let keys = 0;
    for (const p of parts) {
      const r = await pointAndPress(tab, ref, o, 1, p);
      first ??= r;
      // the press focuses the part; a page re-rendering the field after the previous part (a React form) can take a
      // moment to give it back (seen once on a real site): wait briefly, then the per-key check decides
      for (let i = 0; i < 10 && await tab.onNode(ref, kbFocused) !== true; i++) await tab.input.sleep(50);
      const typed = await tab.input.type(want[p.field], { fast, check, guard });
      keys += typed.keys;
      await tab.input.pause(60, 140, fast);
    }
    const value = await tab.onNode(ref, kbValue);
    if (value !== text) {
      throw new SdkError('result_unknown', `typed ${JSON.stringify(text)} part by part into ${describe(e)}, but its value is now ${JSON.stringify(value)}; read the page before doing it again`);
    }
    return { action: 'type', ...first, ref, role: e.role, name: e.name, keys, inserted: 0, fieldValue: value };
  });
  // stopped part way: say what the field holds now (the parts typed so far did go in)
  return run.catch(async (err) => {
    if (err instanceof SdkError && err.code === 'result_unknown' && !/its value is now/.test(err.message)) {
      const now = await tab.onNode(ref, kbValue).catch(() => null);
      if (typeof now === 'string') err.message += `; the field's value is now ${JSON.stringify(now)}`;
    }
    throw err;
  });
}

/** The year / month / day parts of a date field's user-agent shadow tree, in the order shown, with their roles and names.
 * @param {Tab} tab @param {RefEntry} e @param {'date' | 'month'} kind */
async function dateParts(tab, e, kind) {
  const sid = e.stamp.sessionId;
  const d = await tab.client.call('DOM.describeNode', { backendNodeId: e.backendNodeId, depth: -1, pierce: true }, sid);
  /** @type {{ field: string, backendNodeId: number }[]} */ const found = [];
  const walk = (/** @type {any} */ n) => {
    /** @type {string[]} */ const at = n.attributes ?? [];
    const i = at.indexOf('pseudo');
    const f = i >= 0 && i % 2 === 0 ? /^-webkit-datetime-edit-(year|month|day)-field$/.exec(String(at[i + 1])) : null;
    if (f) found.push({ field: f[1], backendNodeId: n.backendNodeId });
    for (const c of [...(n.shadowRoots ?? []), ...(n.children ?? [])]) walk(c);
  };
  walk(d.node ?? {});
  if (!tab.tree.same(e.stamp)) throw new SdkError('stale_ref', `ref ${e.ref}: its frame changed while the field was read; take a new snapshot`);
  const fields = found.map((x) => x.field);
  if (fields.length !== DATE_PARTS[kind].length || DATE_PARTS[kind].some((k) => !fields.includes(k))) {
    throw new SdkError('unsupported', `${describe(e)}: its parts are not the expected ${DATE_PARTS[kind].join(', ')} (found: ${fields.join(', ') || 'none'}); nothing typed`);
  }
  /** @type {(Part & { field: string })[]} */ const out = [];
  for (const x of found) {
    const ax = await tab.client.call('Accessibility.getPartialAXTree', { backendNodeId: x.backendNodeId, fetchRelatives: false }, sid);
    const n = (ax.nodes ?? []).find((/** @type {any} */ y) => y.backendDOMNodeId === x.backendNodeId);
    if (!n) throw new SdkError('unsupported', `${describe(e)}: its ${x.field} part is not in the accessibility tree; nothing typed`);
    out.push({ field: x.field, backendNodeId: x.backendNodeId, role: axRole(n), name: axName(n) });
  }
  return out;
}

/** Press a key or combination on whatever has focus ("Enter", "Shift+Tab"). Not bound to a ref.
 * @param {Tab} tab @param {string} combo @param {{ fast?: boolean }} [o] */
export function key(tab, combo, o = {}) {
  return tab.input.locked(async () => {
    /** @type {ReturnType<typeof clipboardShortcut>} */ let clip = null;
    try {
      const parsed = parseCombo(combo);
      clip = clipboardShortcut(parsed.modifiers, parsed.key);
      await sending(tab, () => tab.input.key(combo, o));
    } catch (e) {
      if (e instanceof SdkError) throw e;
      throw new SdkError('bad_argument', e instanceof Error ? e.message : String(e));
    }
    // the page got the key, but nothing was pasted, copied or cut: an agent must not take it for done
    const note = clip === 'paste' ? 'the key was pressed, but it pasted nothing (the user\'s clipboard is kept out of pages): to put a whole text in at once, use drop with the text'
      : clip ? `the key was pressed, but it did not ${clip} anything (the user's clipboard is left alone): read the text with read instead` : null;
    return { action: 'key', key: combo, ...(note ? { note } : {}) };
  });
}

const SCROLL_POINTS = 6; // points of a partly covered ref a scroll tries before it gives up
const TYPE_AHEAD_MS = 1000; // Chrome forgets type-to-select keys after 1 s (TypeAhead kTypeAheadTimeout)

/**
 * Choose an option of a native <select> with the keyboard, never by setting its value from script. The select is
 * checked like a click target first (role, name, context, nothing covering it), focused, and every key goes in only
 * while it still has the focus:
 *   1. type the option's label (the browser's type-to-select; it first waits out keys typed in the last second,
 *      which the browser would otherwise prepend). Characters that are not on a US keyboard (Chinese labels) go in
 *      as key presses carrying the character, not as an insertion: type-to-select listens to key presses only;
 *   2. else type its first character again and again (type-to-select cycles through options starting with it);
 *   3. else arrow keys, except on macOS, where an arrow key opens the native menu instead of moving the selection.
 * Whatever cannot be reached this way is `unsupported` (e.g. on macOS, a label that starts with white space).
 * A custom drop-down is not a <select>: click it and its options instead.
 * @param {Tab} tab @param {string} ref @param {{ value?: string, label?: string }} want @param {ActOptions} [o]
 */
export function select(tab, ref, want, o = {}) {
  return tab.input.locked(async () => {
    const fast = !!o.fast;
    const e = tab.entry(ref);
    const state = await tab.onNode(ref, kbSelectState);
    if (!state) throw new SdkError('bad_argument', `${describe(e)} is not a native <select>; click it and then its option instead`);
    if (state.multiple) throw new SdkError('bad_argument', `${describe(e)} is a multiple-choice list; click its options instead`);
    const index = state.options.findIndex((/** @type {any} */ x) => (want.value !== undefined ? x.value === want.value : x.label === want.label));
    if (index < 0) throw new SdkError('bad_argument', `${describe(e)} has no option with ${want.value !== undefined ? `value ${JSON.stringify(want.value)}` : `label ${JSON.stringify(want.label)}`}`);
    if (state.options[index].disabled) throw new SdkError('bad_argument', `option ${JSON.stringify(state.options[index].label)} is disabled`);
    const label = String(state.options[index].label);
    const report = { action: 'select', ref, role: e.role, name: e.name, value: state.options[index].value, label };
    if (state.selectedIndex === index) return { ...report, changed: false };

    const loc = await locate(tab, e);
    await verify(tab, ref, loc, o);
    const guard = guardFor(tab, ref, loc.boundaries);
    guard();
    await tab.client.call('DOM.focus', { backendNodeId: e.backendNodeId }, e.stamp.sessionId);
    const check = () => assertFocused(tab, ref);
    await check();
    const now = async () => /** @type {any} */ (await tab.onNode(ref, kbSelectState))?.selectedIndex;
    const quiet = async () => {
      const wait = TYPE_AHEAD_MS + 100 - (Date.now() - tab.input.lastKeyAt);
      if (wait > 0) await tab.input.sleep(wait);
    };
    // control characters and line breaks have no key that types them; leading white space would be a Space key, which
    // opens the menu instead of searching
    const typeable = (/** @type {string} */ s) => s.length > 0 && !/^\s/.test(s) && [...s].every((ch) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(ch));

    return sending(tab, async () => {
      if (typeable(label)) {
        await quiet();
        await tab.input.type(label, { fast, check, guard, asKeys: true });
        if (await now() === index) return { ...report, changed: true, how: 'typed the label' };
        const first = [...label][0];
        await quiet();
        for (let i = 0; i < state.options.length; i++) {
          await tab.input.type(first, { fast, check, guard, asKeys: true });
          if (await now() === index) return { ...report, changed: true, how: `typed ${JSON.stringify(first)} ${i + 1} time(s)` };
        }
      }
      if (await tab.onNode(ref, kbIsMac) === true) {
        throw new SdkError('unsupported', `cannot choose ${JSON.stringify(label)} in ${describe(e)} with trusted keys on macOS (its arrow keys open the native menu); `
          + 'nothing was set from script; ask the user to choose it');
      }
      let at = await now();
      for (let guardCount = 0; at !== index && guardCount < state.options.length; guardCount++) {
        await tab.input.key(at < index ? 'ArrowDown' : 'ArrowUp', { fast, check, guard });
        const next = await now();
        if (next === at) break; // the key did not move the selection
        at = next;
      }
      if (at !== index) {
        throw new SdkError('unsupported', `could not choose ${JSON.stringify(label)} in ${describe(e)} with the keyboard (it is on option ${at}); nothing was set from script`);
      }
      return { ...report, changed: true, how: 'arrow keys' };
    });
  });
}

/**
 * Scroll with the mouse wheel: over a ref's node, or wherever the pointer is (the middle of the page if it has not
 * moved yet). With a ref, the node is checked like a click target once the pointer is there; the gesture then runs
 * at that fixed pointer position, guarded only against the frame changing: it does not promise that the same node or
 * scroll container stays under the pointer (the node scrolling away is normal, and so is anything the page puts there).
 * @param {Tab} tab @param {{ ref?: string, dx?: number, dy?: number }} what @param {ActOptions} [o]
 */
export function scroll(tab, { ref, dx = 0, dy = 0 }, o = {}) {
  return tab.input.locked(async () => {
    const fast = !!o.fast;
    for (const d of [dx, dy]) if (!Number.isFinite(d)) throw new SdkError('bad_argument', `scroll distances must be finite numbers, not ${d}`);
    /** @type {import('./input.js').Guard | undefined} */ let guard;
    if (ref) {
      // a wheel over a ref that is partly covered (a fixed bar over a link): other points of it are tried, as a person
      // moves the pointer to where the node shows; covered everywhere tried, no wheel at all (review ④)
      /** @type {Located | null} */ let loc = null;
      for (let i = 1; ; i++) {
        loc = await locate(tab, tab.entry(ref));
        await tab.input.moveTo(loc.main, { fast, viewport: loc.viewport });
        try {
          await verify(tab, ref, loc, o);
          break;
        } catch (err) {
          if (!(err instanceof SdkError) || err.code !== 'occluded' || i >= SCROLL_POINTS) {
            if (err instanceof SdkError && err.code === 'occluded') err.message += ` (tried ${i} points of it)`;
            throw err;
          }
        }
      }
      guard = guardFor(tab, ref, loc.boundaries);
    } else if (!tab.input.pointer) {
      const v = await mainViewport(tab);
      await tab.input.moveTo({ x: v.width * tab.input.between(0.4, 0.6), y: v.height * tab.input.between(0.4, 0.6) }, { fast, viewport: v });
    }
    const segments = await sending(tab, () => tab.input.wheel(dx, dy, { fast, guard }));
    return { action: 'scroll', ...(ref ? { ref } : {}), dx, dy, segments };
  });
}

/** @param {number[]} q */
function area(q) {
  // shoelace
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    s += q[i * 2] * q[j * 2 + 1] - q[j * 2] * q[i * 2 + 1];
  }
  return Math.abs(s) / 2;
}
