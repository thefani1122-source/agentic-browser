/**
 * JavaScript that runs inside page frames. Kept as plain source text (not compiled TypeScript) so
 * that transpiler helpers never leak into the page, and wrapped with `new Function` so Playwright
 * can serialize it. It does not mutate the DOM: element references live in a non-enumerable,
 * per-document registry (a Map from ref id to element, and a WeakMap the other way), so a new
 * document or a detached element naturally invalidates old references.
 */
export const INPAGE_LIB = String.raw`
var REG_KEY = '__abr_registry__';
function reg() {
  var r = window[REG_KEY];
  if (!r) {
    r = { refs: new Map(), ids: new WeakMap(), vitals: null };
    Object.defineProperty(window, REG_KEY, { value: r, enumerable: false, configurable: false, writable: false });
  }
  return r;
}
var INTERACTIVE_ROLES = { button:1, link:1, checkbox:1, radio:1, 'switch':1, tab:1, menuitem:1, menuitemcheckbox:1, menuitemradio:1, option:1, textbox:1, searchbox:1, combobox:1, slider:1, spinbutton:1, listbox:1, treeitem:1, gridcell:0 };
function norm(s) { return (s || '').replace(/\s+/g, ' ').trim(); }
function clip(s, n) { s = norm(s); return s.length > n ? s.slice(0, n) + '…' : s; }
function implicitRole(el) {
  var tag = el.tagName.toLowerCase();
  var type = (el.getAttribute('type') || '').toLowerCase();
  if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : 'generic';
  if (tag === 'button') return 'button';
  if (tag === 'summary') return 'button';
  if (tag === 'select') return (el.multiple || el.size > 1) ? 'listbox' : 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'option') return 'option';
  if (tag === 'img') return el.getAttribute('alt') === '' ? 'presentation' : 'img';
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (tag === 'canvas') return 'canvas';
  if (tag === 'input') {
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'range') return 'slider';
    if (type === 'number') return 'spinbutton';
    if (type === 'search') return 'searchbox';
    if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
    if (type === 'file') return 'button';
    if (type === 'hidden') return 'none';
    return 'textbox';
  }
  if (el.isContentEditable) return 'textbox';
  return 'generic';
}
function roleOf(el) {
  var r = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
  return r || implicitRole(el);
}
function textOf(el) {
  return norm(el.innerText !== undefined ? el.innerText : el.textContent);
}
function byIdText(root, ids) {
  return ids.split(/\s+/).map(function (id) {
    var n = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
    return n ? norm(n.textContent) : '';
  }).join(' ').trim();
}
function labelText(el) {
  var root = el.getRootNode();
  if (el.id) {
    try {
      var ls = (root.querySelectorAll ? root : document).querySelectorAll('label[for="' + CSS.escape(el.id) + '"]');
      var t = Array.prototype.map.call(ls, function (l) { return norm(l.textContent); }).join(' ').trim();
      if (t) return t;
    } catch (e) {}
  }
  var p = el.closest && el.closest('label');
  if (p) {
    var clone = p.cloneNode(true);
    Array.prototype.forEach.call(clone.querySelectorAll('input,select,textarea'), function (n) { n.remove(); });
    var lt = norm(clone.textContent);
    if (lt) return lt;
  }
  return '';
}
function nameOf(el) {
  var root = el.getRootNode();
  var lb = el.getAttribute('aria-labelledby');
  if (lb) { var t = byIdText(root, lb); if (t) return t; }
  var al = el.getAttribute('aria-label');
  if (al && norm(al)) return norm(al);
  var tag = el.tagName.toLowerCase();
  var type = (el.getAttribute('type') || '').toLowerCase();
  if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) return norm(el.value || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : ''));
  if (tag === 'input' && type === 'image') return norm(el.getAttribute('alt') || 'Submit');
  if (tag === 'input' || tag === 'select' || tag === 'textarea') {
    var l = labelText(el); if (l) return l;
    var ti = el.getAttribute('title'); if (ti) return norm(ti);
    var ph = el.getAttribute('placeholder'); if (ph) return norm(ph);
    return '';
  }
  if (tag === 'img') return norm(el.getAttribute('alt') || el.getAttribute('title') || '');
  var txt = textOf(el);
  if (!txt) {
    var img = el.querySelector && el.querySelector('img[alt]');
    if (img) txt = norm(img.getAttribute('alt'));
  }
  if (!txt) txt = norm(el.getAttribute('title') || '');
  return clip(txt, 120);
}
function isEnabled(el) {
  if (el.disabled) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  var fs = el.closest && el.closest('fieldset[disabled]');
  if (fs) { var lg = fs.querySelector('legend'); if (!lg || !lg.contains(el)) return false; }
  return true;
}
function isVisible(el) {
  var rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  var st = getComputedStyle(el);
  if (st.visibility === 'hidden' || st.display === 'none') return false;
  return true;
}
function inViewport(rect) {
  return rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
}
function describe(n) {
  if (!n || !n.tagName) return '';
  var d = n.tagName.toLowerCase();
  if (n.id) d += '#' + n.id;
  if (n.classList && n.classList.length) d += '.' + Array.prototype.slice.call(n.classList, 0, 2).join('.');
  var nm = nameOf(n);
  if (nm) d += ' "' + clip(nm, 40) + '"';
  return d;
}
function obscuredBy(el, rect) {
  if (!inViewport(rect)) return '';
  var cx = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
  var cy = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
  var root = el.getRootNode();
  var hit = (root.elementFromPoint ? root : document).elementFromPoint(cx, cy);
  if (!hit || hit === el || el.contains(hit)) return '';
  if (hit.shadowRoot && hit.contains(el)) return '';
  if (hit.tagName && hit.tagName.toLowerCase() === 'label' && (hit.control === el)) return '';
  return describe(hit);
}
function isInteractive(el) {
  var tag = el.tagName.toLowerCase();
  if (tag === 'input') return (el.getAttribute('type') || '').toLowerCase() !== 'hidden';
  if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary' || tag === 'canvas') return true;
  if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return true;
  var role = (el.getAttribute('role') || '').split(/\s+/)[0];
  if (role && INTERACTIVE_ROLES[role]) return true;
  if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
  var ti = el.getAttribute('tabindex');
  if (ti !== null && parseInt(ti, 10) >= 0) return true;
  if (el.hasAttribute('onclick')) return true;
  if (tag === 'div' || tag === 'span' || tag === 'li' || tag === 'img' || tag === 'svg' || tag === 'td') {
    var par = el.parentElement;
    var parentPointer = false;
    if (par) { try { parentPointer = getComputedStyle(par).cursor === 'pointer'; } catch (e) {} }
    if (!parentPointer && getComputedStyle(el).cursor === 'pointer') return true;
  }
  return false;
}
function walk(root, out, limitNodes, state) {
  var stack = [root];
  while (stack.length) {
    var node = stack.pop();
    var kids = node.children || [];
    for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    if (node.shadowRoot) stack.push(node.shadowRoot);
    if (node.nodeType !== 1) continue;
    state.scanned++;
    if (state.scanned > limitNodes) { state.truncatedScan = true; break; }
    if (isInteractive(node)) out.push(node);
  }
}
function suggested(el, role, name, dupCount) {
  var hints = [];
  var tgt = null;
  var tid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-test');
  var tag = el.tagName.toLowerCase();
  if (name && role !== 'generic' && role !== 'canvas' && role !== 'none') {
    hints.push('role+name'); if (dupCount <= 1) tgt = { role: role, name: name, exact: true };
  }
  var lt = (tag === 'input' || tag === 'select' || tag === 'textarea') ? labelText(el) : '';
  if (lt) { hints.push('label'); if (!tgt) tgt = { label: lt }; }
  var ph = el.getAttribute('placeholder');
  if (ph) { hints.push('placeholder'); if (!tgt) tgt = { placeholder: ph }; }
  if (tid) { hints.push('test_id'); if (!tgt) tgt = { test_id: tid }; }
  return { hints: hints, target: tgt };
}
function elementRecord(el, id, rev, frameId) {
  var rect = el.getBoundingClientRect();
  var role = roleOf(el);
  var name = nameOf(el);
  var visible = isVisible(el);
  var vp = inViewport(rect);
  var tag = el.tagName.toLowerCase();
  var type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
  var rec = {
    element_id: id, role: role, name: name, tag: tag, type: type,
    visible: visible, enabled: isEnabled(el), in_viewport: vp && visible,
    bounding_box: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
    frame_id: frameId, snapshot_revision: rev
  };
  var txt = textOf(el);
  if (txt && txt !== name) rec.text = clip(txt, 80);
  if (el.getRootNode() !== document) rec.in_shadow_dom = true;
  if (type === 'checkbox' || type === 'radio' || role === 'checkbox' || role === 'radio' || role === 'switch') rec.checked = el.checked !== undefined ? !!el.checked : el.getAttribute('aria-checked') === 'true';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    var v = el.value || '';
    if (type === 'password') rec.value_preview = v ? '[REDACTED]' : '';
    else if (v) rec.value_preview = clip(v, 60);
  }
  if (visible) { var ob = obscuredBy(el, rect); if (ob) rec.obscured_by = ob; }
  return rec;
}
var api = {
  inventory: function (_el, arg) {
    var r = reg();
    // Drop references to detached elements.
    r.refs.forEach(function (node, key) { if (!node.isConnected) r.refs.delete(key); });
    var found = [];
    var state = { scanned: 0, truncatedScan: false };
    walk(document.documentElement, found, arg.maxNodes || 20000, state);
    var counts = {};
    var meta = found.map(function (el) {
      var role = roleOf(el); var name = nameOf(el);
      var key = role + '|' + name; counts[key] = (counts[key] || 0) + 1;
      return { el: el, role: role, name: name };
    });
    var next = arg.base;
    var recs = [];
    for (var i = 0; i < meta.length; i++) {
      var el = meta[i].el;
      var id = r.ids.get(el);
      if (!id) { id = arg.prefix + 'e' + (next++); r.ids.set(el, id); r.refs.set(id, el); }
      else if (!r.refs.has(id)) r.refs.set(id, el);
      var rec = elementRecord(el, id, arg.revision, arg.frameId);
      var sg = suggested(el, meta[i].role, meta[i].name, counts[meta[i].role + '|' + meta[i].name]);
      rec.locator_hints = sg.hints;
      rec.suggested_target = sg.target || { ref: id };
      if (!rec.suggested_target.ref && counts[meta[i].role + '|' + meta[i].name] > 1) rec.locator_hints.push('not_unique');
      recs.push(rec);
    }
    if (!arg.includeHidden) recs = recs.filter(function (x) { return x.visible; });
    recs.sort(function (a, b) { return (b.in_viewport ? 1 : 0) - (a.in_viewport ? 1 : 0); });
    return { elements: recs, nextBase: next, scanned: state.scanned, truncatedScan: state.truncatedScan };
  },
  /**
   * The visible page as short lines in reading order: headings, text, and controls with a ref.
   * Read-only, except for a mutation counter that tells "something changed" from "nothing did".
   */
  outline: function (_el, arg) {
    var r = reg();
    r.refs.forEach(function (node, key) { if (!node.isConnected) r.refs.delete(key); });
    if (!r.observer) {
      r.mutations = 0;
      r.observer = new MutationObserver(function (l) { r.mutations += l.length; });
      r.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    var next = arg.base, lines = [], buf = '', truncated = false, seen = 0, labelOnly = false;
    var SKIP = { script:1, style:1, noscript:1, template:1, head:1, link:1, meta:1, iframe:1 };
    var CONTAINERS = { dialog:1, alertdialog:1, listbox:1, menu:1, tablist:1, navigation:0, toolbar:0 };
    function push(l) { if (labelOnly && !l.ref) return; if (lines.length >= (arg.max || 1500)) { truncated = true; return; } lines.push(l); }
    function flush(prefix) { var t = norm(buf).replace(/^(\| )+|( \|)+$/g, ''); buf = ''; if (t && !/^[|·•\-–—\/]$/.test(t)) push({ t: (prefix || '') + clip(t, 240) }); }
    function shown(el) {
      if (el.checkVisibility && !el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
      var b = el.getBoundingClientRect();
      // Text for screen readers only: 1px boxes. Not a zero-height parent of positioned children.
      return !(b.width <= 1 && b.height <= 1 && b.width > 0 && getComputedStyle(el).overflow === 'hidden');
    }
    function refOf(el) {
      var id = r.ids.get(el);
      if (!id) { id = arg.prefix + 'e' + (next++); r.ids.set(el, id); }
      r.refs.set(id, el);
      return id;
    }
    function control(el) {
      var tag = el.tagName.toLowerCase(), role = roleOf(el), name = nameOf(el);
      var type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      var st = [];
      if (type === 'checkbox' || type === 'radio') { if (el.checked) st.push('checked'); }
      else if (el.getAttribute('aria-checked') === 'true') st.push('checked');
      if (el.getAttribute('aria-selected') === 'true') st.push('selected');
      if (el.getAttribute('aria-pressed') === 'true') st.push('pressed');
      if (el.getAttribute('aria-current') && el.getAttribute('aria-current') !== 'false') st.push('current');
      var ex = el.getAttribute('aria-expanded'); if (ex === 'true') st.push('open');
      if (el.getAttribute('aria-invalid') === 'true' || (el.willValidate && el.validity && !el.validity.valid && el.matches(':user-invalid'))) st.push('invalid' + (el.validationMessage ? ': ' + clip(el.validationMessage, 80) : ''));
      if (!isEnabled(el)) st.push('disabled');
      if (el.readOnly) st.push('read-only');
      var s = (role === 'generic' || role === 'none' ? 'clickable' : type === 'file' ? 'file-input' : role) + (name ? ' "' + clip(name, 90) + '"' : '');
      if (tag === 'select') {
        var o = el.selectedOptions ? Array.prototype.map.call(el.selectedOptions, function (x) { return norm(x.textContent); }).join(', ') : '';
        var all = Array.prototype.map.call(el.options, function (x) { return norm(x.textContent); });
        s += ' = "' + clip(o, 60) + '" (options: ' + clip(all.slice(0, 12).join(' / '), 200) + (all.length > 12 ? ' … ' + all.length + ' in all' : '') + ')';
      } else if ((tag === 'input' && !/^(checkbox|radio|submit|button|reset|image)$/.test(type)) || tag === 'textarea') {
        var v = type === 'password' ? (el.value ? '•••' : '') : type === 'file' ? Array.prototype.map.call(el.files || [], function (f) { return f.name; }).join(', ') : el.value;
        s += ' = "' + clip(v, 80) + '"';
      } else if ((role === 'textbox' || role === 'combobox') && textOf(el) && textOf(el) !== name) s += ' = "' + clip(textOf(el), 80) + '"';
      if (st.length) s += ' (' + st.join(', ') + ')';
      push({ t: s, ref: refOf(el), role: role, name: name, tag: tag });
    }
    function kids(node) {
      if (node.shadowRoot) return node.shadowRoot.childNodes;
      if (node.tagName === 'SLOT' && node.assignedNodes) { var a = node.assignedNodes(); if (a.length) return a; }
      return node.childNodes;
    }
    function each(node) { var k = kids(node); for (var i = 0; i < k.length; i++) visit(k[i]); }
    function visit(node) {
      if (truncated || ++seen > 40000) { truncated = true; return; }
      if (node.nodeType === 3) { buf += node.nodeValue; return; }
      if (node.nodeType !== 1) return;
      var tag = node.tagName.toLowerCase();
      if (SKIP[tag] || !shown(node)) return;
      if (tag === 'br') { flush(); return; }
      if (tag === 'svg') { var tt = node.getAttribute('aria-label'); if (tt) buf += ' ' + tt + ' '; return; }
      var role = (node.getAttribute('role') || '').split(/\s+/)[0];
      if (isInteractive(node)) {
        // A clickable card with its own buttons, or a focusable region: its parts say more than it does.
        var inner = tag !== 'select' && node.querySelector && node.querySelector('a[href],button,input,select,textarea,[role=button],[role=option],[role=menuitem],[role=tab]');
        if (!inner || /^(button|a|summary)$/.test(tag)) { flush(); if (tag === 'canvas') push({ t: 'canvas ' + node.width + 'x' + node.height, ref: refOf(node), role: 'canvas', name: '', tag: tag }); else control(node); return; }
      }
      if (/^h[1-6]$/.test(tag) || role === 'heading') { flush(); each(node); flush('#'.repeat(+tag[1] || 2) + ' '); return; }
      if (tag === 'img') { var alt = norm(node.getAttribute('alt')); if (node.complete && !node.naturalWidth && node.getAttribute('src')) { flush(); push({ t: 'image did not load' + (alt ? ' "' + clip(alt, 60) + '"' : '') + ': ' + clip(node.getAttribute('src'), 100) }); } else if (alt) { flush(); push({ t: 'image "' + clip(alt, 60) + '"' }); } return; }
      if (tag === 'label' && node.control) {
        // The control's own line carries this text.
        flush(); if (node.contains(node.control)) { var was = labelOnly; labelOnly = true; each(node); flush(); labelOnly = was; } return;
      }
      if (tag === 'td' || tag === 'th') { each(node); buf += ' | '; return; }
      if (CONTAINERS[role] || tag === 'dialog') { flush(); var lb = nameOf2(node); push({ t: (role || tag) + (lb ? ' "' + clip(lb, 80) + '"' : '') + ':' }); each(node); flush(); return; }
      if (role === 'alert' || role === 'status') { flush(); each(node); flush(role + ': '); return; }
      var d = getComputedStyle(node).display;
      if (/^inline/.test(d) || d === 'contents') { each(node); if (d !== 'inline' && d !== 'contents') buf += ' '; return; }
      flush();
      each(node);
      flush(tag === 'li' ? '- ' : '');
    }
    function nameOf2(el) { var l = el.getAttribute('aria-labelledby'); return l ? byIdText(el.getRootNode(), l) : norm(el.getAttribute('aria-label')); }
    if (document.body) visit(document.body);
    flush();
    return { lines: lines, nextBase: next, truncated: truncated, mutations: r.mutations, canvas: !!document.querySelector('canvas') };
  },
  mutations: function () { var r = reg(); return r.observer ? r.mutations : -1; },
  lookup: function (_el, arg) {
    var r = reg();
    var el = r.refs.get(arg.id);
    if (!el) return { status: 'missing' };
    if (!el.isConnected) return { status: 'detached' };
    return { status: 'ok', role: roleOf(el), name: nameOf(el) };
  },
  ensureRef: function (el, arg) {
    var r = reg();
    var id = r.ids.get(el);
    var next = arg.base;
    if (!id) { id = arg.prefix + 'e' + (next++); r.ids.set(el, id); }
    r.refs.set(id, el);
    var rec = elementRecord(el, id, arg.revision, arg.frameId);
    var role = roleOf(el), name = nameOf(el);
    var sg = suggested(el, role, name, 1);
    rec.locator_hints = sg.hints;
    rec.suggested_target = { ref: id };
    return { record: rec, nextBase: next };
  },
  refElement: function (_el, arg) {
    var el = reg().refs.get(arg.id);
    return el && el.isConnected ? el : null;
  },
  facts: function (el, arg) {
    var rect = el.getBoundingClientRect();
    var role = roleOf(el);
    var tag = el.tagName.toLowerCase();
    var type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : (tag === 'button' ? (el.getAttribute('type') || (el.form ? 'submit' : 'button')).toLowerCase() : undefined);
    var form = el.form || (el.closest && el.closest('form'));
    var submitLabels = [];
    if (form) {
      Array.prototype.forEach.call(form.querySelectorAll('button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]'), function (b) { var n = nameOf(b); if (submitLabels.indexOf(n) < 0) submitLabels.push(n); });
      var fa = form.getAttribute('aria-label') || form.getAttribute('name') || '';
      if (fa) submitLabels.push(fa);
    }
    // Behaviour facts for risk classification: what the form does and what surrounds the control.
    var formInfo = {};
    if (form) {
      var fm = (el.getAttribute && el.getAttribute('formmethod')) || form.getAttribute('method') || 'get';
      var fact = (el.getAttribute && el.getAttribute('formaction')) || form.getAttribute('action') || location.href;
      var abs = '';
      try { abs = new URL(fact, location.href).href; } catch (e) { abs = ''; }
      var fo = '';
      try { fo = new URL(abs).origin; } catch (e) { fo = ''; }
      formInfo = {
        formMethod: String(fm).toLowerCase(),
        formAction: abs,
        formCrossOrigin: !!fo && fo !== location.origin,
        formHasPassword: !!form.querySelector('input[type=password]'),
        formFieldNames: Array.prototype.slice.call(form.querySelectorAll('input,select,textarea'), 0, 30).map(function (f) { return (f.getAttribute('name') || f.getAttribute('id') || '').slice(0, 40); }).filter(Boolean)
      };
    }
    var ctx = [];
    var pushCtx = function (t) { t = clip(String(t || '').replace(/\s+/g, ' ').trim(), 200); if (t && ctx.indexOf(t) < 0) ctx.push(t); };
    var byIds = function (ids) { return String(ids || '').split(/\s+/).map(function (i) { var n = i && document.getElementById(i); return n ? n.textContent : ''; }).join(' '); };
    pushCtx(byIds(el.getAttribute && el.getAttribute('aria-describedby')));
    var dlg = el.closest && el.closest('dialog,[role=dialog],[role=alertdialog]');
    if (dlg) {
      pushCtx(dlg.getAttribute('aria-label'));
      pushCtx(byIds(dlg.getAttribute('aria-labelledby')));
      pushCtx(byIds(dlg.getAttribute('aria-describedby')));
      var dh = dlg.querySelector('h1,h2,h3,h4,[role=heading]');
      if (dh) pushCtx(dh.textContent);
      var dp = dlg.querySelector('p');
      if (dp) pushCtx(dp.textContent);
    }
    if (form) {
      pushCtx(form.getAttribute('aria-label'));
      var lg = form.querySelector('legend,h1,h2,h3,h4');
      if (lg) pushCtx(lg.textContent);
    }
    var anc = el.parentElement;
    for (var depth = 0; anc && depth < 5 && ctx.length < 6; depth++, anc = anc.parentElement) {
      var hh = anc.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > legend, :scope > header h1, :scope > header h2, :scope > header h3');
      if (hh) { pushCtx(hh.textContent); break; }
    }
    var st = getComputedStyle(el);
    var out = {
      tag: tag, role: role, name: nameOf(el), type: type, text: clip(textOf(el), 300),
      visible: isVisible(el), enabled: isEnabled(el),
      editable: (tag === 'input' || tag === 'textarea' || el.isContentEditable) && !el.readOnly && isEnabled(el),
      focused: document.activeElement === el || (el.getRootNode().activeElement === el),
      in_viewport: inViewport(rect),
      checked: el.checked !== undefined ? !!el.checked : undefined,
      inForm: !!form, formSubmitLabels: submitLabels,
      href: el.getAttribute('href') || undefined,
      linkTarget: tag === 'a' ? (el.getAttribute('target') || undefined) : undefined,
      download: tag === 'a' && el.hasAttribute('download') ? true : undefined,
      formMethod: formInfo.formMethod, formAction: formInfo.formAction, formCrossOrigin: formInfo.formCrossOrigin,
      formHasPassword: formInfo.formHasPassword, formFieldNames: formInfo.formFieldNames,
      context: ctx,
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
      in_shadow_dom: el.getRootNode() !== document,
      obscured_by: obscuredBy(el, rect) || undefined
    };
    if (arg && arg.details) {
      var attrs = {};
      for (var i = 0; i < el.attributes.length && i < 40; i++) {
        var a = el.attributes[i];
        attrs[a.name] = (type === 'password' && a.name === 'value') ? '[REDACTED]' : clip(a.value, 200);
      }
      out.attributes = attrs;
      out.styles = { display: st.display, visibility: st.visibility, opacity: st.opacity, pointer_events: st.pointerEvents, position: st.position, z_index: st.zIndex, cursor: st.cursor, color: st.color, background_color: st.backgroundColor, font_size: st.fontSize };
      if (tag === 'input' || tag === 'textarea' || tag === 'select') out.value = type === 'password' ? (el.value ? '[REDACTED]' : '') : clip(el.value, 300);
      var html = el.outerHTML;
      out.outer_html = html.length > 600 ? html.slice(0, 600) + '…' : html;
      if (type === 'password') out.outer_html = out.outer_html.replace(/value="[^"]*"/g, 'value="[REDACTED]"');
      out.children_count = el.children.length;
    }
    return out;
  },
  visibleText: function (_el, arg) {
    var t = document.body ? document.body.innerText : '';
    t = (t || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return { length: t.length, text: t.slice(arg.offset || 0, (arg.offset || 0) + (arg.max || 2000)) };
  },
  pageState: function () {
    var r = reg();
    var navs = performance.getEntriesByType('navigation');
    return {
      ready_state: document.readyState, title: document.title, url: location.href,
      scroll_x: Math.round(scrollX), scroll_y: Math.round(scrollY),
      viewport: { width: innerWidth, height: innerHeight, device_scale_factor: devicePixelRatio },
      document_size: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      element_count: document.getElementsByTagName('*').length,
      focused: describe(document.activeElement),
      lang: document.documentElement.lang || undefined,
      horizontal_overflow: document.documentElement.scrollWidth > innerWidth + 1
    };
  },
  layoutSignature: function () {
    return [location.href, Math.round(scrollX), Math.round(scrollY), innerWidth, innerHeight, devicePixelRatio, document.documentElement.scrollWidth, document.documentElement.scrollHeight, document.getElementsByTagName('*').length].join('|');
  },
  hitTest: function (_el, arg) {
    var hit = document.elementFromPoint(arg.x, arg.y);
    if (!hit) return null;
    return { tag: hit.tagName.toLowerCase(), role: roleOf(hit), name: nameOf(hit), description: describe(hit) };
  },
  domOutline: function (_el, arg) {
    var lines = [];
    var max = arg.maxNodes || 400;
    var count = 0;
    var start = arg.selector ? document.querySelector(arg.selector) : document.body;
    if (!start) return { lines: ['(selector matched nothing)'], truncated: false };
    function visit(node, depth) {
      if (count >= max) return;
      if (node.nodeType !== 1) return;
      var tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
      count++;
      var d = tag;
      if (node.id) d += '#' + node.id;
      var cls = node.getAttribute('class'); if (cls) d += '.' + cls.trim().split(/\s+/).slice(0, 3).join('.');
      var role = node.getAttribute('role'); if (role) d += ' [role=' + role + ']';
      var tid = node.getAttribute('data-testid'); if (tid) d += ' [testid=' + tid + ']';
      var own = '';
      for (var c = node.firstChild; c; c = c.nextSibling) if (c.nodeType === 3) own += c.textContent;
      own = clip(own, 60);
      if (own) d += ' "' + own + '"';
      if (node.shadowRoot) d += ' (open shadow root)';
      lines.push(new Array(depth + 1).join('  ') + d);
      if (depth >= (arg.maxDepth || 12)) return;
      var kids = node.shadowRoot ? Array.prototype.slice.call(node.shadowRoot.children).concat(Array.prototype.slice.call(node.children)) : node.children;
      for (var i = 0; i < kids.length; i++) visit(kids[i], depth + 1);
    }
    visit(start, 0);
    return { lines: lines, truncated: count >= max };
  },
  extract: function (_el, arg) {
    var out = { headings: [], tables: [], forms: [], lists: [], links: [], landmarks: [] };
    var maxItems = arg.maxItems || 50;
    Array.prototype.slice.call(document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]'), 0, maxItems).forEach(function (h) {
      out.headings.push({ level: parseInt(h.getAttribute('aria-level') || h.tagName.slice(1), 10) || null, text: clip(h.textContent, 120) });
    });
    Array.prototype.slice.call(document.querySelectorAll('table,[role=table],[role=grid]'), 0, 10).forEach(function (t) {
      var rows = Array.prototype.slice.call(t.querySelectorAll('tr,[role=row]'), 0, maxItems).map(function (r) {
        return Array.prototype.map.call(r.querySelectorAll('th,td,[role=cell],[role=columnheader],[role=gridcell]'), function (c) { return clip(c.textContent, 100); });
      });
      out.tables.push({ caption: t.querySelector('caption') ? clip(t.querySelector('caption').textContent, 100) : nameOf(t), rows: rows });
    });
    Array.prototype.slice.call(document.querySelectorAll('form'), 0, 10).forEach(function (f) {
      var fields = Array.prototype.slice.call(f.querySelectorAll('input:not([type=hidden]),select,textarea'), 0, maxItems).map(function (i) {
        var type = (i.getAttribute('type') || i.tagName).toLowerCase();
        return { name: nameOf(i), field: i.getAttribute('name') || undefined, type: type, required: !!i.required, value: type === 'password' ? (i.value ? '[REDACTED]' : '') : clip(i.value, 80), valid: i.checkValidity ? i.checkValidity() : undefined, validation_message: i.validationMessage || undefined };
      });
      out.forms.push({ name: f.getAttribute('aria-label') || f.getAttribute('name') || f.id || '', action: f.getAttribute('action') || '', method: (f.getAttribute('method') || 'get').toLowerCase(), fields: fields });
    });
    Array.prototype.slice.call(document.querySelectorAll('ul,ol,[role=list]'), 0, 10).forEach(function (l) {
      var items = Array.prototype.slice.call(l.querySelectorAll(':scope > li,:scope > [role=listitem]'), 0, maxItems).map(function (li) { return clip(li.textContent, 120); });
      if (items.length) out.lists.push({ name: nameOf(l) || l.id || '', items: items });
    });
    Array.prototype.slice.call(document.querySelectorAll('a[href]'), 0, maxItems).forEach(function (a) {
      out.links.push({ text: nameOf(a), href: a.href });
    });
    Array.prototype.slice.call(document.querySelectorAll('header,nav,main,aside,footer,[role=banner],[role=navigation],[role=main],[role=complementary],[role=contentinfo],[role=region][aria-label]'), 0, 20).forEach(function (l) {
      out.landmarks.push({ role: roleOf(l) === 'generic' ? l.tagName.toLowerCase() : roleOf(l), name: l.getAttribute('aria-label') || '' });
    });
    return out;
  },
  storage: function () {
    function dump(s) {
      var o = [];
      try { for (var i = 0; i < s.length && i < 200; i++) { var k = s.key(i); var v = s.getItem(k) || ''; o.push({ key: k, length: v.length, value: v }); } } catch (e) {}
      return o;
    }
    return { local: dump(localStorage), session: dump(sessionStorage) };
  },
  webVitals: function () {
    var r = reg();
    var nav = performance.getEntriesByType('navigation')[0];
    var paints = {};
    performance.getEntriesByType('paint').forEach(function (p) { paints[p.name] = Math.round(p.startTime); });
    var res = performance.getEntriesByType('resource');
    var slow = res.slice().sort(function (a, b) { return b.duration - a.duration; }).slice(0, 5).map(function (x) { return { name: x.name, duration_ms: Math.round(x.duration), transfer_size: x.transferSize, initiator_type: x.initiatorType }; });
    return {
      navigation: nav ? { type: nav.type, ttfb_ms: Math.round(nav.responseStart - nav.requestStart), dom_content_loaded_ms: Math.round(nav.domContentLoadedEventEnd), load_ms: Math.round(nav.loadEventEnd), transfer_size: nav.transferSize } : null,
      paint: paints,
      vitals: r.vitals ? { lcp_ms: r.vitals.lcp, cls: Math.round(r.vitals.cls * 1000) / 1000, long_tasks: r.vitals.longTasks, long_task_total_ms: Math.round(r.vitals.longTaskMs) } : null,
      resource_count: res.length,
      slowest_resources: slow
    };
  }
};
`;

