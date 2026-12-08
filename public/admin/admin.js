'use strict';
/**
 * Verwaltung der Kantinen-App (Cloudflare-Version).
 * Anmeldung über Cloudflare Access; Lesen/Schreiben prüft immer der Server.
 * Daten werden nur über textContent/DOM eingesetzt, nie als HTML.
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const X = () => window.KantineExcel;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  let me = { darfSchreiben: false };

  async function api(path, options = {}) {
    let res;
    try {
      res = await fetch(path, {
        credentials: 'same-origin',
        headers: options.body ? { 'Content-Type': 'application/json' } : {},
        ...options,
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch {
      return { ok: false, error: 'Keine Verbindung zum Server.' };
    }
    if (res.status === 401) { gate('Deine Anmeldung ist abgelaufen. Bitte neu anmelden.'); return { ok: false, error: 'Bitte neu anmelden.' }; }
    return res.json().catch(() => ({ ok: false, error: 'Unerwartete Antwort.' }));
  }

  const de = (iso) => (iso ? iso.split('-').reverse().join('.') : '');
  const deShort = (iso) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.` : '');
  const dateTimeDe = (ts) => {
    if (!ts) return '';
    const d = new Date(ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`);
    return d.toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
  const monthName = (m) => `${['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'][Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

  /** Datei herunterladen; am iPad Teilen-Menü. Muss direkt aus einem Tipp aufgerufen werden. */
  async function shareOrDownload(file) {
    const touch = navigator.maxTouchPoints > 1 && /Mac|iPad|iPhone/.test(navigator.userAgent);
    if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: file.name }); return 'geteilt'; } catch (err) { if (err && err.name === 'AbortError') return null; }
    }
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: file.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return 'heruntergeladen';
  }

  // ---------- Anmeldung ----------
  function gate(text, actions = true) {
    $('view-app').hidden = true;
    $('view-gate').hidden = false;
    $('gate-text').textContent = text;
    $('gate-actions').hidden = !actions;
  }

  async function start() {
    let res;
    try { res = await fetch('/api/admin/me', { credentials: 'same-origin' }); } catch { return gate('Keine Verbindung zum Server.'); }
    const r = await res.json().catch(() => ({}));
    if (res.status === 401) return gate('Du bist nicht angemeldet. Bitte die Verwaltung über die geschützte Adresse öffnen und mit dem Code aus deinem Postfach anmelden.');
    if (!res.ok || !r.ok) return gate(r.error || 'Die Verwaltung ist noch nicht vollständig eingerichtet.');
    if (!r.darfLesen) return gate(`Für ${r.user.email} ist die Verwaltung nicht freigegeben. Bitte bei der Direktion melden.`);
    me = r;
    $('me').textContent = r.user.email;
    document.documentElement.classList.toggle('readonly', !r.darfSchreiben);
    $('readonly-banner').hidden = r.darfSchreiben;
    for (const el of document.querySelectorAll('[data-write]')) if (!r.darfSchreiben) { el.hidden = true; if ('disabled' in el) el.disabled = true; }
    $('view-gate').hidden = true;
    $('view-app').hidden = false;
    route();
  }

  // ---------- Navigation ----------
  const tabs = ['buchungen', 'mitarbeitende', 'settings', 'protokoll'];
  function route() {
    const tab = tabs.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'buchungen';
    for (const t of tabs) {
      $(`tab-${t}`).hidden = t !== tab;
      const link = document.querySelector(`[data-tab="${t}"]`);
      if (t === tab) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    }
    if (tab === 'buchungen') loadBookingsTab();
    if (tab === 'mitarbeitende') loadEmployeesTab();
    if (tab === 'settings') loadSettings();
    if (tab === 'protokoll') loadAudit();
  }
  window.addEventListener('hashchange', route);

  // ---------- Status und Monatsabrechnung ----------
  let status = null;
  async function loadStatus() {
    const s = await api('/api/admin/status');
    if (!s.ok) return null;
    status = s;
    $('st-meals').textContent = s.meals;
    $('st-guests').textContent = `seit ${de(s.periodFrom)} · ${s.guests} Gästeessen · ${s.groupMeals} Gruppenessen`;
    const quelle = s.source === 'gastromatic'
      ? (s.sync.at ? `Gastromatic · ${s.sync.status === 'ok' ? 'OK' : 'Fehler'} ${dateTimeDe(s.sync.at)}` : 'Gastromatic · noch kein Abgleich')
      : (s.importAt ? `Datei · ${dateTimeDe(s.importAt)}` : 'noch nicht importiert');
    $('st-emp').textContent = `${s.employees} mit PIN · ${quelle}`;
    $('st-export').textContent = s.lastExport ? `${s.lastExport.month === 'all' ? 'Alle Daten' : monthName(s.lastExport.month)} · ${dateTimeDe(s.lastExport.at)}` : 'noch keiner';
    $('st-next').textContent = de(s.nextSend);
    $('lx-due').hidden = !s.exportDue;
    $('lx-due').textContent = `Die Abrechnung für ${s.dueLabel} ist fällig. Bitte unten exportieren und an HR geben.`;
    return s;
  }

  const lastCell = (ts) => (ts ? dateTimeDe(ts) : h('span', { class: 'never' }, 'noch nie'));
  async function renderMonths() {
    const m = await api('/api/admin/months');
    if (!m.ok) return;
    $('lx-rows').replaceChildren(...m.rows.map((r) => h('tr', {},
      h('td', { class: 'nowrap' }, r.label, r.current ? h('span', { class: 'current' }, ' (läuft noch)') : null),
      h('td', { class: 'num' }, String(r.meals)),
      h('td', { class: 'num' }, String(r.guests)),
      h('td', { class: 'num' }, String(r.groups)),
      h('td', { class: 'nowrap' }, r.current && !r.lastExport ? '–' : lastCell(r.lastExport)),
      h('td', { class: 'action' }, exportButton(r.month, r.label)))));
    $('lx-all-meals').textContent = String(m.total.meals);
    $('lx-all-guests').textContent = String(m.total.guests);
    $('lx-all-groups').textContent = String(m.total.groups);
    $('lx-all-last').replaceChildren(m.total.lastExport ? dateTimeDe(m.total.lastExport) : '–');
    $('lx-empty').hidden = m.rows.length > 0;
    $('lx-all').disabled = m.rows.length === 0;
  }

  async function buildFile(query, name) {
    const d = await api(`/api/admin/export-daten?${query}`);
    if (!d.ok) throw new Error(d.error || 'Export fehlgeschlagen.');
    if (d.empty) return { empty: true, message: d.message };
    const { buffer, counts } = await X().buildWorkbook(d);
    return { from: d.from, to: d.to, counts, file: new File([buffer], name(d), { type: X().XLSX_TYPE }) };
  }

  async function runExport(btn, key, label) {
    const original = btn.textContent;
    btn.disabled = true; btn.textContent = 'Erstelle …';
    $('lx-result').textContent = '';
    try {
      const built = await buildFile(`key=${encodeURIComponent(key)}`, (d) => (key === 'all' ? `Kantine_alle_Daten_bis_${d.to}.xlsx` : `Kantine_${key}${key === todayIso().slice(0, 7) ? `_Stand_${d.to}` : ''}.xlsx`));
      if (built.empty) { $('lx-result').textContent = built.message; return; }
      const how = await shareOrDownload(built.file);
      if (!how) { $('lx-result').textContent = 'Export abgebrochen.'; return; }
      if (me.darfSchreiben) await api('/api/admin/exports', { method: 'POST', body: { key, from: built.from, to: built.to, counts: built.counts, how } });
      $('lx-result').textContent = `${label}: ${built.counts.bookings} Essen, ${built.counts.guests} Gästeessen und ${built.counts.groupMeals} Gruppenessen exportiert (${how}).`;
      loadStatus(); renderMonths();
    } catch (err) {
      $('lx-result').textContent = `Fehler: ${err.message}`;
    } finally {
      btn.disabled = false; btn.textContent = original;
    }
  }
  function exportButton(key, label) {
    const b = h('button', { class: 'btn', type: 'button' }, 'Exportieren');
    b.addEventListener('click', () => runExport(b, key, label));
    return b;
  }
  $('lx-all').addEventListener('click', () => runExport($('lx-all'), 'all', 'Alle Daten'));

  $('download').addEventListener('click', async () => {
    const btn = $('download');
    btn.disabled = true;
    try {
      const built = await buildFile(new URLSearchParams({ from: $('f-from').value, to: $('f-to').value }).toString(), (d) => `Kantine_${d.from}_bis_${d.to}.xlsx`);
      if (built.empty) alert(built.message); else await shareOrDownload(built.file);
    } catch (err) { alert(err.message); } finally { btn.disabled = false; }
  });

  // ---------- Buchungen ----------
  let companiesLoaded = false;
  let filtersInitialised = false;

  async function loadBookingsTab() {
    const s = await loadStatus();
    if (!filtersInitialised && s) { $('f-from').value = s.periodFrom; $('f-to').value = todayIso(); filtersInitialised = true; }
    if (!companiesLoaded) {
      const c = await api('/api/admin/companies');
      if (c.ok) { $('f-company').replaceChildren(h('option', { value: '' }, 'Alle'), ...c.rows.map((r) => h('option', { value: r.id }, r.name))); companiesLoaded = true; }
    }
    renderMonths();
    loadBookings();
  }

  async function loadBookings() {
    const p = new URLSearchParams({ from: $('f-from').value, to: $('f-to').value, company: $('f-company').value, type: $('f-type').value, q: $('f-q').value });
    const r = await api(`/api/admin/bookings?${p}`);
    if (!r.ok) return;
    $('rows').replaceChildren(...r.rows.map(bookingRow));
    $('rows-empty').hidden = r.rows.length > 0;
    const o = await api(`/api/admin/offline-rejected?${new URLSearchParams({ from: $('f-from').value, to: $('f-to').value })}`);
    const rows = o.ok ? o.rows : [];
    $('offline-rejected').hidden = rows.length === 0;
    $('offline-rows').replaceChildren(...rows.map((x) => h('tr', {},
      h('td', { class: 'nowrap' }, deShort(x.date || '')), h('td', {}, x.time || ''), h('td', {}, x.staff_number || '–'),
      h('td', { class: 'nowrap' }, x.last_name ? `${x.last_name}, ${x.first_name}` : '–'), h('td', {}, x.reason_text))));
  }

  function kindLabel(r, sep) {
    if (r.kind === 'meal') return 'Essen';
    if (r.kind === 'group') return `Gruppe${sep}${r.group_name} (${r.count} Essen)`;
    return `Gast${sep}${r.guest_name}`;
  }

  function bookingRow(r) {
    const notes = [];
    if (r.kind === 'meal' && r.punch_checked === 0) notes.push(h('span', { class: 'tag warn' }, 'Stempelung nicht geprüft'));
    if (r.source === 'admin') notes.push(h('span', { class: 'tag green' }, `Nachgetragen · ${r.comment || ''}`));
    if (r.source === 'offline') notes.push(h('span', { class: 'tag warn' }, 'Offline erfasst'));
    if (r.kind === 'guest') notes.push(h('span', { class: 'small' }, `${r.paying_company} · ${r.reason}`));
    if (r.kind === 'group') notes.push(h('span', { class: 'small' }, `${r.paying_company}${r.note ? ` · ${r.note}` : ''}`));
    if (r.cancelled_at) notes.push(h('span', { class: 'tag grey' }, `Storniert · ${r.cancel_comment || ''}`));
    const action = r.cancelled_at
      ? h('span', { class: 'small muted' }, r.cancelled_by || '')
      : (me.darfSchreiben ? h('button', { class: 'link', type: 'button', onclick: () => openCancel(r) }, 'Stornieren') : '');
    return h('tr', { class: r.cancelled_at ? 'cancelled' : '' },
      h('td', { class: 'nowrap' }, deShort(r.date)), h('td', {}, r.time), h('td', {}, r.staff_number || ''),
      h('td', { class: 'name nowrap' }, `${r.last_name}, ${r.first_name}`), h('td', {}, r.company),
      h('td', {}, kindLabel(r, ' · ')), h('td', {}, notes), h('td', {}, action));
  }

  let filterTimer;
  $('filters').addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(loadBookings, 250); });
  $('filters').addEventListener('submit', (e) => e.preventDefault());

  let cancelTarget = null;
  function openCancel(r) {
    cancelTarget = r;
    $('cancel-what').textContent = `${de(r.date)} ${r.time} · ${r.first_name} ${r.last_name} · ${kindLabel(r, ' ')}`;
    $('cancel-comment').value = '';
    $('cancel-error').hidden = true;
    $('dlg-cancel').showModal();
  }
  $('cancel-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const path = { meal: 'bookings', guest: 'guests', group: 'groups' }[cancelTarget.kind];
    const r = await api(`/api/admin/${path}/${cancelTarget.id}/cancel`, { method: 'POST', body: { comment: $('cancel-comment').value } });
    if (!r.ok) { $('cancel-error').textContent = r.error; $('cancel-error').hidden = false; return; }
    $('dlg-cancel').close();
    loadBookingsTab();
  });

  let addEmployee = null;
  $('open-add').addEventListener('click', () => {
    addEmployee = null;
    $('add-search').value = ''; $('add-results').replaceChildren(); $('add-picked').textContent = '';
    $('add-date').value = todayIso(); $('add-date').max = todayIso();
    $('add-comment').value = ''; $('add-error').hidden = true;
    $('dlg-add').showModal();
  });
  let searchTimer;
  $('add-search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = $('add-search').value.trim();
      if (q.length < 2) { $('add-results').replaceChildren(); return; }
      const r = await api(`/api/admin/employees?q=${encodeURIComponent(q)}`);
      $('add-results').replaceChildren(...(r.rows || []).slice(0, 20).map((e) => h('li', {}, h('button', {
        type: 'button',
        onclick: () => {
          addEmployee = e;
          $('add-picked').textContent = `Ausgewählt: ${e.last_name}, ${e.first_name} (${e.staff_number || 'ohne Nr.'}) · ${e.company}${e.is_active ? '' : ' · gesperrt'}`;
          $('add-results').replaceChildren();
        },
      }, `${e.last_name}, ${e.first_name} · ${e.staff_number || '–'} · ${e.company}${e.is_active ? '' : ' (gesperrt)'}`))));
    }, 200);
  });
  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('add-error');
    if (!addEmployee) { err.textContent = 'Bitte einen Mitarbeiter auswählen.'; err.hidden = false; return; }
    const r = await api('/api/admin/bookings', { method: 'POST', body: { employeeId: addEmployee.id, date: $('add-date').value, time: $('add-time').value, comment: $('add-comment').value } });
    if (!r.ok) { err.textContent = r.error; err.hidden = false; return; }
    $('dlg-add').close();
    loadBookingsTab();
  });
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

  // ---------- Mitarbeitende ----------
  async function loadEmployeesTab() {
    const [s, st] = await Promise.all([api('/api/admin/settings'), loadStatus()]);
    if (!s.ok || !st) return;
    const src = s.settings.employee_source;
    for (const r of document.querySelectorAll('input[name="source"]')) { r.checked = r.value === src; r.disabled = !me.darfSchreiben; }
    $('card-import').hidden = src !== 'datei';
    $('mi-status').textContent = src === 'gastromatic'
      ? `${st.employees} Mitarbeitende mit PIN · Quelle: Gastromatic`
      : `${st.employees} Mitarbeitende mit PIN${st.importAt ? ` · zuletzt importiert ${dateTimeDe(st.importAt)}${st.importFile ? ` aus „${st.importFile}“` : ''}` : ' · noch keine Datei importiert'}`;
    $('s-punch').checked = s.settings.punch_check === '1';
    $('s-punch').disabled = !me.darfSchreiben || src !== 'gastromatic';
    $('g-setup').textContent = s.settings.gastromatic_configured
      ? 'Zugangsdaten sind im Worker hinterlegt.'
      : 'Noch nicht eingerichtet: Im Cloudflare-Worker unter Einstellungen → Variablen und Geheimnisse GASTROMATIC_CLIENT_ID (Text) und GASTROMATIC_CLIENT_SECRET (Geheimnis) anlegen.';
    $('g-test').disabled = !me.darfSchreiben || !s.settings.gastromatic_configured;
    $('g-sync').disabled = !me.darfSchreiben || !s.settings.gastromatic_configured || src !== 'gastromatic';
    $('g-status').replaceChildren(
      h('span', { class: `light ${st.sync.status === 'ok' ? 'ok' : 'err'}`, 'aria-hidden': 'true' }),
      st.sync.at ? `${st.sync.status === 'ok' ? 'Letzter Abgleich' : 'Abgleich fehlgeschlagen'}: ${dateTimeDe(st.sync.at)}${st.sync.error ? ` · ${st.sync.error}` : ''}` : 'Noch kein Abgleich',
    );
    loadEmployees();
  }

  for (const radio of document.querySelectorAll('input[name="source"]')) {
    radio.addEventListener('change', async () => {
      const text = radio.value === 'gastromatic'
        ? 'Auf Gastromatic umstellen? Beim nächsten Abgleich wird die Liste aus Gastromatic übernommen; wer dort fehlt, kann nicht mehr buchen.'
        : 'Auf Datei-Import umstellen? Der nächtliche Gastromatic-Abgleich und die Stempelprüfung werden ausgeschaltet.';
      if (!confirm(text)) { loadEmployeesTab(); return; }
      const body = radio.value === 'datei' ? { employee_source: 'datei', punch_check: '0' } : { employee_source: 'gastromatic' };
      const r = await api('/api/admin/settings', { method: 'PUT', body });
      $('mi-source-result').textContent = r.ok ? 'Gespeichert.' : r.error;
      loadEmployeesTab();
    });
  }
  $('s-punch').addEventListener('change', async () => {
    const r = await api('/api/admin/settings', { method: 'PUT', body: { punch_check: $('s-punch').checked ? '1' : '0' } });
    $('g-result').textContent = r.ok ? `Stempelprüfung ${$('s-punch').checked ? 'eingeschaltet' : 'ausgeschaltet'}.` : r.error;
  });
  $('g-test').addEventListener('click', async () => {
    $('g-result').textContent = 'Frage Gastromatic ab (es wird nichts gespeichert) …';
    $('g-probe').hidden = true;
    const r = await api('/api/admin/gastromatic/pruefen', { method: 'POST' });
    if (!r.ok) { $('g-result').textContent = `Fehler: ${r.error}`; return; }
    const e = r.ergebnis;
    $('g-result').textContent = `Verbindung OK · ${e.gesellschaften} Gesellschaft(en), ${e.mitarbeitende} Mitarbeitende, davon ${e.aktiv_mit_terminal_pin} aktiv mit Terminal-PIN. Die Übersicht unten enthält keine Namen und keine PINs.`;
    $('g-probe').textContent = JSON.stringify(e, null, 2);
    $('g-probe').hidden = false;
  });
  $('g-sync').addEventListener('click', async () => {
    if (!confirm('Mitarbeiterliste jetzt aus Gastromatic übernehmen? Wer dort fehlt, kann nicht mehr buchen.')) return;
    $('g-result').textContent = 'Gleiche ab …';
    const r = await api('/api/admin/gastromatic/sync', { method: 'POST' });
    $('g-result').textContent = r.ok ? `${r.employees} Mitarbeitende übernommen, davon ${r.withPin} mit Terminal-PIN, aus ${r.companies} Gesellschaft(en).` : `Fehler: ${r.error}`;
    companiesLoaded = false;
    loadEmployeesTab();
  });

  // Datei-Import: Vorschau, dann übernehmen
  let pending = null;
  function report(r) {
    const parts = [];
    const s = r.summary;
    if (s) {
      parts.push(h('p', {}, h('strong', {}, `${s.total} Personen erkannt`), ` · ${s.active} aktiv · ${s.withPin} mit PIN · ${s.added} neu · ${s.deactivated} werden gesperrt (fehlen in der Liste)`));
      if (s.companies.length) parts.push(h('p', { class: 'small' }, `Gesellschaften: ${s.companies.join(', ')}`));
    }
    if (r.errors && r.errors.length) parts.push(h('p', { class: 'error small' }, 'Bitte die Datei korrigieren und erneut auswählen:'), h('ul', { class: 'report err' }, r.errors.slice(0, 30).map((t) => h('li', {}, t))));
    if (r.warnings && r.warnings.length) parts.push(h('ul', { class: 'report warn' }, r.warnings.slice(0, 30).map((t) => h('li', {}, t))));
    $('li-report').replaceChildren(...parts);
    $('li-report').hidden = false;
  }
  function resetImport(text) { pending = null; $('li-apply').hidden = true; $('li-discard').hidden = true; if (text !== undefined) $('li-result').textContent = text; }
  $('li-file').addEventListener('change', async () => {
    const file = $('li-file').files[0];
    $('li-file').value = '';
    if (!file) return;
    resetImport(`Prüfe „${file.name}“ …`);
    try {
      const data = await X().readEmployees(file);
      const r = await api('/api/admin/import', { method: 'POST', body: { ...data, file: file.name, apply: false } });
      if (!r.summary) { $('li-report').hidden = true; $('li-result').textContent = `Fehler: ${r.error}`; return; }
      report(r);
      if (r.ok) { pending = { ...data, file: file.name }; $('li-apply').hidden = false; $('li-discard').hidden = false; $('li-result').textContent = 'Vorschau – noch nichts übernommen.'; }
      else $('li-result').textContent = '';
    } catch (err) { $('li-report').hidden = true; $('li-result').textContent = `Fehler: ${err.message}`; }
  });
  $('li-discard').addEventListener('click', () => { $('li-report').hidden = true; resetImport('Verworfen.'); });
  $('li-apply').addEventListener('click', async () => {
    if (!pending) return;
    $('li-apply').disabled = true;
    const r = await api('/api/admin/import', { method: 'POST', body: { ...pending, apply: true } });
    $('li-apply').disabled = false;
    if (r.summary) report(r);
    if (r.applied) { resetImport('Mitarbeiterliste übernommen.'); companiesLoaded = false; loadEmployeesTab(); }
    else $('li-result').textContent = r.error ? `Fehler: ${r.error}` : 'Nicht übernommen.';
  });
  $('li-template').addEventListener('click', async () => {
    try { await shareOrDownload(await X().template()); } catch (err) { $('li-result').textContent = `Fehler: ${err.message}`; }
  });

  async function loadEmployees() {
    const r = await api(`/api/admin/employees?q=${encodeURIComponent($('li-search').value)}`);
    if (!r.ok) return;
    $('li-rows').replaceChildren(...r.rows.map((e) => {
      const del = me.darfSchreiben ? h('button', {
        class: 'link danger-link', type: 'button',
        onclick: async () => {
          if (!confirm(`${e.first_name} ${e.last_name} löschen? Die Person kann danach nicht mehr buchen. Bereits gebuchte Essen bleiben für die Abrechnung erhalten.`)) return;
          const res = await api(`/api/admin/employees/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
          $('li-del-result').textContent = res.ok ? `${e.first_name} ${e.last_name} gelöscht.${res.keptForBookings ? ' Die bisherigen Buchungen bleiben in der Abrechnung, bis die Löschfrist abläuft.' : ''}` : res.error;
          loadEmployees();
        },
      }, 'Löschen') : '';
      return h('tr', {},
        h('td', {}, e.staff_number || ''), h('td', { class: 'nowrap' }, `${e.last_name}, ${e.first_name}`), h('td', {}, e.company),
        h('td', {}, e.is_active ? (e.has_pin ? 'aktiv' : 'aktiv, ohne PIN') : 'gesperrt'), h('td', {}, del));
    }));
    // Nur Gesellschaften aus der aktuellen Mitarbeiterliste
    const c = await api('/api/admin/companies?aktiv=1');
    if (c.ok) {
      const sel = $('ea-company');
      const vorher = sel.value;
      sel.replaceChildren(h('option', { value: '' }, 'Gesellschaft auswählen'), ...c.rows.map((x) => h('option', { value: x.name }, x.name)));
      if (c.rows.some((x) => x.name === vorher)) sel.value = vorher;
      else if (c.rows.length === 1) sel.value = c.rows[0].name;
    }
  }
  let listTimer;
  $('li-search').addEventListener('input', () => { clearTimeout(listTimer); listTimer = setTimeout(loadEmployees, 200); });

  $('ea-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const r = await api('/api/admin/employees', { method: 'POST', body: { first_name: $('ea-first').value, last_name: $('ea-last').value, staff_number: $('ea-nr').value, pin: $('ea-pin').value, company: $('ea-company').value } });
    $('ea-result').textContent = r.ok ? `${r.name} ${r.revived ? 'wieder aktiviert' : 'hinzugefügt'} – kann jetzt am Tablet buchen.` : r.error;
    if (r.ok) { for (const id of ['ea-first', 'ea-last', 'ea-nr', 'ea-pin', 'ea-company']) $(id).value = ''; companiesLoaded = false; loadEmployeesTab(); }
  });

  // ---------- Settings ----------
  const lists = { paying_companies: [], reasons: [] };
  let dirty = false;
  const markDirty = () => { dirty = true; $('save-state').textContent = 'Ungespeicherte Änderungen'; };

  function renderList(key) {
    const ul = $(`s-${key}`);
    ul.replaceChildren(...lists[key].map((item, i) => h('li', {}, h('span', {}, item),
      me.darfSchreiben ? h('button', { class: 'link', type: 'button', onclick: () => { lists[key].splice(i, 1); renderList(key); markDirty(); } }, 'Entfernen') : '')));
    if (!lists[key].length) ul.append(h('li', { class: 'empty-item' }, 'Noch keine Einträge'));
  }
  for (const btn of document.querySelectorAll('[data-add]')) {
    const key = btn.dataset.add;
    const input = $(`s-${key}-new`);
    const add = () => { const v = input.value.trim(); if (!v || lists[key].includes(v)) return; lists[key].push(v); input.value = ''; renderList(key); markDirty(); };
    btn.addEventListener('click', add);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  }

  async function loadSettings() {
    const r = await api('/api/admin/settings');
    if (!r.ok) return;
    const s = r.settings;
    const sel = $('s-send-day');
    if (!sel.options.length) for (let d = 1; d <= 28; d++) sel.append(h('option', { value: d }, `${d}. des Monats`));
    sel.value = s.send_day;
    $('s-sounds').checked = s.sounds_enabled !== '0';
    $('s-retention').value = s.retention_months;
    $('kiosk-url').value = s.kiosk_url || '';
    for (const k of Object.keys(lists)) { lists[k] = s[k] || []; renderList(k); }
    for (const id of ['s-send-day', 's-sounds', 's-retention']) $(id).disabled = !me.darfSchreiben;
    dirty = false;
    $('save-state').textContent = '';
    if (!privacyDirty) loadPrivacy();
  }
  for (const id of ['s-send-day', 's-sounds', 's-retention']) { $(id).addEventListener('input', markDirty); $(id).addEventListener('change', markDirty); }

  $('save-settings').addEventListener('click', async () => {
    const r = await api('/api/admin/settings', { method: 'PUT', body: {
      send_day: Number($('s-send-day').value), sounds_enabled: $('s-sounds').checked ? '1' : '0',
      retention_months: Number($('s-retention').value), ...lists,
    } });
    if (r.ok) { dirty = false; await loadSettings(); }
    $('save-state').textContent = r.ok ? 'Gespeichert' : r.error;
  });
  $('copy-kiosk').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('kiosk-url').value); $('copy-kiosk').textContent = 'Kopiert'; } catch { $('kiosk-url').select(); }
    setTimeout(() => { $('copy-kiosk').textContent = 'Kopieren'; }, 2000);
  });
  $('kiosk-new').addEventListener('click', async () => {
    if (!confirm('Neuen Freischalt-Link erzeugen? Alle bisher freigeschalteten Tablets können dann nicht mehr buchen, bis sie den neuen Link geöffnet haben.')) return;
    const r = await api('/api/admin/kiosk-link', { method: 'POST' });
    if (r.ok) $('kiosk-url').value = r.settings.kiosk_url;
  });

  $('lr-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!confirm('Wirklich ALLE Buchungen, Gästeessen, Gruppen und Exporte löschen? Mitarbeitende bleiben erhalten.')) return;
    const r = await api('/api/admin/reset-bookings', { method: 'POST', body: { confirm: $('lr-confirm').value } });
    $('lr-result').textContent = r.ok ? `Gelöscht: ${r.essen} Essen, ${r.gaeste} Gästeessen, ${r.gruppen} Gruppen, ${r.exporte} Exporte.` : r.error;
    $('lr-confirm').value = '';
  });

  // ---------- Datenschutzhinweise ----------
  let privacyDirty = false;
  function renderPrivacyPreview() {
    const t = $('privacy-text').value;
    window.renderPrivacy(t, $('privacy-preview'));
    $('privacy-count').textContent = `${t.length.toLocaleString('de-DE')} von 20.000 Zeichen`;
  }
  async function loadPrivacy() {
    const r = await api('/api/privacy');
    if (!r.ok || !r.text) { $('privacy-result').textContent = 'Der aktuelle Text konnte nicht geladen werden. Bitte die Seite neu laden.'; return; }
    $('privacy-text').value = r.text;
    $('privacy-text').readOnly = !me.darfSchreiben;
    privacyDirty = false;
    $('privacy-result').textContent = r.custom ? 'Angezeigt wird der aktuell gültige Text.' : 'Angezeigt wird der aktuell gültige Text (Standardtext, noch nicht angepasst).';
    renderPrivacyPreview();
  }
  $('privacy-text').addEventListener('input', () => { privacyDirty = true; $('privacy-result').textContent = 'Ungespeicherte Änderungen'; renderPrivacyPreview(); });
  $('privacy-save').addEventListener('click', async () => {
    const r = await api('/api/admin/privacy', { method: 'PUT', body: { text: $('privacy-text').value } });
    if (!r.ok) { $('privacy-result').textContent = r.error; return; }
    await loadPrivacy();
    $('privacy-result').textContent = 'Gespeichert. Das Tablet zeigt den neuen Text beim nächsten Öffnen (spätestens nach 10 Minuten).';
  });
  $('privacy-reset').addEventListener('click', async () => {
    if (!confirm('Eigenen Text verwerfen und den Standardtext wiederherstellen?')) return;
    const r = await api('/api/admin/privacy', { method: 'DELETE' });
    if (r.ok) { await loadPrivacy(); $('privacy-result').textContent = 'Standardtext wiederhergestellt.'; }
  });

  // ---------- Protokoll ----------
  const ACTIONS = {
    booking_added: 'Buchung nachgetragen', booking_cancelled: 'Buchung storniert', guest_cancelled: 'Gast storniert',
    group_cancelled: 'Gruppe storniert', settings_changed: 'Settings geändert', export_sent: 'Monatsabrechnung exportiert',
    export_downloaded: 'Daten für Excel abgerufen', gastromatic_sync: 'Mitarbeitende aus Gastromatic abgeglichen',
    privacy_changed: 'Datenschutzhinweise geändert', privacy_reset: 'Datenschutzhinweise zurückgesetzt',
    employees_imported: 'Mitarbeiterliste importiert', employee_added: 'Person hinzugefügt', employee_deleted: 'Person gelöscht',
    bookings_reset: 'Alle Buchungen gelöscht', cleanup: 'Alte Daten gelöscht (Löschfrist)',
    kiosk_activated: 'Tablet freigeschaltet', kiosk_key_rotated: 'Neuer Freischalt-Link erzeugt',
  };
  async function loadAudit() {
    const r = await api('/api/admin/audit');
    if (!r.ok) return;
    $('audit-rows').replaceChildren(...r.rows.map((a) => h('tr', {},
      h('td', { class: 'nowrap' }, dateTimeDe(a.at)), h('td', {}, a.actor),
      h('td', {}, ACTIONS[a.action] || a.action), h('td', { class: 'details' }, a.details || ''))));
  }

  window.addEventListener('beforeunload', (e) => { if (dirty || privacyDirty) e.preventDefault(); });
  start();
})();
