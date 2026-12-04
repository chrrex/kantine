'use strict';
/**
 * Excel im Browser: Monatsabrechnung bauen und Mitarbeiterlisten lesen.
 * ExcelJS liegt lokal unter /admin/vendor/ (kein Abruf bei fremden Servern) und wird erst bei Bedarf geladen.
 */
(() => {
  const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const de = (iso) => (iso ? iso.split('-').reverse().join('.') : '');

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (window.ExcelJS) return resolve();
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Excel-Modul konnte nicht geladen werden.'));
      document.head.append(s);
    });
  }
  async function excel() { await loadScript('/admin/vendor/exceljs.min.js'); return window.ExcelJS; }
  const header = (row) => { row.font = { bold: true, color: { argb: 'FFFFFFFF' } }; row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6B7A3E' } }; };

  function vermerk(r) {
    const v = [];
    if (r.source === 'admin') v.push(`nachgetragen: ${r.comment || ''}`);
    if (r.source === 'offline') v.push('offline erfasst');
    if (r.punch_checked === 0) v.push('Stempelung nicht geprüft');
    return v.join(' · ');
  }

  /** data = Antwort von /api/admin/export-daten */
  async function buildWorkbook(data) {
    const ExcelJS = await excel();
    const { from, to, meals, guests, groups } = data;
    const groupMeals = groups.reduce((n, g) => n + (g.count || 0), 0);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Kantine Liebenberg';
    const byCompany = new Map();
    for (const r of meals) { if (!byCompany.has(r.company)) byCompany.set(r.company, []); byCompany.get(r.company).push(r); }
    const sorted = [...byCompany.entries()].sort((a, b) => a[0].localeCompare(b[0], 'de'));
    const now = new Date();

    const ov = wb.addWorksheet('Übersicht');
    ov.columns = [{ width: 36 }, { width: 18 }];
    ov.addRow(['Mitarbeiteressen Kantine']).font = { bold: true, size: 14 };
    ov.addRow(['Zeitraum', `${de(from)} – ${de(to)}`]);
    ov.addRow(['Erstellt am', now.toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' })]);
    ov.addRow([]);
    header(ov.addRow(['Gesellschaft', 'Anzahl Essen']));
    for (const [c, list] of sorted) ov.addRow([c, list.length]);
    ov.addRow(['Summe Mitarbeiteressen', meals.length]).font = { bold: true };
    ov.addRow(['Gästeessen', guests.length]).font = { bold: true };
    ov.addRow([`Gruppenessen (${groups.length} ${groups.length === 1 ? 'Gruppe' : 'Gruppen'})`, groupMeals]).font = { bold: true };

    const used = new Set(['Übersicht', 'Gäste', 'Gruppen']);
    for (const [c, list] of sorted) {
      let name = c.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31);
      for (let i = 2; used.has(name); i++) name = `${name.slice(0, 28)} ${i}`;
      used.add(name);
      const ws = wb.addWorksheet(name);
      ws.columns = [{ header: 'Personalnr.', width: 14 }, { header: 'Nachname', width: 22 }, { header: 'Vorname', width: 18 }, { header: 'Datum', width: 13 }, { header: 'Uhrzeit', width: 10 }, { header: 'Vermerk', width: 40 }];
      header(ws.getRow(1));
      list.sort((a, b) => a.last_name.localeCompare(b.last_name, 'de') || (a.date + a.time).localeCompare(b.date + b.time));
      for (const r of list) ws.addRow([r.staff_number || '', r.last_name, r.first_name, de(r.date), r.time, vermerk(r)]);
      ws.addRow([]); ws.addRow([]);
      header(ws.addRow(['Personalnr.', 'Nachname', 'Vorname', 'Anzahl Essen']));
      const per = new Map();
      for (const r of list) { const p = per.get(r.eid) || { r, n: 0 }; p.n++; per.set(r.eid, p); }
      for (const p of per.values()) ws.addRow([p.r.staff_number || '', p.r.last_name, p.r.first_name, p.n]);
      ws.addRow(['', 'Summe', '', list.length]).font = { bold: true };
    }
    const gs = wb.addWorksheet('Gäste');
    gs.columns = [{ header: 'Datum', width: 13 }, { header: 'Uhrzeit', width: 10 }, { header: 'Einladende Person', width: 26 }, { header: 'Personalnr.', width: 14 }, { header: 'Zahlende Firma', width: 30 }, { header: 'Gast', width: 26 }, { header: 'Grund', width: 36 }];
    header(gs.getRow(1));
    for (const g of guests) gs.addRow([de(g.date), g.time, `${g.last_name}, ${g.first_name}`, g.staff_number || '', g.paying_company, g.guest_name, g.reason]);
    const grs = wb.addWorksheet('Gruppen');
    grs.columns = [{ header: 'Datum', width: 13 }, { header: 'Uhrzeit', width: 10 }, { header: 'Gruppe', width: 30 }, { header: 'Anzahl Essen', width: 14 }, { header: 'Zahlende Firma', width: 30 }, { header: 'Bemerkung', width: 40 }, { header: 'Angemeldet von', width: 26 }, { header: 'Personalnr.', width: 14 }];
    header(grs.getRow(1));
    for (const g of groups) grs.addRow([de(g.date), g.time, g.group_name, g.count, g.paying_company, g.note || '', `${g.last_name}, ${g.first_name}`, g.staff_number || '']);
    grs.addRow([]);
    header(grs.addRow(['', '', 'Zahlende Firma', 'Anzahl Essen']));
    const perFirm = new Map();
    for (const g of groups) perFirm.set(g.paying_company, (perFirm.get(g.paying_company) || 0) + g.count);
    for (const [firm, n] of [...perFirm.entries()].sort((a, b) => a[0].localeCompare(b[0], 'de'))) grs.addRow(['', '', firm, n]);
    grs.addRow(['', '', 'Summe', groupMeals]).font = { bold: true };
    return { buffer: await wb.xlsx.writeBuffer(), counts: { bookings: meals.length, guests: guests.length, groupMeals } };
  }

  // ---------- Mitarbeiterliste lesen ----------
  const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
  const COLUMNS = {
    staff_number: ['personalnummer', 'personalnr', 'persnr', 'pnr', 'mitarbeiternummer', 'mitarbeiternr', 'nummer', 'nr', 'id', 'staffnumber'],
    first_name: ['vorname', 'firstname'],
    last_name: ['nachname', 'name', 'familienname', 'lastname'],
    company: ['gesellschaft', 'firma', 'unternehmen', 'company', 'organisation', 'betrieb'],
    pin: ['pin', 'terminalpin', 'terminalcode', 'stempelpin', 'pincode', 'code'],
    active: ['aktiv', 'status', 'active'],
  };
  function mapHeader(cells) {
    const map = {};
    cells.forEach((c, i) => { const n = norm(c); for (const [key, names] of Object.entries(COLUMNS)) if (map[key] === undefined && names.includes(n)) map[key] = i; });
    return map;
  }
  function parseCsv(text) {
    const first = text.split(/\r?\n/)[0] || '';
    const sep = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
    const rows = []; let row = []; let cell = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"') q = true;
      else if (ch === sep) { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => String(c).trim()));
  }
  function decodeText(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch { return new TextDecoder('windows-1252').decode(buf); }
  }
  function cellText(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') {
      if (v.richText) return v.richText.map((r) => r.text).join('');
      if (v.text !== undefined) return String(v.text);
      if (v.result !== undefined) return String(v.result);
      if (v instanceof Date) return v.toISOString().slice(0, 10);
    }
    return String(v);
  }
  const sheetRows = (ws) => { const rows = []; ws?.eachRow({ includeEmpty: false }, (r) => { const vals = []; r.eachCell({ includeEmpty: true }, (c, col) => { vals[col - 1] = cellText(c.value); }); rows.push(Array.from(vals, (x) => x ?? '')); }); return rows; };
  const isHeader = (r) => { const m = mapHeader(r); return m.pin !== undefined && m.last_name !== undefined; };

  async function readTable(file) {
    const buf = await file.arrayBuffer();
    const isXlsx = /\.xlsx$/i.test(file.name) || new Uint8Array(buf.slice(0, 2)).join() === '80,75';
    if (!isXlsx) {
      if (/\.xls$/i.test(file.name)) throw new Error('Das alte Excel-Format .xls wird nicht unterstützt. Bitte in Excel als .xlsx oder .csv speichern.');
      return parseCsv(decodeText(buf));
    }
    const ExcelJS = await excel();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    for (const ws of wb.worksheets) { const rows = sheetRows(ws); if (rows.slice(0, 10).some(isHeader)) return rows; }
    return sheetRows(wb.worksheets[0]);
  }
  const truthy = (v) => { const n = norm(v); if (!n) return true; return !['0', 'nein', 'no', 'false', 'inaktiv', 'ausgetreten', 'deaktiviert', 'n'].includes(n); };

  /** Datei → Zeilen für den Server (Prüfung und Speichern macht der Server). */
  async function readEmployees(file) {
    const rows = await readTable(file);
    const headerIdx = rows.slice(0, 10).findIndex(isHeader);
    if (headerIdx < 0) throw new Error('Keine passende Kopfzeile gefunden. Benötigt werden mindestens die Spalten „Nachname“ und „PIN“, empfohlen außerdem „Personalnummer“, „Vorname“ und „Gesellschaft“.');
    const map = mapHeader(rows[headerIdx]);
    const get = (r, k) => (map[k] === undefined ? '' : String(r[map[k]] ?? '').trim());
    const records = rows.slice(headerIdx + 1).map((r, i) => ({
      staff_number: get(r, 'staff_number'), first_name: get(r, 'first_name'), last_name: get(r, 'last_name'),
      company: get(r, 'company'), pin: get(r, 'pin'), active: map.active === undefined ? true : truthy(r[map.active]), line: headerIdx + i + 2,
    }));
    return { records, columns: Object.keys(map) };
  }

  async function template() {
    const ExcelJS = await excel();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Mitarbeitende');
    ws.columns = [{ header: 'Personalnummer', width: 16 }, { header: 'Vorname', width: 18 }, { header: 'Nachname', width: 22 }, { header: 'Gesellschaft', width: 30 }, { header: 'PIN', width: 10 }, { header: 'Aktiv', width: 8 }];
    header(ws.getRow(1));
    ws.getColumn(1).numFmt = '@'; ws.getColumn(5).numFmt = '@';
    ws.addRow(['1001', 'Max', 'Mustermann', 'Schloss & Gut Liebenberg', '4711', 'ja']);
    ws.addRow(['1002', 'Erika', 'Musterfrau', 'Gutsbetrieb', '0815', 'ja']);
    const info = wb.addWorksheet('Hinweise');
    info.getColumn(1).width = 100;
    [
      'So füllst du die Liste aus', '',
      'Eine Zeile pro Person. Die erste Zeile mit den Spaltennamen bitte nicht ändern.',
      'PIN: die Terminal-PIN aus Gastromatic, nur Ziffern. Jede PIN darf nur einmal vorkommen.',
      'PIN-Spalte als Text formatieren, damit führende Nullen erhalten bleiben (z. B. 0815).',
      'Aktiv: „ja“ oder leer = darf buchen, „nein“ = gesperrt. Wer in der Liste fehlt, wird ebenfalls gesperrt.',
      'Gesellschaft: so, wie sie später im Excel für HR als Blatt erscheinen soll.',
      'Die Datei enthält PINs im Klartext: nach dem Import nur für HR zugänglich ablegen oder löschen.',
    ].forEach((t, i) => { const r = info.addRow([t]); if (i === 0) r.font = { bold: true, size: 13 }; });
    return new File([await wb.xlsx.writeBuffer()], 'Kantine_Mitarbeiterliste_Vorlage.xlsx', { type: XLSX_TYPE });
  }

  window.KantineExcel = { buildWorkbook, readEmployees, template, XLSX_TYPE };
})();