/** Installed with addInitScript: collects LCP/CLS/long tasks per document. Plain JS for the same reason. */
export const VITALS_INIT = String.raw`(function () {
  try {
    var KEY = '__abr_registry__';
    if (!window[KEY]) Object.defineProperty(window, KEY, { value: { refs: new Map(), ids: new WeakMap(), vitals: null }, enumerable: false, configurable: false, writable: false });
    var v = window[KEY].vitals = { lcp: null, cls: 0, longTasks: 0, longTaskMs: 0 };
    new PerformanceObserver(function (l) { var e = l.getEntries(); var last = e[e.length - 1]; if (last) v.lcp = Math.round(last.startTime); }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { if (!e.hadRecentInput) v.cls += e.value; }); }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { v.longTasks++; v.longTaskMs += e.duration; }); }).observe({ type: 'longtask', buffered: true });
  } catch (e) {}
})();`;

const cache = new Map<string, (...args: unknown[]) => unknown>();

/** A serializable function `(arg) => api[name](null, arg)` for frame.evaluate(fn, arg). */
export function pageFn(name: string): (arg?: unknown) => unknown {
  const key = `p:${name}`;
  if (!cache.has(key)) cache.set(key, new Function('arg', `${INPAGE_LIB}\nreturn api.${name}(null, arg);`) as (arg?: unknown) => unknown);
  return cache.get(key)!;
}

/** A serializable function `(el, arg) => api[name](el, arg)` for elementHandle.evaluate(fn, arg). */
export function elementFn(name: string): (el: unknown, arg?: unknown) => unknown {
  const key = `e:${name}`;
  if (!cache.has(key)) cache.set(key, new Function('el', 'arg', `${INPAGE_LIB}\nreturn api.${name}(el, arg);`) as (el: unknown, arg?: unknown) => unknown);
  return cache.get(key)!;
}
