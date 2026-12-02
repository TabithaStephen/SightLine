/**
 * SIGHTLINE — content script
 *
 * Runs inside the external website. Its three jobs:
 *   1. HARVEST  — describe the visible form fields (labels, types, options).
 *   2. FILL     — write approved values in a way modern frameworks notice.
 *   3. VERIFY   — read the values back and report what truly landed, plus undo.
 *
 * SECURITY: this script accepts instructions ONLY from the Sightline extension
 * over chrome.runtime. It deliberately installs NO window/postMessage listener,
 * so the page it is running inside cannot drive it, approve anything on the
 * user's behalf, or learn what is in the user's profile.
 */

(() => {
  if (window.__sightlineInstalled) return;
  window.__sightlineInstalled = true;

  const ATTR = 'data-sightline-id';
  const STATE = 'data-sightline-state';
  let counter = 0;

  /** Original values, so Undo can put the page back exactly as it was. */
  const undoStack = new Map(); // sid -> { el, value, checked, hadAttr }

  /* ---------------------------------------------------------------- *
   * Visibility & eligibility
   * ---------------------------------------------------------------- */

  const SKIP_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'file', 'range', 'color']);

  function isVisible(el) {
    if (!el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    // Walk up for a collapsed/hidden ancestor.
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.hidden || p.getAttribute('aria-hidden') === 'true') return false;
      const pcs = getComputedStyle(p);
      if (pcs.display === 'none' || pcs.visibility === 'hidden') return false;
    }
    return true;
  }

  function isEligible(el) {
    const tag = el.tagName.toLowerCase();
    if (!['input', 'select', 'textarea'].includes(tag)) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.closest('#sightline-badge') || el.closest('#sightline-assistant-host')) return false;
    if (tag === 'input' && SKIP_TYPES.has((el.type || '').toLowerCase())) return false;
    return isVisible(el);
  }

  /* ---------------------------------------------------------------- *
   * Accessible name computation (a pragmatic subset of accname)
   * ---------------------------------------------------------------- */

  const txt = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  /** Strip the decoration sites put on labels: trailing asterisk or colon. */
  const labelText = (s) => txt(s).replace(/[\s*:]+$/, '').trim();

  function idRefText(el, attr) {
    const ids = txt(el.getAttribute(attr)).split(' ').filter(Boolean);
    return ids.map((id) => {
      const n = document.getElementById(id);
      return n ? txt(n.textContent) : '';
    }).filter(Boolean).join(' ');
  }

  function labelFor(el) {
    // 1. aria-labelledby
    const byRef = idRefText(el, 'aria-labelledby');
    if (byRef) return labelText(byRef);

    // 2. <label for="id">
    if (el.id) {
      const esc = (window.CSS && CSS.escape) ? CSS.escape(el.id) : el.id.replace(/"/g, '\\"');
      const l = document.querySelector(`label[for="${esc}"]`);
      if (l) return labelText(l.textContent);
    }
    // 3. wrapping <label>
    const wrap = el.closest('label');
    if (wrap) {
      const clone = wrap.cloneNode(true);
      clone.querySelectorAll('input, select, textarea').forEach((n) => n.remove());
      const t = labelText(clone.textContent);
      if (t) return t;
    }
    // 4. a fieldset legend, but only when the fieldset wraps this one control.
    //    Otherwise a section heading like "Professional background" would be
    //    handed out as the name of every field beneath it.
    const fs = el.closest('fieldset');
    if (fs && fs.querySelectorAll('input, select, textarea').length === 1) {
      const lg = fs.querySelector('legend');
      if (lg) {
        const t = labelText(lg.textContent);
        if (t) return t;
      }
    }
    // 5. nearest text in the same container (common in hand-rolled forms)
    const container = el.closest('div, p, li, td, section');
    if (container) {
      for (const node of container.querySelectorAll('label, span, div, p, strong, b')) {
        if (node.contains(el)) continue;
        if (node.querySelector('input, select, textarea')) continue;
        const t = labelText(node.textContent);
        if (t && t.length < 90) return t;
      }
    }
    return '';
  }

  /**
   * Name a radio group. Its real question usually sits above the choices, not
   * in any one radio's own label, and the enclosing fieldset may be a whole
   * section rather than this group.
   */
  function radioGroupLabel(members) {
    const first = members[0];
    const byRef = idRefText(first, 'aria-labelledby');
    if (byRef) return labelText(byRef);

    // A fieldset that holds exactly this group — its legend is the question.
    const fs = first.closest('fieldset');
    if (fs && fs.querySelectorAll('input, select, textarea').length === members.length) {
      const lg = fs.querySelector('legend');
      if (lg) {
        const t = labelText(lg.textContent);
        if (t) return t;
      }
    }

    // Climb to the smallest element containing every member of the group.
    let anc = first.parentElement;
    for (let i = 0; i < 8 && anc; i++) {
      if (members.every((m) => anc.contains(m))) break;
      anc = anc.parentElement;
    }
    if (!anc) return '';

    // Text immediately before the group is almost always its question.
    for (let sib = anc.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.querySelector('input, select, textarea')) continue;
      const t = labelText(sib.textContent);
      if (t && t.length < 160) return t;
    }
    // Otherwise, a label inside the container that is not one of the choices.
    for (const node of anc.querySelectorAll('label, legend, p, span, div')) {
      if (node.querySelector('input, select, textarea')) continue;
      if (members.some((m) => node.contains(m))) continue;
      const t = labelText(node.textContent);
      if (t && t.length < 160 && !members.some((m) => labelText(m.value) === t)) return t;
    }
    return '';
  }

  function sidOf(el) {
    let sid = el.getAttribute(ATTR);
    if (!sid) { sid = `sl-${++counter}-${Math.random().toString(36).slice(2, 7)}`; el.setAttribute(ATTR, sid); }
    return sid;
  }

  function elBySid(sid) {
    const esc = (window.CSS && CSS.escape) ? CSS.escape(sid) : sid;
    return document.querySelector(`[${ATTR}="${esc}"]`);
  }

  /* ---------------------------------------------------------------- *
   * 1. HARVEST
   * ---------------------------------------------------------------- */

  function harvest() {
    const all = [...document.querySelectorAll('input, select, textarea')].filter(isEligible);
    const fields = [];
    const seenRadioGroups = new Set();

    for (const el of all) {
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;

      // Collapse a radio group into a single logical field with choices.
      if (type === 'radio') {
        const gname = el.name || '';
        const key = `radio:${gname}`;
        if (!gname || seenRadioGroups.has(key)) continue;
        seenRadioGroups.add(key);
        const members = all.filter((x) => x.type === 'radio' && x.name === gname);
        const checked = members.find((m) => m.checked);
        fields.push({
          sid: sidOf(el), tag: 'input', type: 'radio',
          name: gname, id: el.id || '',
          label: radioGroupLabel(members),
          ariaLabel: txt(el.getAttribute('aria-label')),
          placeholder: '', autocomplete: txt(el.getAttribute('autocomplete')),
          title: txt(el.title), describedBy: idRefText(el, 'aria-describedby'),
          required: members.some((m) => m.required),
          maxLength: 0, groupName: gname,
          options: members.map((m) => ({ value: m.value, text: labelFor(m) || m.value })),
          currentValue: checked ? checked.value : '',
        });
        continue;
      }

      fields.push({
        sid: sidOf(el), tag, type,
        name: el.name || '', id: el.id || '',
        label: labelFor(el),
        ariaLabel: txt(el.getAttribute('aria-label')),
        placeholder: txt(el.placeholder),
        autocomplete: txt(el.getAttribute('autocomplete')),
        title: txt(el.title),
        describedBy: idRefText(el, 'aria-describedby'),
        required: !!el.required || el.getAttribute('aria-required') === 'true',
        maxLength: el.maxLength > 0 ? el.maxLength : 0,
        groupName: '',
        options: tag === 'select'
          ? [...el.options].slice(0, 400).map((o) => ({ value: o.value, text: txt(o.textContent) }))
          : [],
        currentValue: type === 'checkbox' ? (el.checked ? 'checked' : '') : txt(el.value),
      });
    }
    return fields;
  }

  /* ---------------------------------------------------------------- *
   * 2. FILL — framework-safe value writing
   * ---------------------------------------------------------------- */

  /** Bypass a framework's value shadowing so React/Vue/Angular see the change. */
  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    const own = Object.getOwnPropertyDescriptor(el, 'value');
    // React installs an own `value` property on the node; delete it so the
    // prototype setter (and React's change tracker) both run.
    if (own && own.configurable) { try { delete el.value; } catch { /* ignore */ } }
    if (desc?.set) desc.set.call(el, value); else el.value = value;
  }

  function fire(el, names) {
    for (const n of names) {
      const Ctor = n.startsWith('key') ? KeyboardEvent : n.startsWith('focus') || n === 'blur' ? FocusEvent : Event;
      let ev;
      try {
        ev = n === 'input'
          ? new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText' })
          : new Ctor(n, { bubbles: n !== 'focus' && n !== 'blur', composed: true });
      } catch { ev = new Event(n, { bubbles: true }); }
      el.dispatchEvent(ev);
    }
  }

  function remember(el, sid) {
    if (undoStack.has(sid)) return;
    undoStack.set(sid, {
      sid, value: el.value, checked: el.checked,
      hadState: el.getAttribute(STATE),
    });
  }

  function fillOne(item) {
    const el = elBySid(item.sid);
    const out = { sid: item.sid, name: item.name || '', expected: String(item.value ?? '') };
    if (!el) return { ...out, ok: false, reason: 'The field is no longer on the page' };
    if (el.disabled || el.readOnly) return { ...out, ok: false, reason: 'The page has locked this field' };
    if (!isVisible(el)) return { ...out, ok: false, reason: 'The field is no longer visible' };

    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.type || 'text').toLowerCase() : tag;

    // Sightline never touches these, whatever it is told.
    if (type === 'password' || type === 'file') return { ...out, ok: false, reason: 'Protected field type — refused' };

    remember(el, item.sid);
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }

    try {
      if (tag === 'select') {
        const want = String(item.value);
        const opt = [...el.options].find((o) => o.value === want)
          || [...el.options].find((o) => txt(o.textContent).toLowerCase() === want.toLowerCase());
        if (!opt) return { ...out, ok: false, reason: 'No matching option in the dropdown' };
        fire(el, ['focus']);
        setNativeValue(el, opt.value);
        el.selectedIndex = opt.index;
        fire(el, ['input', 'change', 'blur']);
        return { ...out, ok: true, actual: el.value, expected: opt.value };
      }

      if (type === 'radio') {
        const want = String(item.value);
        const members = [...document.querySelectorAll(`input[type="radio"][name="${(window.CSS && CSS.escape) ? CSS.escape(el.name) : el.name}"]`)];
        const target = members.find((m) => m.value === want) || members.find((m) => txt(labelFor(m)).toLowerCase() === want.toLowerCase());
        if (!target) return { ...out, ok: false, reason: 'No matching choice' };
        remember(target, item.sid);
        target.click(); // most faithful way to drive a radio in any framework
        if (!target.checked) { target.checked = true; fire(target, ['input', 'change']); }
        return { ...out, ok: !!target.checked, actual: target.checked ? target.value : '', reason: target.checked ? '' : 'The page rejected the choice' };
      }

      if (type === 'checkbox') {
        // Consent boxes are blocked upstream; this only runs for non-consent boxes.
        const want = /^(true|checked|yes|on|1)$/i.test(String(item.value));
        if (el.checked !== want) el.click();
        return { ...out, ok: el.checked === want, actual: el.checked ? 'checked' : '', expected: want ? 'checked' : '' };
      }

      // Text-like inputs and textareas
      fire(el, ['focus', 'focusin']);
      setNativeValue(el, '');
      fire(el, ['input']);
      setNativeValue(el, String(item.value));
      fire(el, ['keydown', 'input', 'keyup', 'change', 'blur', 'focusout']);
      return { ...out, ok: true, actual: el.value };
    } catch (err) {
      return { ...out, ok: false, reason: `Could not write to the field (${String(err?.message || err).slice(0, 80)})` };
    }
  }

  /* ---------------------------------------------------------------- *
   * 3. VERIFY — read it back and tell the truth about what landed
   * ---------------------------------------------------------------- */

  function verify(results) {
    const filled = [], failed = [], mismatched = [];

    for (const r of results) {
      if (!r.ok) { failed.push({ sid: r.sid, name: r.name, expected: r.expected, actual: '', reason: r.reason || 'Unknown problem' }); continue; }
      const el = elBySid(r.sid);
      const actual = !el ? '' : el.type === 'checkbox' ? (el.checked ? 'checked' : '')
        : el.type === 'radio' ? (el.checked ? el.value : (document.querySelector(`input[name="${el.name}"]:checked`)?.value || ''))
        : String(el.value ?? '');

      const same = txt(actual) === txt(r.expected);
      // A page may legitimately reformat (phone masks, date pickers): accept if
      // the significant characters survived.
      const loose = actual.replace(/[^a-z0-9@.]/gi, '').toLowerCase() === String(r.expected).replace(/[^a-z0-9@.]/gi, '').toLowerCase();

      if (same || loose) {
        filled.push({ sid: r.sid, name: r.name, expected: r.expected, actual, reason: same ? '' : 'The page reformatted the value' });
        if (el) el.setAttribute(STATE, 'filled');
      } else if (actual) {
        mismatched.push({ sid: r.sid, name: r.name, expected: r.expected, actual, reason: 'The page changed the value after it was entered' });
        if (el) el.setAttribute(STATE, 'failed');
      } else {
        failed.push({ sid: r.sid, name: r.name, expected: r.expected, actual: '', reason: 'The field was empty when checked again' });
        if (el) el.setAttribute(STATE, 'failed');
      }
    }
    return { kind: 'fill', filled, failed, mismatched };
  }

  function markProtected(sids) {
    for (const sid of sids || []) elBySid(sid)?.setAttribute(STATE, 'protected');
  }

  function undoAll() {
    const restored = [];
    for (const [sid, snap] of undoStack) {
      const el = elBySid(sid);
      if (!el) continue;
      try {
        if (el.type === 'checkbox' || el.type === 'radio') {
          if (el.checked !== snap.checked) el.click();
        } else {
          fire(el, ['focus']);
          setNativeValue(el, snap.value ?? '');
          fire(el, ['input', 'change', 'blur']);
        }
        if (snap.hadState) el.setAttribute(STATE, snap.hadState); else el.removeAttribute(STATE);
        restored.push({ sid, name: labelFor(el) || el.name || '', expected: snap.value ?? '', actual: String(el.value ?? '') });
      } catch { /* leave it be */ }
    }
    undoStack.clear();
    return { kind: 'undo', filled: restored, failed: [], mismatched: [] };
  }

  function clearMarks() {
    document.querySelectorAll(`[${STATE}]`).forEach((el) => el.removeAttribute(STATE));
  }

  /* ---------------------------------------------------------------- *
   * On-page status badge (also an aria-live region for screen readers)
   * ---------------------------------------------------------------- */

  let badge;
  function setBadge(title, sub, tone = '') {
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'sightline-badge';
      badge.setAttribute('role', 'status');
      badge.setAttribute('aria-live', 'polite');
      badge.innerHTML = '<span class="sl-dot"></span><span class="sl-text"></span>';
      (document.body || document.documentElement).appendChild(badge);
    }
    badge.className = tone ? `sl-${tone}` : '';
    badge.querySelector('.sl-text').innerHTML =
      `${escapeHtml(title)}${sub ? `<span class="sl-sub">${escapeHtml(sub)}</span>` : ''}`;
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function removeBadge() { badge?.remove(); badge = null; }

  /* ---------------------------------------------------------------- *
   * Focus tracking
   *
   * So that "what is this field?" has a referent. Only the field's own
   * Sightline id is reported — never its contents, and never anything about
   * the rest of the page.
   * ---------------------------------------------------------------- */

  let focusTracking = false;
  let lastReportedSid = null;

  function reportFocus(el) {
    const sid = el && el.getAttribute ? el.getAttribute(ATTR) : null;
    if (sid === lastReportedSid) return;
    lastReportedSid = sid;
    try {
      chrome.runtime.sendMessage({ type: 'SL_FOCUS', sid: sid || null });
    } catch { /* the worker may be asleep; the next focus will try again */ }
  }

  function startFocusTracking() {
    if (focusTracking) return;
    focusTracking = true;
    document.addEventListener('focusin', (e) => reportFocus(e.target), true);
    document.addEventListener('click', (e) => {
      const f = e.target?.closest?.('input, select, textarea');
      if (f) reportFocus(f);
    }, true);
  }

  /* ---------------------------------------------------------------- *
   * Message handling — extension only. No page listeners, by design.
   * ---------------------------------------------------------------- */

  /**
   * Shared with the in-page assistant (extension/assistant.js), which runs in
   * the same isolated world. The page itself cannot reach any of this.
   */
  window.__sightline = {
    harvest,
    focusField(sid) {
      const el = elBySid(sid);
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }
      try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
      return true;
    },
    currentFieldSid() {
      const a = document.activeElement;
      return a?.getAttribute?.(ATTR) || lastReportedSid || null;
    },
  };

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    // Only messages from our own extension reach this listener.
    try {
      switch (msg?.type) {
        case 'SL_PING':
          reply({ ok: true, url: location.href, title: document.title });
          return true;

        case 'SL_SCAN': {
          const fields = harvest();
          startFocusTracking();
          setBadge('Sightline is reading this page', `${fields.length} field${fields.length === 1 ? '' : 's'} found · nothing filled yet`);
          reply({ ok: true, fields, pageUrl: location.href, pageTitle: document.title });
          return true;
        }

        case 'SL_FILL': {
          const plan = Array.isArray(msg.plan) ? msg.plan : [];
          setBadge('Filling approved fields…', `${plan.length} field${plan.length === 1 ? '' : 's'}`);
          const results = plan.map(fillOne);
          const report = verify(results);
          markProtected(msg.protectedSids);
          const ok = report.filled.length;
          setBadge(
            ok ? `${ok} field${ok === 1 ? '' : 's'} filled` : 'Nothing could be filled',
            report.failed.length || report.mismatched.length
              ? `${report.failed.length + report.mismatched.length} needs your attention · never submitted`
              : 'Review it, then submit yourself when ready',
            ok && !report.failed.length && !report.mismatched.length ? 'ok' : 'warn',
          );
          reply({ ok: true, report });
          return true;
        }

        case 'SL_UNDO': {
          const report = undoAll();
          clearMarks();
          setBadge('Undone', `${report.filled.length} field${report.filled.length === 1 ? '' : 's'} put back as they were`, 'ok');
          reply({ ok: true, report });
          return true;
        }

        case 'SL_STOP':
          clearMarks();
          undoStack.clear();
          removeBadge();
          reply({ ok: true });
          return true;

        case 'SL_HIGHLIGHT': {
          // Draw the user's attention to one field the assistant is discussing.
          const el = elBySid(msg.sid);
          if (el) {
            try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }
            if (msg.focus !== false) { try { el.focus({ preventScroll: true }); } catch { /* ignore */ } }
          }
          reply({ ok: !!el });
          return true;
        }

        case 'SL_STATUS':
          setBadge(msg.title || 'Sightline', msg.sub || '', msg.tone || '');
          reply({ ok: true });
          return true;

        default:
          reply({ ok: false, error: 'unknown_message' });
          return true;
      }
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err) });
      return true;
    }
  });
})();
