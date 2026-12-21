/* DObet - adaptador: conecta la página del panel con el servidor (API).
   Se carga DESPUÉS del script principal de la página y reemplaza sus funciones
   de guardado local por llamadas al servidor. */
(function () {
  'use strict';
  const TOKEN_KEY = 'dobet_admin_token';
  const API = '/api/admin';
  let token = '';
  try { token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { /* ignorar */ }

  // ------------------------------------------------------------------ utilidades
  const $ = (id) => document.getElementById(id);
  const val = (id) => { const el = $(id); return el ? el.value : ''; };
  const toast = (m, t) => window.showToast(m, t || 'info');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Las pantallas viejas del panel pintan los datos sin escapar. Para que un nombre o una nota
  // escritos con < > " ' nunca se conviertan en código, se cambian esos caracteres por otros
  // parecidos antes de pintar (defensa contra XSS).
  const SAFE = { '<': '‹', '>': '›', '"': '”', "'": '’', '`': '´' };
  function safeText(v) {
    if (typeof v === 'string') return /[<>"'`]/.test(v) ? v.replace(/[<>"'`]/g, (c) => SAFE[c]) : v;
    if (Array.isArray(v)) return v.map(safeText);
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = safeText(v[k]); return o; }
    return v;
  }

  async function api(path, opts = {}) {
    const res = await fetch(API + path, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    });
    let data = {};
    try { data = await res.json(); } catch (e) { /* sin cuerpo */ }
    if (res.status === 401 && path !== '/login' && path !== '/login/verify') { logout(true); throw new Error('Sesión vencida. Entre otra vez.'); }
    if (!res.ok) throw new Error(res.status === 409 && opts.method === 'DELETE' ? 'No se puede eliminar: ya tiene tickets o movimientos. Desactívela en su lugar.' : (data.error || `Error ${res.status}`));
    return data;
  }


  /** Ventana que pide la clave del administrador (acciones delicadas). Devuelve la clave o null si cancela. */
  function askAdminPass(detail) {
    return new Promise((resolve) => {
      const ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px';
      const box = document.createElement('div');
      box.style.cssText = 'background:#fff;width:100%;max-width:420px;border-radius:12px;padding:20px;font-family:inherit';
      const t = document.createElement('div'); t.textContent = 'Confirme con su clave'; t.style.cssText = 'color:#0038A8;font-weight:700;font-size:18px;margin-bottom:8px';
      const d = document.createElement('div'); d.textContent = detail || ''; d.style.cssText = 'color:#555;font-size:14px;white-space:pre-line;margin-bottom:12px';
      const lb = document.createElement('label'); lb.textContent = 'Clave del administrador'; lb.style.cssText = 'display:block;font-weight:600;font-size:14px;margin-bottom:4px';
      const inp = document.createElement('input'); inp.type = 'password'; inp.autocomplete = 'current-password';
      inp.style.cssText = 'width:100%;height:42px;border:2px solid #b4bccb;padding:0 10px;font-size:16px;box-sizing:border-box';
      const row = document.createElement('div'); row.style.cssText = 'display:flex;gap:10px;margin-top:16px';
      const ok = document.createElement('button'); ok.type = 'button'; ok.textContent = 'Confirmar'; ok.style.cssText = 'flex:1;height:44px;background:#0038A8;color:#fff;font-weight:700;border:0';
      const no = document.createElement('button'); no.type = 'button'; no.textContent = 'Cancelar'; no.style.cssText = 'flex:1;height:44px;background:#CE1126;color:#fff;font-weight:700;border:0';
      const done = (v) => { ov.remove(); resolve(v); };
      ok.onclick = () => (inp.value ? done(inp.value) : inp.focus());
      no.onclick = () => done(null);
      inp.onkeydown = (e) => { if (e.key === 'Enter') ok.onclick(); if (e.key === 'Escape') no.onclick(); };
      row.append(ok, no); box.append(t, d, lb, inp, row); ov.append(box); document.body.appendChild(ov);
      setTimeout(() => inp.focus(), 50);
    });
  }

  /** Ejecuta una acción, muestra el error si falla y vuelve a cargar los datos. */
  async function act(fn, okMsg) {
    try {
      const out = await fn();
      await refresh();
      if (okMsg) toast(okMsg, 'success');
      return out === undefined ? true : out;
    } catch (err) {
      toast(err.message || 'Error', 'error');
      return false;
    }
  }

  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dmyToIso = (s) => { const [d, m, y] = String(s).split('-'); return `${y}-${m}-${d}`; };

  function to24(t) {
    const m = String(t || '').trim().toUpperCase().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    if (m[3] === 'PM' && h < 12) h += 12;
    if (m[3] === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m[2]}`;
  }

  // ------------------------------------------------------------------ ventana de claves (se muestran UNA sola vez)
  function showSecrets(title, rows, note) {
    const old = $('dobet-secrets'); if (old) old.remove();
    const wrap = document.createElement('div');
    wrap.id = 'dobet-secrets';
    wrap.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.75);z-index:99998;display:flex;align-items:center;justify-content:center;padding:12px';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;border-radius:14px;max-width:760px;width:100%;max-height:90vh;overflow:auto;padding:18px;font-size:13px';
    const h = document.createElement('div');
    h.style.cssText = 'font-weight:800;font-size:16px;color:#0038A8;margin-bottom:6px';
    h.textContent = title;
    const p = document.createElement('div');
    p.style.cssText = 'background:#fef3c7;border:1px solid #f59e0b;border-radius:8px;padding:8px;margin-bottom:10px;font-weight:700';
    p.textContent = note || 'Copie o fotografíe estos datos AHORA. Por seguridad no se vuelven a mostrar.';
    const table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-family:monospace';
    const keys = Object.keys(rows[0] || {});
    const thead = document.createElement('tr');
    keys.forEach((k) => { const th = document.createElement('th'); th.textContent = k; th.style.cssText = 'text-align:left;border-bottom:2px solid #0038A8;padding:4px'; thead.appendChild(th); });
    table.appendChild(thead);
    rows.forEach((r) => {
      const tr = document.createElement('tr');
      keys.forEach((k) => { const td = document.createElement('td'); td.textContent = r[k]; td.style.cssText = 'border-bottom:1px solid #e2e8f0;padding:4px;font-weight:700'; tr.appendChild(td); });
      table.appendChild(tr);
    });
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;margin-top:12px;flex-wrap:wrap';
    const mk = (txt, bg, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = txt; b.style.cssText = `background:${bg};color:#fff;font-weight:800;border-radius:8px;padding:8px 14px`; b.addEventListener('click', fn); return b; };
    bar.appendChild(mk('Copiar', '#2c7bc0', () => {
      const txt = [keys.join('\t'), ...rows.map((r) => keys.map((k) => r[k]).join('\t'))].join('\n');
      if (navigator.clipboard) navigator.clipboard.writeText(txt).then(() => toast('Copiado.', 'success'), () => toast('No se pudo copiar.', 'warning'));
    }));
    bar.appendChild(mk('Imprimir', '#475569', () => window.print()));
    bar.appendChild(mk('Ya lo guardé, cerrar', '#0038A8', () => wrap.remove()));
    box.append(h, p, table, bar);
    wrap.appendChild(box);
    document.body.appendChild(wrap);
  }

  // ------------------------------------------------------------------ inicio de sesión
  function buildLogin() {
    if ($('dobet-login')) return;
    const wrap = document.createElement('div');
    wrap.id = 'dobet-login';
    wrap.style.cssText = 'position:fixed;inset:0;background:#0f172a;z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px';
    wrap.innerHTML = `
      <form id="dobet-login-form" style="background:#fff;border-radius:16px;padding:24px;width:100%;max-width:360px;font-family:Inter,sans-serif">
        <div style="font-weight:900;font-size:24px;color:#0038A8;text-align:center">DObet</div>
        <div style="text-align:center;color:#64748b;font-size:12px;margin-bottom:14px">Panel de administración</div>
        <input id="dobet-user" autocomplete="username" placeholder="Usuario" style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin-bottom:8px;font-weight:700">
        <input id="dobet-pass" type="password" autocomplete="current-password" placeholder="Clave" style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin-bottom:8px;font-weight:700">
        <div id="dobet-login-msg" style="min-height:18px;color:#CE1126;font-size:12px;font-weight:700;margin-bottom:6px"></div>
        <button id="dobet-login-btn" type="submit" style="width:100%;background:#0038A8;color:#fff;font-weight:800;padding:10px;border-radius:8px">Entrar</button>
      </form>`;
    document.body.appendChild(wrap);
    $('dobet-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('dobet-login-btn'); const msg = $('dobet-login-msg');
      btn.disabled = true; btn.textContent = 'Conectando… (puede tardar hasta 1 minuto)'; msg.textContent = '';
      try {
        const out = await api('/login', { method: 'POST', body: { username: $('dobet-user').value, password: $('dobet-pass').value } });
        if (out.twofa) { $('dobet-pass').value = ''; showCodeStep(out); return; }
        token = out.token;
        try { sessionStorage.setItem(TOKEN_KEY, token); } catch (err) { /* ignorar */ }
        $('dobet-pass').value = '';
        wrap.remove();
        await refresh(true);
      } catch (err) {
        msg.textContent = err.message;
      } finally {
        btn.disabled = false; btn.textContent = 'Entrar';
      }
    });
    setTimeout(() => { const u = $('dobet-user'); if (u) u.focus(); }, 50);

    // segundo paso: código de WhatsApp (doble verificación del superadmin)
    function showCodeStep(out) {
      const old = $('dobet-login-form');
      const form = old.cloneNode(false); // sin los eventos del paso de la clave
      old.replaceWith(form);
      form.innerHTML = `
        <div style="font-weight:900;font-size:24px;color:#0038A8;text-align:center">DObet</div>
        <div style="text-align:center;color:#0038A8;font-size:14px;font-weight:800;margin:6px 0 4px">Doble verificación</div>
        <div style="text-align:center;color:#64748b;font-size:12px;margin-bottom:12px">Le enviamos un código por WhatsApp al <b>${esc(out.phone)}</b>. Vence en 5 minutos.</div>
        <input id="dobet-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"
               style="width:100%;padding:12px;border:2px solid #0038A8;border-radius:8px;margin-bottom:8px;font:800 26px 'JetBrains Mono',monospace;text-align:center;letter-spacing:8px">
        <div id="dobet-login-msg" style="min-height:18px;color:#CE1126;font-size:12px;font-weight:700;margin-bottom:6px"></div>
        <button id="dobet-code-btn" type="submit" style="width:100%;background:#0038A8;color:#fff;font-weight:800;padding:10px;border-radius:8px">Entrar</button>
        <button id="dobet-code-back" type="button" style="width:100%;background:#fff;color:#CE1126;font-weight:800;padding:8px;border-radius:8px;margin-top:6px;border:1.5px solid #CE1126">Volver</button>`;
      const inp = $('dobet-code');
      inp.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 6); if (inp.value.length === 6) form.requestSubmit(); });
      $('dobet-code-back').onclick = () => { wrap.remove(); buildLogin(); };
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const b = $('dobet-code-btn'); const m = $('dobet-login-msg');
        if (inp.value.length !== 6) { m.textContent = 'Escriba los 6 números'; return; }
        b.disabled = true; b.textContent = 'Verificando…'; m.textContent = '';
        try {
          const r = await api('/login/verify', { method: 'POST', body: { challenge: out.challenge, code: inp.value } });
          token = r.token;
          try { sessionStorage.setItem(TOKEN_KEY, token); } catch (err) { /* ignorar */ }
          wrap.remove();
          await refresh(true);
        } catch (err) { m.textContent = err.message; inp.value = ''; inp.focus(); b.disabled = false; b.textContent = 'Entrar'; }
      });
      setTimeout(() => inp.focus(), 50);
    }
  }

  function logout(silent) {
    token = '';
    badgeShown = false;
    { const b = $('dobet-consortium-badge'); if (b) b.remove(); }
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignorar */ }
    buildLogin();
    if (!silent) toast('Sesión cerrada.', 'info');
  }

  // ------------------------------------------------------------------ cargar datos del servidor
  let loading = false;
  let again = false;
  async function refresh(force) {
    if (!token) return;
    if (loading) { again = true; return; }
    loading = true;
    try {
      const snap = safeText(await api('/snapshot'));
      const keep = { currentPage: db.currentPage };
      db = {
        ...db, ...keep,
        clockMode: 'AUTO',
        groups: snap.groups, routes: snap.routes, bancas: snap.bancas, terminals: snap.terminals,
        lotteries: snap.lotteries, tickets: snap.tickets, cobradores: snap.cobradores, cobradorMoves: snap.cobradorMoves,
        dailyResults: { ...db.dailyResults, ...snap.dailyResults }, employees: [],
        limitProfiles: snap.limitProfiles || [], consortiumLimitProfileId: snap.consortiumLimitProfileId || '',
        commissionProfiles: snap.commissionProfiles || [], payoutProfiles: snap.payoutProfiles || [],
        resultSuggestions: snap.resultSuggestions || [],
      };
      fillLimitSelect();
      fillProfileSelects();
      window.__serverToday = snap.today;
      window.renderAll();
      showConsortiumBadge();
    } catch (err) {
      if (force) toast(err.message, 'error');
    } finally {
      loading = false;
      if (again) { again = false; refresh(); }
    }
  }

  // ------------------------------------------------------------------ opciones del consorcio
  // El superadministrador escoge qué opciones ve cada consorcio (Consorcios → Opciones).
  // Las apagadas no salen en el inicio y no se pueden abrir.
  let featOff = new Set();
  const PAGE_FEATS = { premios: ['digitacion', 'premios', 'pizarra'] }; // páginas con más de una entrada
  function pageBlocked(key) {
    if (!featOff.size) return false;
    const feats = PAGE_FEATS[key] || [key];
    return feats.every((f) => featOff.has(f));
  }
  function applyFeatures(off) {
    featOff = new Set(off);
    document.querySelectorAll('[data-feat]').forEach((el) => el.classList.toggle('hidden', featOff.has(el.dataset.feat)));
    // una sección del inicio sin ninguna opción visible tampoco se muestra
    document.querySelectorAll('#spa-home-view div.rounded-2xl').forEach((sec) => {
      const opts = sec.querySelectorAll('button[data-feat]');
      if (opts.length) sec.classList.toggle('hidden', [...opts].every((b) => b.classList.contains('hidden')));
    });
  }

  // ------------------------------------------------------------------ consorcio actual (y acceso del superadministrador)
  let badgeShown = false;
  async function showConsortiumBadge() {
    if (badgeShown) return;
    badgeShown = true;
    try {
      const me = await api('/me');
      window.dobetIsSuper = !!me.isSuper;
      applyFeatures(me.featuresOff || []);
      if (me.isSuper && $('btn-doble-verificacion')) $('btn-doble-verificacion').classList.remove('hidden');
      const el = document.createElement('div');
      el.id = 'dobet-consortium-badge';
      el.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9000;background:#0038A8;color:#fff;font:800 12px Inter,sans-serif;padding:8px 12px;border-radius:999px;box-shadow:0 4px 12px rgba(0,0,0,.2);display:flex;gap:10px;align-items:center';
      el.innerHTML = `<span>🏢 ${esc(me.consortium.name)}</span><a href="#" id="dobet-chpass" title="Cambiar mi clave" style="color:#fff;text-decoration:none">🔑</a>`
        + (me.isSuper ? '<a href="/panel/consorcios.html" style="background:#fff;color:#0038A8;padding:3px 10px;border-radius:999px;text-decoration:none">Consorcios</a>' : '');
      document.body.appendChild(el);
      $('dobet-chpass').onclick = (ev) => { ev.preventDefault(); changePassword(); };
      document.body.style.paddingBottom = '64px'; // que la etiqueta no tape el final de la página
    } catch (e) { badgeShown = false; }
  }

  // ------------------------------------------------------------------ anulamos el guardado local y la sincronización antigua
  window.loadFromStorage = function () {};
  window.seedInitialData = function () {};
  window.saveToStorage = function () {};
  window.scheduleBackendPush = function () {};
  window.pushStateToBackend = async function () {};
  window.pullStateFromBackend = async function () {};
  try { localStorage.removeItem('dobet_unified_spa_v1'); localStorage.removeItem('dobet_central_cloud_db_v1'); } catch (e) { /* ignorar */ }

  // ------------------------------------------------------------------ grupos
  const PROFILES = { '60-8-4 Pale 1,000': [60, 8, 4, 1000], '70-10-5 Pale 1,000': [70, 10, 5, 1000] };

  function readGroupForm() {
    const p = {
      name: val('form-grp-name').trim(), user: val('form-grp-user').trim().toLowerCase(),
      manager: val('form-grp-manager').trim(), phone: val('form-grp-phone').trim(),
      pesoValue: parseFloat(val('form-grp-peso')) || 1, limitMode: val('form-grp-limit-mode'), limitBanca: val('form-grp-limit-banca'),
      commRule: val('form-grp-comm'), commExt: val('form-grp-comm-ext'), commSup: val('form-grp-comm-sup'),
      payoutProfile: val('form-grp-payout'), controlPago: val('form-grp-control-pago'),
      printVoid: val('form-grp-imp-anular'), printPay: val('form-grp-imp-pagar'),
      sellClosedRecharge: val('form-grp-recarga-cerrada'), clientReport: val('form-grp-rep-cliente'),
      validatePayBalance: val('form-grp-val-balance'), validatePrintCheck: val('form-grp-val-check'),
      singleLotteryTicket: val('form-grp-una-lot'), specialLottery: val('form-grp-lot-especial'),
      voidMinutes: parseInt(val('form-grp-void-min'), 10) || 25, payDays: parseInt(val('form-grp-pay-days'), 10) || 0,
      voidPerDay: parseInt(val('form-grp-void-day'), 10) || 0, printOrder: val('form-grp-print-order'),
      summaryReportDays: parseInt(val('form-grp-rep-res'), 10) || 0, pendingTicketDays: parseInt(val('form-grp-rep-pend'), 10) || 0,
      status: val('form-grp-status'),
    };
    return p;
  }

  function groupBody(p, base) {
    const body = {
      name: p.name, manager: p.manager || null, phone: p.phone || null,
      void_minutes: p.voidMinutes, pay_days: p.payDays,
      pay_scope: p.controlPago === 'Dentro Banca' ? 'banca' : 'group', active: p.status !== 'Inactivo',
    };
    const c = String(p.commRule || '').match(/^(\d+(?:\.\d+)?)\s*%/);
    if (c) body.commission_pct = parseFloat(c[1]);
    const prof = PROFILES[p.payoutProfile];
    if (prof) { body.pay_q1 = prof[0]; body.pay_q2 = prof[1]; body.pay_q3 = prof[2]; body.pay_pale = prof[3]; }
    body.limitProfileId = /^\d+$/.test(p.limitMode || '') ? Number(p.limitMode) : null;
    body.commissionProfileId = /^\d+$/.test(p.commRule || '') ? Number(p.commRule) : null;
    body.payoutProfileId = /^\d+$/.test(p.payoutProfile || '') ? Number(p.payoutProfile) : null;
    const cfg = { ...(base || {}), ...p };
    delete cfg.id;
    body.config = cfg;
    return body;
  }

  window.handleSaveGrupoConsorcio = async function (e) {
    e.preventDefault();
    const editId = val('form-grp-edit-id');
    const p = readGroupForm();
    if (!p.name) return toast('Escriba el nombre del grupo.', 'error');
    let ok;
    if (editId) {
      const g = db.groups.find((x) => x.id === editId) || {};
      ok = await act(() => api(`/groups/${editId}`, { method: 'PUT', body: groupBody(p, g) }), 'Grupo actualizado.');
    } else {
      const base = {
        adminSucursalesEnabled: true,
        adminConfig: { account: '', validateDayCuadre: 'No', validatePrePay: 'No', allowDisbursement: 'No', benefitProfile: '', status: p.status, externalCode: '', receiveInCuadre: 'No', externalCompanyNo: 0, cuadreFlow: '', showPendingTickets: 'No' },
      };
      ok = await act(() => api('/groups', { method: 'POST', body: groupBody(p, base) }), 'Grupo creado.');
    }
    if (ok) window.resetGrupoForm();
  };

  async function saveGroupConfig(g, patch, okMsg) {
    const cfg = { ...g, ...patch };
    delete cfg.id;
    return act(() => api(`/groups/${g.id}`, { method: 'PUT', body: { config: cfg } }), okMsg);
  }

  window.handleSaveGrupoAdminConfig = async function (e) {
    e.preventDefault();
    const g = db.groups.find((x) => x.id === val('adm-grp-select'));
    if (!g) return;
    const adminConfig = {
      account: val('adm-grp-account'), validateDayCuadre: val('adm-grp-val-cuadre'),
      validatePrePay: val('adm-grp-val-prepago'), allowDisbursement: val('adm-grp-desembolso'), benefitProfile: val('adm-grp-benefit'),
      status: val('adm-grp-status'), externalCode: val('adm-grp-ext-code').trim(), receiveInCuadre: val('adm-grp-rec-cuadre'),
      externalCompanyNo: parseInt(val('adm-grp-ext-comp'), 10) || 0, cuadreFlow: val('adm-grp-flujo'),
      showPendingTickets: val('adm-grp-show-pend'),
    };
    saveGroupConfig(g, { adminConfig }, `Configuración administrativa guardada para ${g.name}.`);
  };

  window.setGroupTerminalsState = async function (groupId, activeState) {
    const g = db.groups.find((x) => x.id === groupId);
    if (!g) return;
    await act(async () => {
      await api(`/groups/${groupId}/terminals-state`, { method: 'POST', body: { active: activeState } });
      const cfg = { ...g, adminSucursalesEnabled: activeState }; delete cfg.id;
      await api(`/groups/${groupId}`, { method: 'PUT', body: { config: cfg } });
    }, activeState ? `Terminales activadas en "${g.name}".` : `Terminales apagadas en "${g.name}".`);
  };

  // ------------------------------------------------------------------ rutas
  window.handleCreateRoute = async function (e) {
    e.preventDefault();
    const name = val('form-route-name').trim();
    if (!name) return;
    await act(() => api('/routes', { method: 'POST', body: { name, groupId: val('form-route-group'), collectorName: val('form-route-collector').trim(), days: val('form-route-days').trim() || 'Lun-Dom' } }), 'Ruta creada.');
  };
  window.deleteRoute = async function (id) {
    if (!confirm('¿Eliminar esta ruta?')) return;
    await act(() => api(`/routes/${id}`, { method: 'DELETE' }), 'Ruta eliminada.');
  };

  // ------------------------------------------------------------------ bancas
  const secretsFor = (c) => ({ Banca: c.code, Nombre: c.name || '', Usuario: c.cashier, Clave: c.initialPassword, 'Teléfono': 'Autorizar en Terminales con el código de la app' });

  window.handleSaveBancaSingle = async function (e) {
    e.preventDefault();
    const editId = val('form-banca-edit-id');
    const code = val('form-banca-code').replace(/\D/g, '');
    if (!code) return;
    const name = val('form-banca-name').trim();
    const groupId = val('form-banca-group');
    const routeId = val('form-banca-route') || null;
    const passRaw = val('form-banca-pos-pass').trim();
    const pass = /^\d{6,}$/.test(passRaw) && passRaw !== code ? passRaw : null;
    const active = val('form-banca-active') === 'true';
    const dailyLimit = parseFloat(val('form-banca-limit')) || 0;
    const config = window.collectBancaExtraConfigFromForm();
    const limitProfileId = /^\d+$/.test(val('form-banca-limit-mode')) ? Number(val('form-banca-limit-mode')) : null;
    const idOf = (id) => (/^\d+$/.test(val(id)) ? Number(val(id)) : null);
    const commissionProfileId = idOf('form-banca-comm');
    const payoutProfileId = idOf('form-banca-payout');

    if (editId) {
      const b = db.bancas.find((x) => x.id === editId);
      if (!b) return;
      if (b.code !== code) return toast('El código de una banca no se puede cambiar. Cree una banca nueva.', 'error');
      const t = db.terminals.find((x) => x.bancaId === editId);
      const ok = await act(async () => {
        await api(`/bancas/${editId}`, { method: 'PUT', body: { name, groupId, routeId, dailyLimit, active, config, limitProfileId, commissionProfileId, payoutProfileId } });
        if (t) await api(`/terminals/${t.sid}`, { method: 'PUT', body: { name: `${name} - POS 1`, active, ...(pass ? { password: pass } : {}) } });
      }, `Banca #${code} y su terminal actualizadas.`);
      if (ok) window.openSubmenuPage('bancas');
      return;
    }
    try {
      const out = await api('/bancas', { method: 'POST', body: { code, name, groupId, routeId, dailyLimit, config, limitProfileId, commissionProfileId, payoutProfileId, ...(pass ? { password: pass } : {}) } });
      if (!active) await api(`/bancas/${out.banca.id}`, { method: 'PUT', body: { active: false } });
      await refresh();
      window.openSubmenuPage('bancas');
      showSecrets(`Banca #${code} creada`, [secretsFor({ code, name, ...out.terminal })]);
    } catch (err) { toast(err.message, 'error'); }
  };

  window.deleteBancaFromEditor = async function () {
    const id = val('form-banca-edit-id');
    if (!id) return;
    if (!confirm('¿Eliminar esta banca y su terminal? Si ya tiene tickets no se podrá: en ese caso desactívela.')) return;
    const ok = await act(() => api(`/bancas/${id}`, { method: 'DELETE' }), 'Banca eliminada.');
    if (ok) window.openSubmenuPage('bancas');
  };

  // Lote: las claves las crea el servidor
  const origPreview = window.renderAutoBancaDraftPreview;
  window.renderAutoBancaDraftPreview = function () {
    origPreview();
    const rows = document.querySelectorAll('#auto-banca-preview-tbody tr');
    rows.forEach((tr, i) => {
      const it = generatedBancasDraft[i];
      if (it && tr.children[2]) tr.children[2].textContent = `${it.code} / (clave automática)`;
    });
  };

  window.saveGeneratedBancasToDatabase = async function () {
    const draft = generatedBancasDraft;
    if (!draft || !draft.length) return toast('Primero pulse "Generar Lote".', 'warning');
    const btn = $('btn-save-auto-bancas-db');
    if (btn) { btn.disabled = true; btn.textContent = 'Guardando…'; }
    try {
      const out = await api('/bancas/batch', {
        method: 'POST',
        body: { groupId: draft[0].groupId, routeId: draft[0].routeId || null, items: draft.map((d) => ({ code: d.code, name: d.name, dailyLimit: d.dailyLimit })) },
      });
      generatedBancasDraft.length = 0;
      window.renderAutoBancaDraftPreview();
      await refresh();
      window.openSubmenuPage('bancas');
      showSecrets(`${out.created.length} bancas creadas`, out.created.map(secretsFor));
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Guardar en Base de Datos'; }
    }
  };

  // ------------------------------------------------------------------ terminales
  const PRINTER_CODE = { 'Térmica Bluetooth 58mm': 'bt58', 'Térmica Bluetooth 80mm': 'bt80', 'Sunmi InnerPrinter': 'sunmi' };

  const origSelectTerm = window.selectTerminalToModify;
  window.selectTerminalToModify = function (id) {
    origSelectTerm(id);
    const t = db.terminals.find((x) => x.id === id);
    if (!t) return;
    $('edit-term-paircode').value = '';
    $('edit-term-paircode').readOnly = false;
    $('edit-term-pass').value = '';
    $('edit-term-pass').placeholder = 'Vacío = no cambiar (mínimo 6 caracteres)';
    $('edit-term-banca-code').readOnly = true;
    $('edit-term-cashier').readOnly = true;
    const lbl = $('dobet-bound-note') || (() => { const d = document.createElement('div'); d.id = 'dobet-bound-note'; d.style.cssText = 'font-size:11px;font-weight:700;margin-top:4px;color:#475569'; $('edit-term-paircode').parentElement.appendChild(d); return d; })();
    lbl.textContent = t.bound ? 'Enlazada a un teléfono. Para cambiar de teléfono, escriba el Código de Validación del teléfono nuevo y presione Autorizar teléfono.'
      : t.deviceAuth ? `Autorizado el teléfono ${t.deviceAuth}: queda enlazado cuando entre por primera vez.`
        : 'Sin autorizar: pida al encargado el Código de Validación (app → ⚙ → Código de validación), escríbalo aquí y presione Autorizar teléfono.';
  };

  // La app genera el Código de Validación del teléfono; la oficina lo autoriza aquí.
  window.detectApkImeiValidationCode = async function () {
    const id = val('edit-term-id');
    const t = db.terminals.find((x) => x.id === id);
    if (!t) return;
    const code = val('edit-term-paircode').trim().toUpperCase();
    if (!/^[0-9A-Z]{4}-?[0-9A-Z]{4}$/.test(code)) return toast('Escriba el Código de Validación que aparece en el teléfono (ej. AB3D-7KMP).', 'error');
    if (!confirm(`¿Autorizar el teléfono ${code} para la terminal ${t.cashier}?${t.bound ? '\n\nEl teléfono que usa ahora quedará fuera.' : ''}`)) return;
    try {
      const out = await api(`/terminals/${t.sid}/authorize-device`, { method: 'POST', body: { code } });
      await refresh();
      window.selectTerminalToModify(id);
      toast(`Teléfono ${out.code} autorizado. Ya puede entrar con su usuario y clave.`, 'success');
    } catch (err) { toast(err.message, 'error'); }
  };

  window.handleUpdateExistingTerminal = async function (e) {
    e.preventDefault();
    const t = db.terminals.find((x) => x.id === val('edit-term-id'));
    if (!t) return;
    const b = db.bancas.find((x) => x.id === t.bancaId);
    if (!b) return;
    const pass = val('edit-term-pass').trim();
    if (pass && pass.length < 6) return toast('La clave debe tener al menos 6 caracteres.', 'error');
    const active = val('edit-term-online') === 'true';
    const perms = {
      voidPos: $('edit-term-perm-void').checked, payPrize: $('edit-term-perm-pay').checked, superPale: $('edit-term-perm-sp').checked,
      recargas: $('edit-term-perm-recargas').checked, instantanea: $('edit-term-perm-inst').checked,
    };
    // Todo lo que no tiene columna propia se guarda tal cual en "config".
    const cfg = {};
    ['edit-term-show-logo:showLogo', 'edit-term-val-devuelta:valDevuelta', 'edit-term-hab-loteria:habLoteria', 'edit-term-hab-recarga:habRecarga',
      'edit-term-hab-seguros:habSeguros', 'edit-term-hab-bingo:habBingo', 'edit-term-hab-pend-pago:habPendPago', 'edit-term-jug-dup:jugDup',
      'edit-term-barcode:barcode', 'edit-term-banca-movil:bancaMovil', 'edit-term-printer-cmd:printerCmd', 'edit-term-type:termType',
      'edit-term-val-bt:valBt', 'edit-term-val-emp:valEmp', 'edit-term-no-tk-recarga:noTkRecarga', 'edit-term-no-vis-tk:noVisTk',
      'edit-term-footer-recargas:footerRecargas', 'edit-term-movil:movil', 'edit-term-mobile-printer-type:mobilePrinterType',
      'edit-term-mobile-printer-cmd:mobilePrinterCmd', 'edit-term-screen-code:screenCode', 'edit-term-scanner-type:scannerType',
      'edit-term-logo-type:logoType', 'edit-term-vende-boleto:vendeBoleto', 'edit-term-board-profile:boardProfile', 'edit-term-comment:comment',
    ].forEach((pair) => { const [id, key] = pair.split(':'); cfg[key] = val(id); });
    cfg.refreshSec = parseInt(val('edit-term-refresh-sec'), 10) || 60;
    cfg.inactMin = parseInt(val('edit-term-inact-min'), 10) || 0;
    cfg.maxInactMin = parseInt(val('edit-term-max-inact-min'), 10) || 0;
    cfg.perms = perms;

    const printer = PRINTER_CODE[val('edit-term-printer-type')];
    const ok = await act(async () => {
      await api(`/bancas/${b.id}`, { method: 'PUT', body: {
        name: val('edit-term-banca-name').trim() || b.name, groupId: val('edit-term-banca-group'), routeId: val('edit-term-banca-route') || null,
        dailyLimit: parseFloat(val('edit-term-limit')) || 0, active,
        header1: val('edit-term-hdr1').trim(), header2: val('edit-term-hdr2').trim(), address: val('edit-term-address').trim(),
        phone: val('edit-term-phone').trim(), footer: val('edit-term-footer').trim(),
      } });
      await api(`/terminals/${t.sid}`, { method: 'PUT', body: {
        name: val('edit-term-name').trim() || t.name, active, perms: { void: perms.voidPos, pay: perms.payPrize }, config: cfg,
        ...(printer ? { printerType: printer } : {}), ...(pass ? { password: pass } : {}),
      } });
    }, `Terminal ${t.id} guardada.`);
    if (ok) window.openSubmenuPage('terminales');
  };

  window.deleteTerminalFromEditor = async function () {
    const t = db.terminals.find((x) => x.id === val('edit-term-id'));
    if (!t) return;
    if (!confirm('¿Eliminar esta terminal? Si ya vendió tickets no se podrá: en ese caso desactívela.')) return;
    const ok = await act(() => api(`/terminals/${t.sid}`, { method: 'DELETE' }), 'Terminal eliminada.');
    if (ok) window.openSubmenuPage('terminales');
  };

  // ------------------------------------------------------------------ loterías y pizarra
  // Formulario de lotería (agregar / editar). Solo el superadministrador puede guardar.
  window.lfDayToggle = function (i) {
    const on = $(`lf-on-${i}`).checked;
    $(`lf-close-${i}`).disabled = !on;
    $(`lf-draw-${i}`).disabled = !on;
    $(`lf-close-${i}`).style.opacity = on ? '1' : '.4';
    $(`lf-draw-${i}`).style.opacity = on ? '1' : '.4';
  };

  window.openLotteryForm = function (id) {
    const l = id ? db.lotteries.find((x) => x.id === id) : null;
    const n = Math.max(db.lotteries.length + 1, 20);
    $('lf-sort').innerHTML = Array.from({ length: n }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
    $('lf-title').textContent = l ? `Loterías · ${l.name}` : 'Loterías · Nueva';
    $('lf-id').value = l ? l.id : '';
    $('lf-name').value = l ? l.name : '';
    $('lf-abbr').value = l ? (l.abbr || '') : '';
    $('lf-sort').value = String(l ? (l.sort || 1) : db.lotteries.length + 1);
    $('lf-active').value = l && l.active === false ? 'false' : 'true';
    $('lf-product').value = l ? (l.productUnique || '') : '';
    $('lf-type').value = l ? (l.lotteryType || 'local') : 'local';
    $('lf-emergency').value = l && l.allowEmergency === false ? 'false' : 'true';
    $('lf-auto').value = l && l.autoPrize ? 'true' : 'false';
    $('lf-open').value = l ? (l.openTime || '00:00') : '07:00';
    $('lf-max').value = l ? (l.maxCloseTime || '') : '';
    const sched = l && Array.isArray(l.schedule) && l.schedule.length === 7 ? l.schedule : null;
    for (let i = 0; i < 7; i++) {
      const d = sched ? sched[i] : null;
      $(`lf-on-${i}`).checked = d ? !!d.on : true;
      $(`lf-close-${i}`).value = d && d.close ? d.close : (l ? l.baseCloseTime : '');
      $(`lf-draw-${i}`).value = d && d.draw ? d.draw : '';
      window.lfDayToggle(i);
    }
    window.openSubmenuPage('loteria-form');
    window.scrollTo(0, 0);
  };

  window.saveLottery = async function (e) {
    e.preventDefault();
    const schedule = [];
    for (let i = 0; i < 7; i++) {
      const on = $(`lf-on-${i}`).checked;
      const close = $(`lf-close-${i}`).value;
      if (on && !close) return toast('Ponga la hora de cierre de cada día que juega.', 'error');
      schedule.push({ on, close: close || null, draw: $(`lf-draw-${i}`).value || null });
    }
    const body = {
      name: val('lf-name').trim(), abbr: val('lf-abbr').trim(), sort: Number(val('lf-sort')),
      active: val('lf-active') === 'true', productUnique: val('lf-product') || null, lotteryType: val('lf-type'),
      allowEmergency: val('lf-emergency') === 'true', autoPrize: val('lf-auto') === 'true',
      openTime: val('lf-open'), maxCloseTime: val('lf-max') || null, schedule,
    };
    const id = val('lf-id');
    body.adminPass = await askAdminPass(id ? `Va a editar la lotería ${body.name}.` : `Va a crear la lotería ${body.name}.`);
    if (!body.adminPass) return;
    const ok = await act(
      () => api(id ? `/lotteries/${encodeURIComponent(id)}` : '/lotteries', { method: id ? 'PUT' : 'POST', body }),
      id ? 'Lotería actualizada.' : 'Lotería agregada.',
    );
    if (ok) window.openSubmenuPage('loterias');
  };

  window.lotteryEmergency = async function (id, closed) {
    const l = db.lotteries.find((x) => x.id === id);
    const name = l ? l.name : id;
    const msg = closed
      ? `¿Cerrar ${name} por emergencia? Se detiene la venta HOY en todas las bancas. Mañana abre sola.`
      : `¿Reabrir ${name}? Las bancas podrán vender otra vez si todavía no llegó la hora de cierre.`;
    if (!confirm(msg)) return;
    await act(() => api(`/lotteries/${encodeURIComponent(id)}/emergency`, { method: 'POST', body: { closed } }),
      closed ? 'Lotería cerrada por emergencia.' : 'Lotería reabierta.');
  };

  // ------------------------------------------------------------------ límites de venta
  const LM_TYPES = ['quiniela', 'pale', 'super_pale', 'tripleta'];
  let lmValues = {};   // lmValues[tipo][loteríaId][día] = monto (texto)
  let lmType = 'quiniela';

  function fillLimitSelect() {
    const bsel = $('form-banca-limit-mode');
    if (bsel) {
      const cur = bsel.value;
      bsel.innerHTML = '<option value="">Utilizar el del grupo</option>'
        + (db.limitProfiles || []).map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
      bsel.value = [...bsel.options].some((o) => o.value === cur) ? cur : '';
    }
    const sel = $('form-grp-limit-mode');
    if (!sel) return;
    const cur = sel.value;
    const def = (db.limitProfiles || []).find((x) => x.id === db.consortiumLimitProfileId);
    sel.innerHTML = `<option value="">Límite: ${def ? esc(def.name) : 'ninguno'} (consorcio)</option>`
      + (db.limitProfiles || []).map((x) => `<option value="${x.id}">Límite: ${esc(x.name)}</option>`).join('');
    sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
  }

  async function loadLimitList() {
    const body = $('limits-tbody');
    if (!body) return;
    try {
      const { limits } = await api('/limits');
      body.innerHTML = limits.length ? limits.map((l) => {
        const parts = [];
        if (l.consortiums) parts.push(`${l.consortiums} consorcio${l.consortiums > 1 ? 's' : ''}`);
        if (l.groups) parts.push(`${l.groups} grupo${l.groups > 1 ? 's' : ''}`);
        if (l.bancas) parts.push(`${l.bancas} banca${l.bancas > 1 ? 's' : ''}`);
        return `<tr>
          <td class="p-2.5 font-bold text-[#0038A8]">${esc(l.name)}</td>
          <td class="p-2.5 text-slate-600">${esc(l.comment || '')}</td>
          <td class="p-2.5 text-center">${parts.join(', ') || '<span class="text-slate-400">Sin asignar</span>'}</td>
          <td class="p-2.5 text-center"><button type="button" onclick="openLimitForm(${l.id})" class="px-2.5 py-1 rounded border border-[#0038A8] text-[#0038A8] font-bold hover:bg-blue-50">Editar</button></td>
          <td class="p-2.5 text-center"><button type="button" onclick="deleteLimit(${l.id})" class="px-2.5 py-1 rounded bg-[#CE1126] text-white font-bold">Eliminar</button></td>
        </tr>`;
      }).join('') : '<tr><td colspan="5" class="p-4 text-center text-slate-500">Todavía no hay registros. Toque "Crear Nuevo Registro".</td></tr>';
    } catch (err) {
      body.innerHTML = `<tr><td colspan="5" class="p-4 text-center text-[#CE1126]">${esc(err.message)}</td></tr>`;
    }
  }

  function lmCell(lot, d) {
    const v = (((lmValues[lmType] || {})[lot] || {})[d]);
    return v === undefined || v === null ? '' : v;
  }

  function lmRender() {
    document.querySelectorAll('.lm-tab').forEach((b) => {
      const on = b.dataset.type === lmType;
      b.className = `lm-tab px-4 py-2 border border-b-0 rounded-t ${on ? 'bg-white text-[#0038A8] font-bold border-slate-300 -mb-px' : 'bg-slate-50 text-slate-500 border-slate-200'}`;
    });
    $('lm-tbody').innerHTML = db.lotteries.map((l) => `
      <tr data-lot="${esc(l.id)}" class="lm-row align-top">
        <td class="p-2 font-semibold">${esc(l.name)}</td>
        ${[0, 1, 2, 3, 4, 5, 6].map((d) => `
          <td class="p-1.5">
            <input type="number" min="0" step="0.01" inputmode="decimal" data-day="${d}" value="${esc(lmCell(l.id, d))}"
                   class="lm-in w-20 h-9 px-1.5 border border-slate-300 text-right font-mono" placeholder="—">
            <button type="button" data-copy="${d}" class="lm-act hidden block mx-auto text-[11px] text-[#0038A8] font-bold hover:underline mt-0.5">Copiar</button>
          </td>`).join('')}
        <td class="p-2"><button type="button" data-fill="1" class="lm-act hidden text-xs text-[#0038A8] font-extrabold hover:underline">Completar</button></td>
      </tr>`).join('');
  }

  function lmStore(lot, d, v) {
    lmValues[lmType] = lmValues[lmType] || {};
    lmValues[lmType][lot] = lmValues[lmType][lot] || {};
    lmValues[lmType][lot][d] = v;
  }

  document.addEventListener('input', (e) => {
    if (!e.target.classList || !e.target.classList.contains('lm-in')) return;
    lmStore(e.target.closest('tr').dataset.lot, Number(e.target.dataset.day), e.target.value);
  });
  document.addEventListener('focusin', (e) => {
    const row = e.target.closest && e.target.closest('.lm-row');
    if (!row) return;
    document.querySelectorAll('.lm-act').forEach((b) => b.classList.add('hidden'));
    row.querySelectorAll('.lm-act').forEach((b) => b.classList.remove('hidden'));
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.lm-act');
    if (!b) return;
    const row = b.closest('tr');
    if (b.dataset.copy !== undefined) {
      const d = Number(b.dataset.copy);
      const v = row.querySelector(`.lm-in[data-day="${d}"]`).value;
      db.lotteries.forEach((l) => lmStore(l.id, d, v));
      lmRender();
      toast('Valor copiado a toda la columna.', 'info');
    } else if (b.dataset.fill) {
      const ins = [...row.querySelectorAll('.lm-in')];
      const first = ins.find((i) => i.value !== '');
      if (!first) return toast('Escriba un monto en la fila primero.', 'warning');
      ins.forEach((i) => { i.value = first.value; lmStore(row.dataset.lot, Number(i.dataset.day), first.value); });
    }
  });

  window.limitTab = function (t) { lmType = t; lmRender(); };

  window.openLimitForm = async function (id) {
    lmValues = {}; lmType = 'quiniela';
    $('lm-id').value = id || '';
    $('lm-name').value = id ? '' : 'GLOBAL';
    $('lm-comment').value = '';
    if (id) {
      try {
        const data = await api(`/limits/${id}`);
        $('lm-name').value = data.limit.name;
        $('lm-comment').value = data.limit.comment || '';
        for (const v of data.values) {
          lmValues[v.type] = lmValues[v.type] || {};
          lmValues[v.type][v.lotteryId] = lmValues[v.type][v.lotteryId] || {};
          lmValues[v.type][v.lotteryId][v.dow] = Number(v.amount).toFixed(2);
        }
      } catch (err) { return toast(err.message, 'error'); }
    }
    window.openSubmenuPage('limite-form');
    lmRender();
    window.scrollTo(0, 0);
  };

  window.saveLimit = async function (e) {
    e.preventDefault();
    const values = [];
    for (const t of LM_TYPES) {
      for (const [lot, days] of Object.entries(lmValues[t] || {})) {
        for (const [d, v] of Object.entries(days)) {
          if (v !== '' && v !== null && v !== undefined) values.push({ type: t, lotteryId: lot, dow: Number(d), amount: Number(v) });
        }
      }
    }
    const id = val('lm-id');
    const body = { name: val('lm-name').trim().toUpperCase(), comment: val('lm-comment').trim(), values };
    const ok = await act(() => api(id ? `/limits/${id}` : '/limits', { method: id ? 'PUT' : 'POST', body }),
      id ? 'Registro de límites actualizado.' : 'Registro de límites creado.');
    if (ok) window.openSubmenuPage('limites');
  };

  window.deleteLimit = async function (id) {
    if (!confirm('¿Eliminar este registro de límites? Los grupos y consorcios que lo usan quedarán sin tope (o con el del consorcio).')) return;
    if (await act(() => api(`/limits/${id}`, { method: 'DELETE' }), 'Registro eliminado.')) loadLimitList();
  };

  // Al abrir la página Límites, cargar la lista
  const origOpenSub = window.openSubmenuPage;
  window.openSubmenuPage = function (key) {
    if (pageBlocked(key)) { toast('Esta opción no está activa para su consorcio', 'error'); return; }
    origOpenSub(key);
    document.body.classList.add('mv-sub');
    if (key === 'limites') loadLimitList();
    if (key === 'comisiones') loadCommissionList();
    if (key === 'pagos') loadPayoutList();
    if (key === 'monitorear-balance') window.setBalanceSubTab(balTab);
    if (key === 'cobrador') window.respBack();
    if (key === 'cuentas-contables') { window.accReset(); accLoad(); }
    if (key === 'supervisores') window.supBack();
    if (key === 'recargas') rcLoad();
    if (key === 'mensajes-pos') mpLoad();
    if (key === 'doble-verificacion') tfLoad();
    if (key === 'pizarra-auto') arLoad();
    if (key === 'app-pos') apLoad();
    if (key === 'reporte-ventas') { rvData = null; $('rv-report').classList.add('hidden'); rvInit(); }
  };

  // ------------------------------------------------------------------ panel en el teléfono
  // Inicio móvil: solo estas opciones. En la computadora se ve todo igual.
  const MOVIL = ['bancas', 'terminales', 'monitor', 'manejo-ticket', 'pagos', 'controles', 'monitorear-balance', 'reporte-ventas'];
  function mvSetup() {
    const home = $('spa-home-view');
    if (!home) return;
    home.querySelectorAll('button[onclick^="openSubmenuPage"]').forEach((b) => {
      const k = (b.getAttribute('onclick').match(/openSubmenuPage\('([^']+)'\)/) || [])[1];
      if (MOVIL.includes(k)) b.setAttribute('data-movil', '1');
    });
    // secciones del Inicio que no tienen ninguna opción móvil, y la pizarra de premios
    home.querySelectorAll(':scope > div').forEach((blk) => {
      if (blk.matches('[data-mv-hide]')) { blk.classList.add('mv-hide'); return; }
      if (blk.id === 'home-tope') return;
      const hasBtn = blk.querySelector('button[onclick^="openSubmenuPage"]');
      if (hasBtn && !blk.querySelector('[data-movil]')) blk.classList.add('mv-hide');
    });
    home.querySelectorAll('h2').forEach((h) => {
      const box = h.closest('div.space-y-3, div.rounded-2xl');
      const grid = box && box.querySelector('div.grid');
      if (grid && !grid.querySelector('[data-movil]')) grid.parentElement.classList.add('mv-hide');
    });
  }
  // tablas anchas → tarjetas en el teléfono (Bancas, Terminales, Pagos)
  function mvLabel(table) {
    const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    table.querySelectorAll('tbody tr').forEach((tr) => {
      [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label')) td.setAttribute('data-label', heads[i] || ''); });
    });
  }
  function mvCards() {
    ['bancas-tbody', 'terminales-tbody', 'payouts-tbody'].forEach((id) => {
      const tb = $(id);
      if (!tb) return;
      const table = tb.closest('table');
      table.classList.add('mv-cards');
      const wrap = table.parentElement;
      if (wrap && /overflow/.test(wrap.className)) wrap.classList.add('mv-scroll-off');
      mvLabel(table);
      new MutationObserver(() => mvLabel(table)).observe(tb, { childList: true });
    });
  }
  const origGoHome = window.goHomeMenu;
  window.goHomeMenu = function () { document.body.classList.remove('mv-sub'); return origGoHome.apply(this, arguments); };
  // botón "Ver todas las opciones": en el teléfono muestra el menú completo (y se acuerda de la elección)
  function mvApplyAll(on) {
    document.body.classList.toggle('mv-all', on);
    if ($('mv-all-txt')) $('mv-all-txt').textContent = on ? 'Ver menos opciones' : 'Ver todas las opciones';
    if ($('mv-all-ico')) $('mv-all-ico').className = 'fa-solid fa-chevron-' + (on ? 'up' : 'down');
  }
  window.mvToggleAll = function () {
    const on = !document.body.classList.contains('mv-all');
    mvApplyAll(on);
    try { localStorage.setItem('dobet-mv-all', on ? '1' : '0'); } catch { /* sin almacenamiento */ }
  };
  try { mvApplyAll(localStorage.getItem('dobet-mv-all') === '1'); } catch { /* sin almacenamiento */ }
  mvSetup(); mvCards();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/panel/sw.js', { scope: '/panel/' }).catch(() => {});

  // ------------------------------------------------------------------ comisiones y pagos
  const PF_TYPES = ['quiniela', 'pale', 'super_pale', 'tripleta'];
  const PAY_COLS = {
    quiniela: ['1er Premio', '2do Premio', '3er Premio', 'Dobles'],
    pale: ['1ra y 2da', '1ra y 3ra', '2da y 3ra'],
    super_pale: ['Pago'],
    tripleta: ['3 números', '2 números'],
  };
  const optList = (list, first) => `<option value="">${first}</option>` + (list || []).map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  function setSel(id, html) {
    const el = $(id);
    if (!el) return;
    const cur = el.value;
    el.innerHTML = html;
    el.value = [...el.options].some((o) => o.value === cur) ? cur : '';
  }
  function fillProfileSelects() {
    setSel('form-grp-comm', optList(db.commissionProfiles, 'Comisión: ninguna').replace(/<option value="(\d+)">/g, '<option value="$1">Comisión: '));
    setSel('form-grp-payout', optList(db.payoutProfiles, 'Pago: del grupo (60-8-4)').replace(/<option value="(\d+)">/g, '<option value="$1">Pago: '));
    setSel('form-banca-comm', optList(db.commissionProfiles, 'Utilizar el del grupo'));
    setSel('form-banca-payout', optList(db.payoutProfiles, 'Utilizar el del grupo'));
  }
  function pfTabs(container, type) {
    document.querySelectorAll(`#${container} .pf-tab`).forEach((b) => {
      const on = b.dataset.type === type;
      b.className = `pf-tab px-4 py-2 border border-b-0 rounded-t ${on ? 'bg-white text-[#0038A8] font-bold border-slate-300 -mb-px' : 'bg-slate-50 text-slate-500 border-slate-200'}`;
    });
  }
  const assigned = (x) => {
    const parts = [];
    if (x.groups) parts.push(`${x.groups} grupo${x.groups > 1 ? 's' : ''}`);
    if (x.bancas) parts.push(`${x.bancas} banca${x.bancas > 1 ? 's' : ''}`);
    return parts.join(', ') || '<span class="text-slate-400">Sin asignar</span>';
  };
  const btnEdit = (fn, id) => `<button type="button" onclick="${fn}(${id})" class="px-2.5 py-1 rounded border border-[#0038A8] text-[#0038A8] font-bold hover:bg-blue-50">Editar</button>`;
  const btnDel = (fn, id) => `<button type="button" onclick="${fn}(${id})" class="px-2.5 py-1 rounded bg-[#CE1126] text-white font-bold">Eliminar</button>`;

  // ---- Comisiones
  let cmValues = {}; let cmType = 'quiniela';
  async function loadCommissionList() {
    const body = $('commissions-tbody');
    try {
      const { commissions } = await api('/commissions');
      body.innerHTML = commissions.length ? commissions.map((c) => `<tr>
        <td class="p-2.5 font-bold text-[#0038A8]">${esc(c.name)}</td><td class="p-2.5 text-slate-600">${esc(c.comment || '')}</td>
        <td class="p-2.5 text-center">${assigned(c)}</td>
        <td class="p-2.5 text-center">${btnEdit('openCommissionForm', c.id)}</td><td class="p-2.5 text-center">${btnDel('deleteCommission', c.id)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="p-4 text-center text-slate-500">Todavía no hay registros. Toque "Crear Nuevo Registro".</td></tr>';
    } catch (err) { body.innerHTML = `<tr><td colspan="5" class="p-4 text-center text-[#CE1126]">${esc(err.message)}</td></tr>`; }
  }
  function cmRender() {
    pfTabs('cm-tabs', cmType);
    const cur = cmValues[cmType] || {};
    $('cm-tbody').innerHTML = db.lotteries.map((l) => `
      <tr class="pf-row" data-lot="${esc(l.id)}">
        <td class="p-2 font-semibold">${esc(l.name)}</td>
        <td class="p-2"><input type="number" min="0" max="100" step="0.01" data-cm="1" value="${esc(cur[l.id] ?? '')}" placeholder="—"
               class="w-24 h-9 px-2 border border-slate-300 text-right font-mono"> %
          <button type="button" data-cmcopy="1" class="pf-act hidden block text-[11px] text-[#0038A8] font-bold hover:underline mt-0.5">Copiar</button></td>
      </tr>`).join('');
  }
  window.commissionTab = function (t) { cmType = t; cmRender(); };
  window.openCommissionForm = async function (id) {
    cmValues = {}; cmType = 'quiniela';
    $('cm-id').value = id || ''; $('cm-name').value = ''; $('cm-comment').value = '';
    if (id) {
      try {
        const d = await api(`/commissions/${id}`);
        $('cm-name').value = d.commission.name; $('cm-comment').value = d.commission.comment || '';
        d.values.forEach((v) => { (cmValues[v.type] = cmValues[v.type] || {})[v.lotteryId] = Number(v.pct).toFixed(2); });
      } catch (err) { return toast(err.message, 'error'); }
    }
    window.openSubmenuPage('comision-form'); cmRender(); window.scrollTo(0, 0);
  };
  window.saveCommission = async function (e) {
    e.preventDefault();
    const values = [];
    PF_TYPES.forEach((t) => Object.entries(cmValues[t] || {}).forEach(([lot, v]) => { if (v !== '') values.push({ type: t, lotteryId: lot, pct: Number(v) }); }));
    const id = val('cm-id');
    const ok = await act(() => api(id ? `/commissions/${id}` : '/commissions', { method: id ? 'PUT' : 'POST', body: { name: val('cm-name').trim(), comment: val('cm-comment').trim(), values } }),
      id ? 'Comisión actualizada.' : 'Comisión creada.');
    if (ok) window.openSubmenuPage('comisiones');
  };
  window.deleteCommission = async function (id) {
    if (!confirm('¿Eliminar este registro de comisiones?')) return;
    if (await act(() => api(`/commissions/${id}`, { method: 'DELETE' }), 'Registro eliminado.')) loadCommissionList();
  };

  // ---- Pagos
  let pyValues = {}; let pyType = 'quiniela'; let pyId = null;
  async function loadPayoutList() {
    const body = $('payouts-tbody');
    try {
      const { payouts } = await api('/payouts');
      body.innerHTML = payouts.length ? payouts.map((p) => `<tr>
        <td class="p-2.5"><b class="text-[#0038A8]">${esc(p.name)}</b><span class="block text-[11px] text-slate-500">${assigned(p)}</span></td>
        <td class="p-2.5 text-center">${btnEdit('openPayoutForm', p.id)}</td>
        <td class="p-2.5 text-center"><button type="button" data-name="${esc(p.name)}" onclick="assignPayout(${p.id}, this.dataset.name)" class="px-2.5 py-1 rounded bg-[#0038A8] text-white font-bold"><i class="fa-solid fa-share"></i> Asignar</button></td>
        <td class="p-2.5 text-center">${btnDel('deletePayout', p.id)}</td></tr>`).join('')
        : '<tr><td colspan="4" class="p-4 text-center text-slate-500">Todavía no hay registros. Toque "Crear Nuevo Registro".</td></tr>';
    } catch (err) { body.innerHTML = `<tr><td colspan="4" class="p-4 text-center text-[#CE1126]">${esc(err.message)}</td></tr>`; }
  }
  function pyRender() {
    pfTabs('py-tabs', pyType);
    const cols = PAY_COLS[pyType];
    $('py-head').innerHTML = '<th class="p-2 w-32">Lotería</th>' + cols.map((c) => `<th class="p-2">${c}</th>`).join('') + '<th class="p-2 w-20"></th>';
    const cur = pyValues[pyType] || {};
    $('py-tbody').innerHTML = db.lotteries.map((l) => `
      <tr class="pf-row" data-lot="${esc(l.id)}">
        <td class="p-2 font-semibold">${esc(l.name)}</td>
        ${cols.map((_, i) => `<td class="p-1.5"><input type="number" min="0" step="0.01" data-py="${i}" value="${esc(((cur[l.id] || [])[i]) ?? '')}" placeholder="0.00"
              class="w-24 h-9 px-2 border border-slate-300 text-right font-mono"></td>`).join('')}
        <td class="p-2"><button type="button" data-pycopy="1" class="pf-act hidden text-xs text-[#0038A8] font-extrabold hover:underline">Copiar</button></td>
      </tr>`).join('');
  }
  window.payoutTab = function (t) { pyType = t; pyRender(); };
  window.openPayoutForm = async function (id) {
    pyValues = {}; pyType = 'quiniela'; pyId = id || null;
    $('py-id').value = id || ''; $('py-name').value = ''; $('py-comment').value = '';
    $('py-comm').innerHTML = optList(db.commissionProfiles, 'Ninguno');
    $('py-sup').innerHTML = optList(db.commissionProfiles, 'Ninguno');
    $('py-usage-btn').classList.toggle('hidden', !id);
    if (id) {
      try {
        const d = await api(`/payouts/${id}`);
        $('py-name').value = d.payout.name; $('py-comment').value = d.payout.comment || '';
        $('py-comm').value = d.payout.commissionProfileId ? String(d.payout.commissionProfileId) : '';
        $('py-sup').value = d.payout.supCommissionProfileId ? String(d.payout.supCommissionProfileId) : '';
        d.values.forEach((v) => {
          (pyValues[v.type] = pyValues[v.type] || {})[v.lotteryId] = [v.v1, v.v2, v.v3, v.v4].map((x) => Number(x).toFixed(2));
        });
      } catch (err) { return toast(err.message, 'error'); }
    }
    window.openSubmenuPage('pago-form'); pyRender(); window.scrollTo(0, 0);
  };
  window.savePayout = async function (e) {
    e.preventDefault();
    const values = [];
    PF_TYPES.forEach((t) => Object.entries(pyValues[t] || {}).forEach(([lot, arr]) => {
      const nums = [0, 1, 2, 3].map((i) => Number(arr[i] || 0));
      if (nums.some((n) => n > 0)) values.push({ type: t, lotteryId: lot, v1: nums[0], v2: nums[1], v3: nums[2], v4: nums[3] });
    }));
    const id = val('py-id');
    const body = {
      name: val('py-name').trim(), comment: val('py-comment').trim(), values,
      commissionProfileId: val('py-comm') ? Number(val('py-comm')) : null,
      supCommissionProfileId: val('py-sup') ? Number(val('py-sup')) : null,
    };
    const ok = await act(() => api(id ? `/payouts/${id}` : '/payouts', { method: id ? 'PUT' : 'POST', body }), id ? 'Pagos actualizados.' : 'Registro de pagos creado.');
    if (ok) window.openSubmenuPage('pagos');
  };
  window.deletePayout = async function (id) {
    if (!confirm('¿Eliminar este registro de pagos? Los grupos y bancas que lo usan volverán a los pagos del grupo.')) return;
    if (await act(() => api(`/payouts/${id}`, { method: 'DELETE' }), 'Registro eliminado.')) loadPayoutList();
  };

  // Editar valores, Copiar (fila o columna) en ambas tablas
  document.addEventListener('input', (e) => {
    const row = e.target.closest && e.target.closest('.pf-row');
    if (!row) return;
    const lot = row.dataset.lot;
    if (e.target.dataset.cm) (cmValues[cmType] = cmValues[cmType] || {})[lot] = e.target.value;
    if (e.target.dataset.py !== undefined) {
      const cur = (pyValues[pyType] = pyValues[pyType] || {});
      cur[lot] = cur[lot] || [];
      cur[lot][Number(e.target.dataset.py)] = e.target.value;
    }
  });
  document.addEventListener('focusin', (e) => {
    const row = e.target.closest && e.target.closest('.pf-row');
    if (!row) return;
    document.querySelectorAll('.pf-act').forEach((b) => b.classList.add('hidden'));
    row.querySelectorAll('.pf-act').forEach((b) => b.classList.remove('hidden'));
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-cmcopy],[data-pycopy]');
    if (!b) return;
    const row = b.closest('tr');
    if (b.dataset.cmcopy) {
      const v = row.querySelector('[data-cm]').value;
      const cur = (cmValues[cmType] = cmValues[cmType] || {});
      db.lotteries.forEach((l) => { cur[l.id] = v; });
      cmRender();
    } else {
      const vals = [...row.querySelectorAll('[data-py]')].map((i) => i.value);
      const cur = (pyValues[pyType] = pyValues[pyType] || {});
      db.lotteries.forEach((l) => { cur[l.id] = [...vals]; });
      pyRender();
    }
    toast('Copiado a todas las loterías.', 'info');
  });

  // ---- Ventana Grupos/Bancas (ver y asignar)
  let gb = { mode: 'view', tab: 'groups', id: null, groups: new Set(), bancas: new Set() };
  function gbRender() {
    document.querySelectorAll('.gb-tab').forEach((b) => {
      const on = b.dataset.gb === gb.tab;
      b.className = `gb-tab px-5 py-2 border border-b-0 rounded-t ${on ? 'bg-white text-slate-700 border-slate-300 -mb-px border-t-2 border-t-[#0038A8]' : 'bg-slate-50 text-slate-400 border-slate-200'}`;
    });
    const isG = gb.tab === 'groups';
    const all = isG ? db.groups.map((g) => ({ id: g.id, label: g.name }))
      : db.bancas.map((b) => ({ id: b.id, label: `${b.code} - ${b.name}` }));
    const set = isG ? gb.groups : gb.bancas;
    if (gb.mode === 'view') {
      const items = all.filter((x) => set.has(String(x.id)));
      $('gb-body').innerHTML = items.length ? `<ul class="list-disc pl-6 space-y-1.5 text-base">${items.map((x) => `<li>${esc(x.label)}</li>`).join('')}</ul>`
        : `<p class="text-slate-500">Ningún${isG ? ' grupo' : 'a banca'} usa este registro.</p>`;
    } else {
      $('gb-body').innerHTML = all.length ? all.map((x) => `<label class="flex items-center gap-2 py-1.5 border-b border-slate-100 text-base">
          <input type="checkbox" data-gbid="${x.id}" ${set.has(String(x.id)) ? 'checked' : ''} class="w-5 h-5 accent-[#0038A8]"> ${esc(x.label)}</label>`).join('')
        : '<p class="text-slate-500">No hay registros.</p>';
    }
  }
  document.addEventListener('change', (e) => {
    if (!e.target.dataset || !e.target.dataset.gbid) return;
    const set = gb.tab === 'groups' ? gb.groups : gb.bancas;
    if (e.target.checked) set.add(e.target.dataset.gbid); else set.delete(e.target.dataset.gbid);
  });
  async function gbOpen(id, mode, name) {
    try {
      const u = await api(`/payouts/${id}/usage`);
      gb = { mode, tab: 'groups', id, groups: new Set(u.groups.map((x) => String(x.id))), bancas: new Set(u.bancas.map((x) => String(x.id))) };
      $('gb-title').textContent = mode === 'view' ? 'Grupos/Bancas' : 'Asignar Pagos';
      $('gb-sub').textContent = mode === 'view' ? `Usan "${name}". La banca manda sobre el grupo.` : `Marque los grupos y bancas que usarán "${name}".`;
      $('gb-save').classList.toggle('hidden', mode === 'view');
      $('gb-modal').classList.remove('hidden');
      gbRender();
    } catch (err) { toast(err.message, 'error'); }
  }
  window.gbTab = function (t) { gb.tab = t; gbRender(); };
  window.gbClose = function () { $('gb-modal').classList.add('hidden'); };
  window.gbSave = async function () {
    const ok = await act(() => api(`/payouts/${gb.id}/assign`, { method: 'PUT', body: { groupIds: [...gb.groups].map(Number), bancaIds: [...gb.bancas].map(Number) } }), 'Pagos asignados.');
    if (ok) { window.gbClose(); loadPayoutList(); }
  };
  window.showPayoutUsage = function () { if (pyId) gbOpen(pyId, 'view', val('py-name')); };
  window.assignPayout = function (id, name) { gbOpen(id, 'assign', name); };

  // ------------------------------------------------------------------ Monitorear Balance (5 pestañas)
  let balTab = 'custodios';
  let balRows = [];
  const BAL = {
    custodios: { url: '/balance/custodians', ent: 'Custodio', grp: 'Grupo de Custodio', kind: 'custodio' },
    vendedores: { url: '/balance/custodians?kind=riferos', ent: 'Vendedor/Rifero', grp: 'Grupo', kind: 'custodio', add: 'Nuevo vendedor/rifero' },
    sucursales: { url: '/balance/branches', ent: 'Banca', grp: 'Grupo', kind: 'banca' },
    cajas: { url: '/balance/accounts', ent: 'Caja/Banco', grp: 'Grupo de Cajas/Bancos', kind: 'caja', add: 'Nueva caja/banco' },
    empleados: { url: '/balance/employees', ent: 'Empleado', grp: 'Departamento', kind: 'empleado', add: 'Nuevo empleado' },
  };
  const bm = (n) => { const v = Number(n || 0); return `${v < 0 ? '$-' : '$'}${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; };
  const bmc = (n, extra = '') => `<td class="py-2 px-2.5 text-right font-mono whitespace-nowrap ${Number(n) < 0 ? 'text-[#CE1126]' : ''} ${extra}">${bm(n)}</td>`;
  const sq = (fn, icon, title) => `<td class="py-1.5 px-2 text-center"><button type="button" onclick="${fn}" title="${title}" aria-label="${title}" class="w-11 h-8 rounded-[3px] bg-[#0038A8] hover:bg-[#002a80] text-white"><i class="fa-solid ${icon}"></i></button></td>`;
  const balDate = () => val('bal-f-date') || window.__serverToday || iso(new Date());

  function balFilters() {
    const t = BAL[balTab];
    const keep = { g: val('bal-f-group'), e: val('bal-f-ent'), d: val('bal-f-date'), days: val('bal-f-days') };
    let html = `<label for="bal-f-group">${t.grp}</label><select id="bal-f-group" onchange="renderMonitorearBalanceTable()" class="h-9 px-2 border border-slate-300 bg-white w-full"></select>
      <label for="bal-f-ent">${t.ent}</label><select id="bal-f-ent" onchange="renderMonitorearBalanceTable()" class="h-9 px-2 border border-slate-300 bg-white w-full"></select>
      <label for="bal-f-date">Fecha</label><input id="bal-f-date" type="date" onchange="renderMonitorearBalanceTable()" class="h-9 px-2 border border-slate-300 bg-slate-50 font-semibold w-44">`;
    if (balTab === 'sucursales') html += `<label for="bal-f-days">Días Sin Cuadrar (0=Todos)</label><input id="bal-f-days" type="number" min="0" value="0" onchange="renderMonitorearBalanceTable()" class="h-9 px-2 border border-slate-300 w-24">`;
    $('bal-filters').innerHTML = html;
    $('bal-f-date').value = keep.d || window.__serverToday || iso(new Date());
    if (balTab === 'sucursales' && keep.days) $('bal-f-days').value = keep.days;
    $('bal-add-btn').classList.toggle('hidden', !t.add);
    if (t.add) $('bal-add-label').textContent = t.add;
  }

  function fillBalSelects(rows) {
    const g = $('bal-f-group'); const e = $('bal-f-ent');
    const gv = g.value; const ev = e.value;
    let groups; let ents;
    if (balTab === 'sucursales') {
      groups = db.groups.map((x) => [x.id, x.name]);
      ents = db.bancas.filter((b) => !gv || gv === 'ALL' || b.groupId === gv).map((b) => [b.id, `${b.code} - ${b.name}`]);
    } else {
      groups = [...new Set(rows.map((r) => r.group))].map((x) => [x, x]);
      ents = rows.filter((r) => !gv || gv === 'ALL' || r.group === gv).map((r) => [String(r.id), r.name]);
    }
    g.innerHTML = '<option value="ALL">Todos...</option>' + groups.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('');
    e.innerHTML = '<option value="ALL">Todos...</option>' + ents.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('');
    if ([...g.options].some((o) => o.value === gv)) g.value = gv;
    if ([...e.options].some((o) => o.value === ev)) e.value = ev;
  }

  window.setBalanceSubTab = function (tab) {
    balTab = BAL[tab] ? tab : 'custodios';
    document.querySelectorAll('.bal-tab-btn').forEach((b) => {
      const on = b.id === `btab-${balTab}`;
      b.className = `bal-tab-btn px-3 py-2 rounded-t text-xs font-bold whitespace-nowrap ${on ? 'bg-white text-[#CE1126]' : 'bg-blue-50 text-[#0038A8] hover:bg-white'}`;
    });
    balFilters();
    window.renderMonitorearBalanceTable();
  };

  window.renderMonitorearBalanceTable = async function () {
    const box = $('monitorear-balance-dynamic-box');
    if (!box || !$('bal-filters')) return;
    // Solo consulta al servidor cuando la pantalla está abierta (renderAll la llama en cada refresco)
    if ($('sec-monitorear-balance').classList.contains('hidden')) return;
    if (!$('bal-f-date')) { window.setBalanceSubTab(balTab); return; }
    const t = BAL[balTab];
    const gv = val('bal-f-group'); const ev = val('bal-f-ent');
    const qs = new URLSearchParams({ date: balDate() });
    if (balTab === 'sucursales') {
      if (gv && gv !== 'ALL') qs.set('groupId', gv);
      if (ev && ev !== 'ALL') qs.set('bancaId', ev);
      qs.set('days', val('bal-f-days') || '0');
    }
    let data;
    try { data = await api(`${t.url}${t.url.includes('?') ? '&' : '?'}${qs}`); } catch (err) {
      box.innerHTML = `<p class="p-4 text-[#CE1126] font-bold">${esc(err.message)}</p>`; return;
    }
    balRows = data.rows;
    fillBalSelects(balRows);
    let rows = balRows;
    if (balTab !== 'sucursales') {
      const g2 = val('bal-f-group'); const e2 = val('bal-f-ent');
      rows = rows.filter((r) => (!g2 || g2 === 'ALL' || r.group === g2) && (!e2 || e2 === 'ALL' || String(r.id) === e2));
    }
    box.innerHTML = renderBalTable(rows);
  };

  function groupBy(rows) {
    const m = new Map();
    rows.forEach((r) => { if (!m.has(r.group)) m.set(r.group, []); m.get(r.group).push(r); });
    return [...m.entries()];
  }
  const sumOf = (rows, k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);

  function renderBalTable(rows) {
    const k = BAL[balTab].kind;
    let cols; let line; let actionsHead; let nAct;
    if (balTab === 'sucursales') {
      cols = [['Ventas', 'sales'], ['Vnt. Ticket Pend.', 'pendingSales'], ['Ventas Recargas', 'rechargeSales'], ['Ventas Otros', 'otherSales'],
        ['Gastos', 'expenses'], ['Pagado', 'paid'], ['Recibido', 'received'], ['Balance Anterior', 'prev'], ['Balance', 'balance']];
      actionsHead = '<th class="py-2.5 px-2 text-center">Trans.</th><th class="py-2.5 px-2 text-center">Cuadrar Banca</th>'; nAct = 2;
      line = (r) => `<td class="py-2 px-2.5"><b>${esc(r.code)}</b> - ${esc(r.name)}${r.daysSince ? ` <span class="text-[10px] text-[#CE1126]">(${r.daysSince} días)</span>` : ''}</td>`
        + cols.map(([, key]) => bmc(r[key], key === 'balance' ? 'font-bold' : '')).join('')
        + sq(`balTrans('banca', ${r.id})`, 'fa-list', 'Transacciones') + sq(`balSettle('banca', ${r.id})`, 'fa-scale-balanced', 'Cuadrar Banca');
    } else if (balTab === 'empleados') {
      cols = [['Salario', 'salary'], ['Balance Anterior', 'prev'], ['Débito', 'debit'], ['Crédito', 'credit'], ['Balance', 'balance'], ['BalanceCXP', 'payable']];
      actionsHead = '<th class="py-2.5 px-2 text-center">Trans.</th><th class="py-2.5 px-2 text-center">Pagar</th>'; nAct = 2;
      line = (r) => `<td class="py-2 px-2.5 font-semibold">${esc(r.name)}</td><td class="py-2 px-2.5 text-center font-mono">${esc(r.code)}</td>`
        + cols.map(([, key]) => bmc(r[key], key === 'balance' ? 'font-bold' : '')).join('')
        + sq(`balTrans('empleado', ${r.id})`, 'fa-list', 'Transacciones') + sq(`balPay(${r.id})`, 'fa-money-bill-wave', 'Pagar');
    } else {
      cols = [['Monto Recibido', 'received'], ['Monto Pagados', 'paid'], ['Gastos', 'expenses'], ['Balance Anterior', 'prev'], ['Balance', 'balance']];
      actionsHead = `<th class="py-2.5 px-2 text-center">Trans.</th><th class="py-2.5 px-2 text-center">Desglose</th><th class="py-2.5 px-2 text-center">${balTab === 'custodios' ? 'Cuadrar Custodio' : 'Cuadrar'}</th>`; nAct = 3;
      line = (r) => `<td class="py-2 px-2.5 font-semibold">${esc(r.name)}</td><td class="py-2 px-2.5 text-right font-mono">${esc(r.token)}</td>`
        + cols.map(([, key]) => bmc(r[key], key === 'balance' ? 'font-bold' : '')).join('')
        + sq(`balTrans('${k}', ${r.id})`, 'fa-list', 'Transacciones') + sq(`balBreakdown('${k}', ${r.id})`, 'fa-table-list', 'Desglose')
        + sq(`balSettle('${k}', ${r.id})`, 'fa-scale-balanced', 'Cuadrar');
    }
    const lead = balTab === 'sucursales' ? 1 : 2;
    const head1 = balTab === 'sucursales' ? '<th class="py-2.5 px-2.5 text-left">Sucursal</th>'
      : `<th class="py-2.5 px-2.5 text-left">Descripción</th><th class="py-2.5 px-2.5 text-${balTab === 'empleados' ? 'center' : 'right'}">${balTab === 'empleados' ? 'Código' : 'Token'}</th>`;
    const totRow = (label, list, cls) => `<tr class="${cls}"><td colspan="${lead}" class="py-2 px-2.5 font-extrabold text-[#0038A8]">${label}</td>`
      + cols.map(([, key]) => bmc(sumOf(list, key), 'font-extrabold text-[#0038A8]')).join('') + `<td colspan="${nAct}"></td></tr>`;
    const body = groupBy(rows).map(([g, list]) => `
      <tr><td colspan="${lead + cols.length + nAct}" class="pt-3 pb-1.5 px-2.5 font-extrabold text-[#0038A8] border-b-2 border-slate-300">Grupo: ${esc(g)}</td></tr>
      ${list.map((r) => `<tr class="hover:bg-blue-50/50">${line(r)}</tr>`).join('')}
      ${totRow('Sub-Total', list, 'bg-slate-50')}`).join('');
    return `<table class="w-full border-collapse text-xs min-w-[900px]">
      <thead>
        <tr class="bg-slate-100 text-slate-600"><th colspan="${lead + cols.length}"></th><th colspan="${nAct}" class="py-1.5 text-center font-bold">Visualizar</th></tr>
        <tr class="bg-[#0038A8] text-white font-bold">${head1}${cols.map(([c]) => `<th class="py-2.5 px-2.5 text-right">${c}</th>`).join('')}${actionsHead}</tr>
      </thead>
      <tbody class="divide-y divide-slate-200">
        ${totRow('Total', rows, 'bg-white')}
        ${body || `<tr><td colspan="${lead + cols.length + nAct}" class="py-6 text-center text-slate-500">No hay registros.</td></tr>`}
      </tbody></table>`;
  }

  // ---- ventana
  function balModal(title, sub, html, onOk, okLabel = 'Guardar') {
    $('bal-modal-title').textContent = title;
    $('bal-modal-sub').textContent = sub || '';
    $('bal-modal-body').innerHTML = html;
    const ok = $('bal-modal-ok');
    ok.classList.toggle('hidden', !onOk);
    ok.textContent = okLabel;
    ok.onclick = onOk || null;
    $('bal-modal').classList.remove('hidden');
  }
  window.balModalClose = function () { $('bal-modal').classList.add('hidden'); };
  const rowOf = (kind, id) => balRows.find((r) => r.id === id) || {};
  const nameOf = (kind, id) => { const r = rowOf(kind, id); return r.code ? `${r.code} - ${r.name}` : (r.name || ''); };

  window.balTrans = async function (kind, id) {
    try {
      const d = await api(`/balance/transactions?kind=${kind}&id=${id}&date=${balDate()}`);
      const rows = d.list.map((t) => `<tr><td class="py-1.5 px-2 font-mono">${esc(t.at)}</td><td class="py-1.5 px-2">${esc(t.type)}</td>
        <td class="py-1.5 px-2">${esc(t.concept)}<span class="block text-[10px] text-slate-500">${esc(t.other)}</span></td>${bmc(t.amount, 'font-bold')}</tr>`).join('');
      balModal('Transacciones', `${d.name} · ${d.date.split('-').reverse().join('-')}`,
        rows ? `<table class="w-full text-xs"><thead class="bg-slate-100 text-left"><tr><th class="py-1.5 px-2">Hora</th><th class="py-1.5 px-2">Tipo</th><th class="py-1.5 px-2">Concepto</th><th class="py-1.5 px-2 text-right">Monto</th></tr></thead><tbody class="divide-y">${rows}</tbody></table>`
          : '<p class="text-slate-500 py-4 text-center">No hay transacciones en esta fecha.</p>');
    } catch (err) { toast(err.message, 'error'); }
  };

  window.balBreakdown = async function (kind, id) {
    try {
      if (kind === 'custodio') {
        const d = await api(`/balance/breakdown?id=${id}&date=${balDate()}`);
        const rows = d.rows.map((r) => `<tr><td class="py-1.5 px-2">${esc(r.banca)}</td>${bmc(r.received)}${bmc(r.paid)}${bmc(r.expenses)}</tr>`).join('');
        balModal('Desglose', `${d.name} · por banca`, rows
          ? `<table class="w-full text-xs"><thead class="bg-slate-100"><tr><th class="py-1.5 px-2 text-left">Banca</th><th class="py-1.5 px-2 text-right">Recibido</th><th class="py-1.5 px-2 text-right">Pagado</th><th class="py-1.5 px-2 text-right">Gastos</th></tr></thead><tbody class="divide-y">${rows}</tbody></table>`
          : '<p class="text-slate-500 py-4 text-center">Sin movimientos con bancas en esta fecha.</p>');
      } else {
        const d = await api(`/balance/transactions?kind=${kind}&id=${id}&date=${balDate()}`);
        const m = new Map();
        d.list.forEach((t) => m.set(t.other, (m.get(t.other) || 0) + t.amount));
        const rows = [...m.entries()].map(([o, a]) => `<tr><td class="py-1.5 px-2">${esc(o)}</td>${bmc(a, 'font-bold')}</tr>`).join('');
        balModal('Desglose', `${d.name} · por origen/destino`, rows
          ? `<table class="w-full text-xs"><thead class="bg-slate-100"><tr><th class="py-1.5 px-2 text-left">Origen / Destino</th><th class="py-1.5 px-2 text-right">Neto</th></tr></thead><tbody class="divide-y">${rows}</tbody></table>`
          : '<p class="text-slate-500 py-4 text-center">Sin movimientos en esta fecha.</p>');
      }
    } catch (err) { toast(err.message, 'error'); }
  };

  async function destinations(fromKind) {
    const [{ accounts }] = await Promise.all([api('/cash-accounts')]);
    const opts = [];
    const cajas = accounts.filter((a) => a.active).map((a) => ['caja', a.id, `Caja/Banco: ${a.name}`]);
    const custs = db.cobradores.filter((c) => c.active !== false).map((c) => ['custodio', Number(c.id), `Custodio: ${c.name}`]);
    if (fromKind === 'banca') opts.push(...custs, ...cajas);
    if (fromKind === 'custodio') opts.push(...cajas, ...custs);
    if (fromKind === 'caja') {
      const { employees } = await api('/employees');
      opts.push(...cajas, ...employees.filter((e) => e.active).map((e) => ['empleado', e.id, `Empleado: ${e.name}`]), ...custs);
    }
    return opts;
  }

  window.balSettle = async function (kind, id) {
    const r = rowOf(kind, id);
    let opts;
    try { opts = (await destinations(kind)).filter(([k, i]) => !(k === kind && i === id)); } catch (err) { return toast(err.message, 'error'); }
    if (!opts.length) return toast(kind === 'custodio' ? 'Primero cree una caja en Cajas/Bancos.' : 'No hay destinos disponibles.', 'warning');
    const html = `<div class="grid grid-cols-[110px_1fr] gap-3 items-center">
        <span>Origen</span><b>${esc(nameOf(kind, id))}</b>
        <span>Balance</span><b class="font-mono ${r.balance < 0 ? 'text-[#CE1126]' : 'text-[#0038A8]'}">${bm(r.balance)}</b>
        <label for="bs-to">Entregar a</label><select id="bs-to" class="h-10 px-2 border border-slate-300 bg-white">${opts.map(([k, i, n]) => `<option value="${k}:${i}">${esc(n)}</option>`).join('')}</select>
        <label for="bs-amount">Monto</label><input id="bs-amount" type="number" min="0.01" step="0.01" value="${r.balance > 0 ? r.balance.toFixed(2) : ''}" class="h-10 px-2 border border-slate-300 font-mono font-bold">
        <label for="bs-note">Nota</label><input id="bs-note" maxlength="200" placeholder="Cuadre" class="h-10 px-2 border border-slate-300">
      </div>`;
    balModal(kind === 'banca' ? 'Cuadrar Banca' : kind === 'caja' ? 'Cuadrar Caja/Banco' : 'Cuadrar', `Fecha ${balDate().split('-').reverse().join('-')}`, html, async () => {
      const [toKind, toId] = val('bs-to').split(':');
      const ok = await act(() => api('/balance/transfers', { method: 'POST', body: {
        fromKind: kind, fromId: id, toKind, toId: Number(toId), amount: Number(val('bs-amount')), note: val('bs-note') || 'Cuadre', date: balDate(),
      } }), 'Cuadre registrado.');
      if (ok) { window.balModalClose(); window.renderMonitorearBalanceTable(); }
    }, 'Cuadrar');
  };

  window.balPay = async function (id) {
    const r = rowOf('empleado', id);
    let accounts;
    try { ({ accounts } = await api('/cash-accounts')); } catch (err) { return toast(err.message, 'error'); }
    accounts = accounts.filter((a) => a.active);
    if (!accounts.length) return toast('Primero cree una caja en Cajas/Bancos.', 'warning');
    const html = `<div class="grid grid-cols-[110px_1fr] gap-3 items-center">
        <span>Empleado</span><b>${esc(r.name)}</b>
        <span>Por pagar</span><b class="font-mono text-[#0038A8]">${bm(r.payable)}</b>
        <label for="bp-from">Pagar desde</label><select id="bp-from" class="h-10 px-2 border border-slate-300 bg-white">${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select>
        <label for="bp-amount">Monto</label><input id="bp-amount" type="number" min="0.01" step="0.01" value="${r.payable > 0 ? r.payable.toFixed(2) : ''}" class="h-10 px-2 border border-slate-300 font-mono font-bold">
        <label for="bp-note">Concepto</label><input id="bp-note" maxlength="200" placeholder="Pago de salario" class="h-10 px-2 border border-slate-300">
      </div>`;
    balModal('Pagar Empleado', `Fecha ${balDate().split('-').reverse().join('-')}`, html, async () => {
      const ok = await act(() => api('/balance/transfers', { method: 'POST', body: {
        fromKind: 'caja', fromId: Number(val('bp-from')), toKind: 'empleado', toId: id, amount: Number(val('bp-amount')), note: val('bp-note') || 'Pago de salario', date: balDate(),
      } }), 'Pago registrado.');
      if (ok) { window.balModalClose(); window.renderMonitorearBalanceTable(); }
    }, 'Pagar');
  };

  window.balAdd = function () {
    const F = (id, label, extra = '') => `<label for="${id}">${label}</label><input id="${id}" ${extra} class="h-10 px-2 border border-slate-300">`;
    let html; let send;
    if (balTab === 'cajas') {
      html = F('ba-name', 'Nombre', 'required maxlength="80"') + `<label for="ba-kind">Tipo</label><select id="ba-kind" class="h-10 px-2 border border-slate-300 bg-white"><option value="caja">Caja</option><option value="banco">Banco</option></select>` + F('ba-token', 'Token', 'inputmode="numeric" maxlength="5"');
      send = () => api('/cash-accounts', { method: 'POST', body: { name: val('ba-name'), kind: val('ba-kind'), token: val('ba-token') } });
    } else if (balTab === 'empleados') {
      html = F('ba-name', 'Nombre', 'required maxlength="80"') + F('ba-code', 'Código', 'maxlength="20"') + F('ba-dep', 'Departamento', 'maxlength="60" placeholder="General"') + F('ba-salary', 'Salario', 'type="number" min="0" step="0.01"');
      send = () => api('/employees', { method: 'POST', body: { name: val('ba-name'), code: val('ba-code'), department: val('ba-dep') || 'General', salary: Number(val('ba-salary') || 0) } });
    } else {
      html = F('ba-name', 'Nombre', 'required maxlength="80"') + `<label for="ba-kind">Tipo</label><select id="ba-kind" class="h-10 px-2 border border-slate-300 bg-white"><option value="vendedor">Vendedor</option><option value="rifero">Rifero</option></select>` + F('ba-token', 'Token', 'inputmode="numeric" maxlength="5"') + F('ba-phone', 'Teléfono', 'maxlength="30"');
      send = () => api('/riferos', { method: 'POST', body: { name: val('ba-name'), kind: val('ba-kind'), token: val('ba-token'), phone: val('ba-phone') } });
    }
    balModal(BAL[balTab].add, '', `<div class="grid grid-cols-[110px_1fr] gap-3 items-center">${html}</div>`, async () => {
      if (!val('ba-name').trim()) return toast('Escriba el nombre.', 'warning');
      if (await act(send, 'Registro creado.')) { window.balModalClose(); window.renderMonitorearBalanceTable(); }
    });
  };

  // ------------------------------------------------------------------ Detalle de Jugadas (F10)
  let f10Data = null;
  const f10Amt = (n) => (Number(n) ? Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '0');
  window.openF10 = function () {
    window.openSubmenuPage('reporte-f10');
    $('f10-group').innerHTML = '<option value="">Todos...</option>' + (db.groups || []).map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    $('f10-banca').innerHTML = '<option value="">Todas</option>' + (db.bancas || []).map((b) => `<option value="${b.id}">${esc(b.code)} - ${esc(b.name)}</option>`).join('');
    $('f10-lottery').innerHTML = '<option value="">Todas</option>' + (db.lotteries || []).map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
    if (!$('f10-date').value) $('f10-date').value = iso(window.getMasterDateObject ? window.getMasterDateObject() : new Date());
    $('f10-result').innerHTML = '';
    window.scrollTo(0, 0);
  };
  window.runF10 = async function () {
    const qs = new URLSearchParams({ date: val('f10-date') });
    if (val('f10-group')) qs.set('groupId', val('f10-group'));
    if (val('f10-banca')) qs.set('bancaId', val('f10-banca'));
    if (val('f10-lottery')) qs.set('lotteryId', val('f10-lottery'));
    try { f10Data = await api(`/reports/f10?${qs}`); } catch (err) { return toast(err.message, 'error'); }
    const d = f10Data;
    const th = '<th class="py-1.5 px-2 text-left font-bold">Núm.</th><th class="py-1.5 px-2 text-left font-bold">Cantidad</th>';
    let rows = '';
    for (let r = 1; r <= 20; r++) {
      rows += '<tr class="border-t border-slate-200">' + [0, 20, 40, 60, 80].map((c) => {
        const n = r + c; const key = String(n % 100).padStart(2, '0'); const v = d.quiniela[key] || 0;
        return `<td class="py-1.5 px-2 border-l border-slate-200 font-mono">${n === 100 ? '100' : key}</td><td class="py-1.5 px-2 font-mono ${v ? 'font-bold text-[#0038A8] bg-[#e6ecf8]' : ''}">${f10Amt(v)}</td>`;
      }).join('') + '</tr>';
    }
    const list = (title, arr, total) => `<h3 class="text-xl font-extrabold text-[#0038A8] mt-4 mb-1">${title} <span class="text-sm text-slate-600">Total: ${f10Amt(total)}</span></h3>`
      + (arr.length ? `<table class="text-sm border border-slate-200"><tr class="bg-slate-200"><th class="py-1.5 px-2 text-left">Núm.</th><th class="py-1.5 px-2 text-right">Cantidad</th><th class="py-1.5 px-2 text-right">Jugadas</th></tr>${arr.map((x) => `<tr class="border-t border-slate-200"><td class="py-1.5 px-2 font-mono">${x.number.match(/.{2}/g).join('-')}</td><td class="py-1.5 px-2 text-right font-mono">${f10Amt(x.amount)}</td><td class="py-1.5 px-2 text-right">${x.plays}</td></tr>`).join('')}</table>` : '<p class="text-slate-500">Sin jugadas.</p>');
    $('f10-result').innerHTML = `<table class="text-sm border border-slate-200"><tr class="bg-slate-200">${th.repeat(5)}</tr>`
      + `<tr><td colspan="10" class="py-1 px-1 text-2xl font-extrabold text-[#0038A8]">Quiniela <span class="text-sm text-slate-600">Total: ${f10Amt(d.totals.quiniela)}</span></td></tr>${rows}</table>`
      + list('Palé', d.pale, d.totals.pale) + list('Tripleta', d.tripleta, d.totals.tripleta);
  };
  window.printF10 = function () {
    if (!f10Data) return toast('Presione Ver primero.', 'warning');
    const w = window.open('', '_blank');
    if (!w) return toast('Permita las ventanas emergentes para imprimir.', 'warning');
    const lot = $('f10-lottery').selectedOptions[0]?.textContent || 'Todas';
    w.document.write(`<html><head><title>Detalle de Jugadas F10</title><style>body{font-family:Arial,sans-serif;font-size:11px}h2,h3{color:#0038A8;margin:6px 0}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:3px 6px}</style></head><body><h2>Detalle de Jugadas (F10)</h2><p>Fecha: ${esc(f10Data.date.split('-').reverse().join('-'))} · Lotería: ${esc(lot)}</p>${$('f10-result').innerHTML}</body></html>`);
    w.document.close(); w.focus(); w.print();
  };

  // ------------------------------------------------------------------ reportes genéricos
  let rgKey = null; let rgData = null; let rgCatalog = null; let rgCatalogSuper = false;
  const rgMoney = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rgCell = (c, v) => {
    if (c.type === 'money') return `<td class="py-2 px-2.5 text-right font-mono ${Number(v) < 0 ? 'text-[#CE1126]' : ''}">${Number(v) < 0 ? '-' : ''}$${rgMoney(Math.abs(v))}</td>`;
    if (c.type === 'int') return `<td class="py-2 px-2.5 text-right font-mono">${Number(v || 0)}</td>`;
    if (c.type === 'pct') return `<td class="py-2 px-2.5 text-right font-mono">${Number(v || 0)}%</td>`;
    return `<td class="py-2 px-2.5">${esc(v ?? '')}</td>`;
  };
  window.openReport = async function (key) {
    window.openSubmenuPage('reporte-gen');
    rgKey = key; rgData = null; $('rg-result').innerHTML = '';
    try { if (!rgCatalog) { const c = await api('/reports/catalog'); rgCatalog = c.reports; rgCatalogSuper = c.isSuper; } } catch (err) { return toast(err.message, 'error'); }
    const meta = rgCatalog.find((x) => x.key === key) || { title: 'Reporte', filters: [] };
    $('rg-title').textContent = meta.title;
    const crumb = $('crumb-child'); if (crumb) crumb.textContent = meta.title;
    document.querySelectorAll('#sec-reporte-gen .rg-f').forEach((el) => {
      const f = [...el.classList].find((c) => c.startsWith('rg-') && c !== 'rg-f').slice(3);
      el.classList.toggle('hidden', !meta.filters.includes(f));
    });
    const today = iso(window.getMasterDateObject ? window.getMasterDateObject() : new Date());
    if (!$('rg-from').value) $('rg-from').value = today;
    if (!$('rg-to').value) $('rg-to').value = today;
    $('rg-group').innerHTML = '<option value="">Todos...</option>' + (db.groups || []).map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    $('rg-banca').innerHTML = '<option value="">Todas...</option>' + (db.bancas || []).map((b) => `<option value="${b.id}">${esc(b.code)} - ${esc(b.name)}</option>`).join('');
    $('rg-route').innerHTML = '<option value="">Todas...</option>' + (db.routes || []).map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    if (!$('rg-cut').value) $('rg-cut').value = today;
    if (meta.filters.includes('account')) {
      try {
        const accs = (await api('/accounting-accounts')).accounts.filter((a) => a.active);
        $('rg-account').innerHTML = accs.map((a) => `<option value="${esc(a.code)}">${esc(a.code)} - ${esc(a.name)}</option>`).join('');
      } catch (err) { toast(err.message, 'error'); }
    }
    if (meta.filters.includes('consortium')) {
      let ks = [];
      try { if (rgCatalogSuper) ks = (await api('/consortiums')).consortiums; } catch { ks = []; }
      $('rg-consortium').innerHTML = rgCatalogSuper ? '<option value="">Todos</option>' + ks.map((k) => `<option value="${k.id}">${esc(k.name)}</option>`).join('') : '<option value="">Mi consorcio</option>';
      $('rg-consortium').disabled = !rgCatalogSuper;
    }
    window.scrollTo(0, 0);
    window.runReport();
  };
  window.runReport = async function () {
    if (!rgKey) return;
    const meta = (rgCatalog || []).find((x) => x.key === rgKey) || { filters: [] };
    const qs = new URLSearchParams(meta.filters.includes('to') ? { to: val('rg-cut') } : { from: val('rg-from'), to: val('rg-to') });
    if (meta.filters.includes('account')) qs.set('account', val('rg-account'));
    if (meta.filters.includes('consortium') && val('rg-consortium')) qs.set('consortiumId', val('rg-consortium'));
    if (val('rg-group')) qs.set('groupId', val('rg-group'));
    if (val('rg-banca')) qs.set('bancaId', val('rg-banca'));
    if (val('rg-route')) qs.set('routeId', val('rg-route'));
    if (val('rg-status')) qs.set('status', val('rg-status'));
    $('rg-result').innerHTML = '<p class="py-6 text-center text-slate-500">Generando...</p>';
    try { rgData = await api(`/reports/run/${rgKey}?${qs}`); } catch (err) { $('rg-result').innerHTML = ''; return toast(err.message, 'error'); }
    const d = rgData; const cols = d.columns;
    const head = `<tr class="bg-[#0038A8] text-white">${cols.map((c) => `<th class="py-2.5 px-2.5 font-semibold ${c.type ? 'text-right' : 'text-left'} whitespace-nowrap">${esc(c.label)}</th>`).join('')}</tr>`;
    const tot = d.totals ? `<tr class="bg-[#e6ecf8] font-bold text-[#0038A8]">${cols.map((c, i) => (i === 0 ? `<td class="py-2 px-2.5">Total (${d.rows.length})</td>` : c.key in d.totals ? rgCell(c, d.totals[c.key]) : '<td></td>')).join('')}</tr>` : '';
    const body = d.rows.map((r, i) => `<tr class="${r.bold ? 'font-bold bg-[#e6ecf8]' : i % 2 ? 'bg-slate-50' : 'bg-white'} border-t border-slate-200">${cols.map((c) => rgCell(c, r[c.key])).join('')}</tr>`).join('')
      || `<tr><td colspan="${cols.length}" class="py-6 text-center text-slate-500">No hay datos para este rango.</td></tr>`;
    const range = meta.filters.includes('to') ? `corte al ${d.to.split('-').reverse().join('-')}` : d.from === d.to ? d.from.split('-').reverse().join('-') : `${d.from.split('-').reverse().join('-')} al ${d.to.split('-').reverse().join('-')}`;
    $('rg-result').innerHTML = `<p class="mb-2 text-slate-600">Fecha: <b>${range}</b></p><table class="w-full text-sm border border-slate-200">${head}${tot}${body}</table>`;
  };
  window.printReport = function () {
    if (!rgData) return toast('Genere el reporte primero.', 'warning');
    const w = window.open('', '_blank');
    if (!w) return toast('Permita las ventanas emergentes para imprimir.', 'warning');
    w.document.write(`<html><head><title>${esc(rgData.title)}</title><style>body{font-family:Arial,sans-serif;font-size:12px;color:#000}h2{color:#0038A8;margin:0 0 4px}table{border-collapse:collapse;width:100%}th{background:#0038A8;color:#fff;text-align:left}th,td{border:1px solid #ccc;padding:4px 6px}td.text-right,th.text-right{text-align:right}.text-\\[\\#CE1126\\]{color:#CE1126}</style></head><body><h2>${esc(rgData.title)}</h2>${$('rg-result').innerHTML}</body></html>`);
    w.document.close(); w.focus(); w.print();
  };

  // ------------------------------------------------------------------ reportes en preparación
  window.openPendingReport = function (name) {
    window.openSubmenuPage('reporte-pendiente');
    $('rp-title').textContent = name;
    const crumb = $('crumb-child');
    if (crumb) crumb.textContent = name;
    window.scrollTo(0, 0);
  };

  // ------------------------------------------------------------------ Reporte de Resumen de Ventas
  let rvData = null;
  const rvMoney = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rvDmy = (isoD) => isoD.split('-').reverse().join('-');
  // En la fila azul del total general los negativos van en blanco (rojo no se lee sobre azul)
  const rvCell = (n, bold, onBlue) => `<td class="px-2 py-1.5 text-right font-mono whitespace-nowrap ${n < 0 && !onBlue ? 'text-[#CE1126]' : ''} ${bold ? 'font-bold' : ''}">${rvMoney(n)}</td>`;

  window.rvFillBancas = function () {
    const g = val('rv-group');
    const list = db.bancas.filter((b) => !g || g === 'ALL' || b.groupId === g);
    $('rv-banca').innerHTML = '<option value="ALL">Todas</option>' + list.map((b) => `<option value="${b.id}">${esc(b.code)} - ${esc(b.name)}</option>`).join('');
  };
  function rvInit() {
    const cur = { g: val('rv-group'), r: val('rv-route') };
    $('rv-group').innerHTML = '<option value="ALL">Todos</option>' + db.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    $('rv-route').innerHTML = '<option value="ALL">Todos</option>' + db.routes.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    if (cur.g) $('rv-group').value = cur.g;
    if (cur.r) $('rv-route').value = cur.r;
    window.rvFillBancas();
    const today = window.__serverToday || iso(new Date());
    if (!val('rv-from')) $('rv-from').value = today;
    if (!val('rv-to')) $('rv-to').value = today;
  }

  function rvRender(d) {
    const head = `
      <tr class="text-[11px]">
        <th rowspan="2" class="px-2 py-1.5 text-left bg-slate-100 border border-slate-300">Banca</th>
        <th colspan="5" class="px-2 py-1 bg-[#e6ecf8] text-[#0038A8] border border-slate-300">Lotería</th>
        <th colspan="3" class="px-2 py-1 bg-[#0038A8] text-white border border-slate-300">Recargas</th>
        <th rowspan="2" class="px-2 py-1.5 text-right bg-slate-100 border border-slate-300">Resultado Total</th>
      </tr>
      <tr class="text-[11px] bg-slate-100">
        ${['Venta', 'Comisión', 'Neto', 'Premios', 'Resultado', 'Venta', 'Comisión', 'Neto'].map((c) => `<th class="px-2 py-1 text-right border border-slate-300">${c}</th>`).join('')}
      </tr>`;
    const row = (b, cls = '') => {
      const blue = cls.includes('bg-[#0038A8]');
      const c = (n, bold) => rvCell(n, bold, blue);
      return `<tr class="${cls}">
        <td class="px-2 py-1.5 ${cls ? 'font-bold' : ''}">${b.code ? `${esc(b.code)} - ` : ''}${esc(b.name)}</td>
        ${c(b.sales, cls)}${c(b.commission, cls)}${c(b.net, cls)}${c(b.prizes, cls)}${c(b.result, cls)}
        ${c(b.recharge.sales, cls)}${c(b.recharge.commission, cls)}${c(b.recharge.net, cls)}${c(b.total, true)}
      </tr>`;
    };
    const body = d.groups.map((g) => `
      <tr class="bg-white"><td colspan="10" class="px-2 pt-3 pb-1 font-extrabold text-[#0038A8]">${esc(g.name)}
        <span class="float-right text-slate-700 font-bold">Total de Bancas: (${g.bancas.length})</span></td></tr>
      ${g.bancas.map((b) => row(b)).join('')}
      ${row({ name: `Total ${g.name}`, ...g.totals }, 'bg-[#e6ecf8]')}`).join('');
    const gen = new Date(d.generatedAt).toLocaleString('es-DO', { hour12: true });
    $('rv-report').innerHTML = `
      <div class="flex items-start justify-between gap-4 mb-3">
        <div>
          <div class="text-3xl font-black tracking-tight"><span class="text-[#0038A8]">DO</span><span class="text-[#CE1126]">bet</span></div>
          <div class="text-xs text-slate-500">${esc(d.consortium)}</div>
        </div>
        <div class="text-right text-xs text-slate-600">Fecha/Hora ${esc(gen)}</div>
      </div>
      <h3 class="text-lg font-extrabold">Resumen de Ventas</h3>
      <div class="text-sm font-bold mb-3">${rvDmy(d.from)} al ${rvDmy(d.to)}</div>
      ${d.groups.length ? `<table class="w-full text-xs border-collapse min-w-[900px]">
        <thead>${head}</thead>
        <tbody class="divide-y divide-slate-200">${body}
          ${row({ name: 'TOTAL GENERAL', ...d.totals }, 'bg-[#0038A8] text-white')}
        </tbody></table>` : '<p class="text-slate-500 py-6 text-center">No hay ventas en ese rango.</p>'}
      <p class="mt-3 text-[10px] text-slate-500">Neto = Venta − Comisión · Resultado = Neto − Premios · Tickets anulados no cuentan.</p>`;
    $('rv-report').classList.remove('hidden');
  }

  async function rvLoad() {
    const qs = new URLSearchParams({
      from: val('rv-from'), to: val('rv-to'), groupId: val('rv-group'), bancaId: val('rv-banca'), routeId: val('rv-route'),
    });
    try {
      rvData = await api(`/reports/sales-summary?${qs}`);
      rvRender(rvData);
      return true;
    } catch (err) { toast(err.message, 'error'); return false; }
  }
  window.rvView = async function () { if (await rvLoad()) $('rv-report').scrollIntoView({ behavior: 'smooth' }); };
  window.rvPrint = async function () {
    if (!rvData && !(await rvLoad())) return;
    document.body.classList.add('print-report');
    window.print();
    setTimeout(() => document.body.classList.remove('print-report'), 500);
  };
  // Un texto que empieza con = + - @ se abriría en Excel como fórmula: se le pone un apóstrofo delante
  const csvCell = (c) => (typeof c === 'string' && /^[=+\-@\t\r]/.test(c) ? `'${c}` : String(c));
  window.rvSave = async function () {
    if (!rvData && !(await rvLoad())) return;
    const d = rvData;
    const cols = ['Grupo', 'Banca', 'Venta', 'Comisión', 'Neto', 'Premios', 'Resultado', 'Recargas Venta', 'Recargas Comisión', 'Recargas Neto', 'Resultado Total'];
    const line = (g, b) => [g, b, d0(b.sales), d0(b.commission), d0(b.net), d0(b.prizes), d0(b.result), 0, 0, 0, d0(b.total)];
    function d0(n) { return Number(n || 0).toFixed(2); }
    const rows = [cols];
    d.groups.forEach((g) => {
      g.bancas.forEach((b) => rows.push([g.name, `${b.code} - ${b.name}`, ...line('', b).slice(2)]));
      rows.push([g.name, 'TOTAL GRUPO', ...line('', g.totals).slice(2)]);
    });
    rows.push(['', 'TOTAL GENERAL', ...line('', d.totals).slice(2)]);
    const csv = '﻿' + rows.map((r) => r.map((c) => `"${csvCell(c).replace(/"/g, '""')}"`).join(';')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `Resumen de Ventas ${rvDmy(d.from)} al ${rvDmy(d.to)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
  };

  async function putResult(lotId, b1, b2, b3) {
    const date = selectedBoardDateIso || iso(window.getMasterDateObject());
    const lot = (db.lotteries || []).find((l) => l.id === lotId);
    const adminPass = await askAdminPass(`Va a modificar los premios de ${lot ? lot.name : lotId}: ${b1 || '--'} - ${b2 || '--'} - ${b3 || '--'}.\nSe recalcularán los tickets de esa lotería.`);
    if (!adminPass) return;
    await act(() => api('/results', { method: 'PUT', body: { date, lotteryId: lotId, b1, b2, b3, adminPass } }));
  }
  // Los tres números se guardan juntos: se espera a tener 1ra, 2da y 3ra y se pide la clave una sola vez.
  const boardPending = {};
  window.saveBoardPrizeDigit = async function (lotId, pos, rawVal) {
    const dmy = window.formatIsoToDmy(selectedBoardDateIso || window.getSystemDateIso());
    const key = `${dmy}|${lotId}`;
    const saved = (db.dailyResults[dmy] || {})[lotId] || {};
    const cur = { b1: '', b2: '', b3: '', ...saved, ...(boardPending[key] || {}) };
    const clean = String(rawVal).replace(/\D/g, '').slice(0, 2);
    cur[pos] = clean ? clean.padStart(2, '0') : '';
    const full = cur.b1 && cur.b2 && cur.b3;
    const empty = !cur.b1 && !cur.b2 && !cur.b3;
    if (!full && !empty) { boardPending[key] = { b1: cur.b1, b2: cur.b2, b3: cur.b3 }; return; } // faltan números: todavía no se guarda
    delete boardPending[key];
    await putResult(lotId, cur.b1, cur.b2, cur.b3);
    window.renderPremiosBoards();
  };
  window.clearBoardPrizeRow = async function (lotId) { await putResult(lotId, '', '', ''); window.renderPremiosBoards(); };

  async function loadResultsFor(isoDate) {
    try {
      const out = await api(`/results?date=${isoDate}`);
      const dmy = window.formatIsoToDmy(isoDate);
      db.dailyResults[dmy] = {};
      out.results.forEach((r) => { if (r.b1 || r.b2 || r.b3) db.dailyResults[dmy][r.id] = { b1: r.b1 || '', b2: r.b2 || '', b3: r.b3 || '' }; });
      window.renderPremiosBoards();
    } catch (err) { toast(err.message, 'error'); }
  }
  const origPicker = window.onBoardDatePickerChange;
  window.onBoardDatePickerChange = function (v) { origPicker(v); if (v) loadResultsFor(v); };
  const origToday = window.resetBoardDateToToday;
  window.resetBoardDateToToday = function () { origToday(); loadResultsFor(selectedBoardDateIso); };

  // ------------------------------------------------------------------ pizarra de premios (inicio)
  // Colores: con números = azul; abierta = azul; no ha abierto / cerrada / no juega hoy = rojo.
  // Los números digitados se quedan todo el día; a las 12:00 AM cambia la fecha y la pizarra empieza en blanco.
  const origBoards = window.renderPremiosBoards;
  window.renderPremiosBoards = function () {
    origBoards();
    const tb = $('home-premios-tbody');
    if (!tb) return;
    const todayIso = window.getSystemDateIso();
    const sel = selectedBoardDateIso || todayIso;
    const isToday = sel === todayIso;
    const dmy = window.formatIsoToDmy(sel);
    const dayMap = db.dailyResults[dmy] || db.dailyResults[sel] || {};
    const now = window.getMasterDateObject ? window.getMasterDateObject() : new Date();
    const hm = now.getHours() * 60 + now.getMinutes();
    const mins = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
    tb.innerHTML = db.lotteries.filter((l) => l.active !== false).map((l, i) => {
      const r = dayMap[l.id];
      const has = r && (r.b1 || r.b2 || r.b3);
      let txt; let red = false;
      if (has) txt = `${esc(r.b1 || '--')} &nbsp; ${esc(r.b2 || '--')} &nbsp; ${esc(r.b3 || '--')}`;
      else if (!isToday) { txt = 'Sin resultado'; red = true; }
      else if (l.playsToday === false) { txt = 'No juega hoy'; red = true; }
      else if (l.open) txt = 'Abierta';
      else { const o = mins(l.openTime); red = true; txt = o !== null && hm < o ? 'No ha abierto' : 'Cerrada'; }
      const c = red ? 'text-[#CE1126]' : 'text-[#0038A8]';
      return `<tr class="${i % 2 ? 'bg-slate-50' : 'bg-white'}">
          <td class="py-2.5 px-3 border-r border-slate-200 ${c} font-bold">${esc(l.name)}</td>
          <td class="py-2.5 px-3 border-r border-slate-200 ${c} ${has ? 'font-mono font-extrabold text-base' : 'font-semibold'}">${txt}</td>
          <td class="py-2.5 px-3 font-mono ${c}">${esc(l.closeTime)}</td></tr>`;
    }).join('');

    // Digitación de Premios: resultados que encontró el programa o la IA, pendientes de aprobar
    const ed = $('premios-editor-list');
    if (ed && isToday) {
      db.lotteries.forEach((l, i) => {
        const card = ed.children[i];
        const r = dayMap[l.id];
        const sg = card && !(r && (r.b1 || r.b2 || r.b3)) ? sugFor(l.id) : null;
        if (!sg) return;
        const badge = sg.method === 'api' ? 'API EnLoteria' : sg.method === 'ia' ? `Sugerido por IA · ${esc(sg.sources)}`
          : sg.agree === true ? 'Programa · 2 fuentes coinciden' : sg.agree === false ? `Fuentes no coinciden${sg.note ? ` (${esc(sg.note)})` : ''}` : 'Programa · 1 fuente';
        const warn = sg.method === 'ia' || sg.agree === false;
        const box = document.createElement('div');
        box.className = `w-full mt-1 p-2 border ${warn ? 'border-[#CE1126] bg-[#fbe7e9]' : 'border-[#0038A8] bg-[#e6ecf8]'} flex flex-wrap items-center gap-2`;
        box.innerHTML = `<span class="text-[10px] font-extrabold uppercase ${warn ? 'text-[#CE1126]' : 'text-[#0038A8]'}">Pendiente de aprobar</span>
          <span class="font-mono font-extrabold text-base text-[#0038A8]">${esc(sg.b1)} &nbsp; ${esc(sg.b2)} &nbsp; ${esc(sg.b3)}</span>
          <span class="text-[10px] font-bold ${warn ? 'text-[#CE1126]' : 'text-[#0038A8]'}">${badge}</span>
          <span class="ml-auto flex flex-wrap gap-1.5">
            <button type="button" onclick="approveSuggestion(${sg.id})" class="px-3 h-7 bg-[#0038A8] text-white text-[11px] font-bold">Aprobar</button>
            ${window.dobetIsSuper ? `<button type="button" onclick="approveSuggestionAll(${sg.id})" class="px-3 h-7 border border-[#0038A8] bg-white text-[#0038A8] text-[11px] font-bold">Aprobar en todos</button>
            <button type="button" onclick="rejectSuggestion(${sg.id})" class="px-3 h-7 border border-[#CE1126] bg-white text-[#CE1126] text-[11px] font-bold">Rechazar</button>` : ''}
          </span>
          <span class="w-full text-[10px] text-slate-600">Si no es correcto, digite los números arriba y se guardan los suyos.</span>`;
        card.appendChild(box);
      });
    }
  };
  // Al abrir el panel se cargan los números del día desde el servidor
  setTimeout(() => { try { loadResultsFor(selectedBoardDateIso || window.getSystemDateIso()); } catch { /* sin sesión */ } }, 1500);
  let lastBoardDay = null;
  // Cada minuto se repinta para que "Abierta" pase a "Cerrada" a su hora, y a las 12:00 AM empiece el día nuevo
  setInterval(() => {
    const today = window.getSystemDateIso();
    if (selectedBoardDateIso && selectedBoardDateIso !== today && lastBoardDay && lastBoardDay !== today) {
      selectedBoardDateIso = today;
      loadResultsFor(today);
    }
    lastBoardDay = today;
    window.renderPremiosBoards();
  }, 60000);

  // sugerencias de la pizarra automática (programa o IA) pendientes de aprobar
  function sugFor(lotId) {
    const list = (db.resultSuggestions || []).filter((x) => x.lotteryId === lotId);
    return list.find((x) => x.method === 'programa') || list[0] || null;
  }
  window.approveSuggestion = async function (id) {
    const sg = (db.resultSuggestions || []).find((x) => x.id === id);
    if (!sg) return;
    const lot = db.lotteries.find((l) => l.id === sg.lotteryId);
    const warn = sg.method === 'ia' || sg.agree === false ? '\n\nOjo: este resultado NO está confirmado por dos fuentes. Verifíquelo antes de aprobar.' : '';
    const adminPass = await askAdminPass(`Va a publicar ${lot ? lot.name : sg.lotteryId}: ${sg.b1} - ${sg.b2} - ${sg.b3}.\nSe calcularán los premios de esta lotería.${warn}`);
    if (!adminPass) return;
    try {
      await api(`/results/suggestions/${id}/approve`, { method: 'POST', body: { adminPass } });
      toast('Resultado aprobado.', 'success');
      await refresh(true);
      loadResultsFor(window.getSystemDateIso());
    } catch (err) { toast(err.message, 'error'); }
  };

  window.approveSuggestionAll = async function (id) {
    const sg = (db.resultSuggestions || []).find((x) => x.id === id);
    if (!sg) return;
    const adminPass = await askAdminPass(`Va a publicar ${sg.b1} - ${sg.b2} - ${sg.b3} en TODOS los consorcios.\nSe calcularán los premios en cada uno.`);
    if (!adminPass) return;
    try {
      const out = await api(`/results/suggestions/${id}/approve-all`, { method: 'POST', body: { adminPass } });
      toast(`Aprobado en: ${out.done.join(', ') || 'ninguno pendiente'}${out.failed.length ? `. No se pudo en: ${out.failed.join('; ')}` : ''}`, out.failed.length ? 'warning' : 'success');
      await refresh(true); loadResultsFor(window.getSystemDateIso());
    } catch (err) { toast(err.message, 'error'); }
  };
  window.rejectSuggestion = async function (id) {
    if (!confirm('¿Rechazar este resultado? Desaparece de la lista y lo digita usted a mano.')) return;
    try { await api(`/results/suggestions/${id}/reject`, { method: 'POST' }); toast('Resultado rechazado.', 'success'); await refresh(true); window.renderPremiosBoards(); } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ configuración de la pizarra automática
  let arData = null; let arPend = []; const arOpen = {};
  // publicar = aprobar el resultado en todos los consorcios (calcula los premios de cada uno)
  window.arPublish = async function (id) {
    const list = id ? arPend.filter((x) => x.id === id) : arPend;
    if (!list.length) return;
    const nm = (x) => ((arData.lotteries.find((l) => l.id === x.lotteryId) || {}).name || x.lotteryId);
    const adminPass = await askAdminPass(`Va a publicar ${list.length === 1 ? `${nm(list[0])}: ${list[0].b1} - ${list[0].b2} - ${list[0].b3}` : `${list.length} resultados`} en TODOS los consorcios.\nSe calcularán los premios en cada uno.`);
    if (!adminPass) return;
    const bad = [];
    for (const x of list) {
      try { const out = await api(`/results/suggestions/${x.id}/approve-all`, { method: 'POST', body: { adminPass } }); if (out.failed && out.failed.length) bad.push(`${nm(x)}: ${out.failed.join('; ')}`); } catch (err) { bad.push(`${nm(x)}: ${err.message}`); }
    }
    toast(bad.length ? `Publicado, pero con avisos: ${bad.join(' | ')}` : 'Resultado publicado.', bad.length ? 'warning' : 'success');
    try { await refresh(true); } catch { /* seguir */ }
    arLoad();
  };
  window.arReject = async function (id) {
    if (!confirm('¿Rechazar este resultado? Desaparece de la lista y lo digita usted a mano.')) return;
    try { await api(`/results/suggestions/${id}/reject`, { method: 'POST' }); toast('Resultado rechazado.', 'success'); arLoad(); } catch (err) { toast(err.message, 'error'); }
  };
  window.arToggle = (id) => {
    arOpen[id] = !arOpen[id];
    $('ar-menu-' + id).classList.toggle('hidden', !arOpen[id]);
    $('ar-chev-' + id).className = 'fa-solid fa-chevron-' + (arOpen[id] ? 'up' : 'down');
  };
  window.arFilter = () => {
    const t = $('ar-filter').value.trim().toLowerCase();
    document.querySelectorAll('#ar-body .ar-row').forEach((tr) => { tr.style.display = !t || tr.dataset.n.includes(t) ? '' : 'none'; });
  };
  window.arClearLog = async () => {
    if (!confirm('¿Borrar todo el registro de intentos? Los resultados ya aprobados no se tocan.')) return;
    try { await api('/auto-results/log', { method: 'DELETE' }); toast('Registro borrado.', 'success'); arLoad(); } catch (err) { toast(err.message, 'error'); }
  };
  async function arLoad() {
    try { arData = await api('/auto-results'); } catch (err) {
      $('ar-body').innerHTML = `<p class="py-6 text-center text-[#CE1126] font-bold">${esc(err.message)}</p>`; return;
    }
    let pend = [];
    try { pend = ((await api(`/results/suggestions?date=${window.getSystemDateIso()}`)).suggestions || []).filter((x) => !x.status || x.status === 'pending'); } catch { /* sin pendientes */ }
    arPend = pend;
    const s = arData.settings;
    const sel = (id, v) => `<select id="${id}" class="h-9 px-2 border border-slate-300 bg-white"><option value="Si" ${v ? 'selected' : ''}>Si</option><option value="No" ${v ? '' : 'selected'}>No</option></select>`;
        const menu = (id, title, inner, extra = '') => `<div class="border border-slate-200 mb-3">
      <button type="button" onclick="arToggle('${id}')" class="w-full flex items-center justify-between px-3 py-3 bg-slate-50 font-extrabold text-[#0038A8] text-left">
        <span>${title}</span><i id="ar-chev-${id}" class="fa-solid fa-chevron-${arOpen[id] ? 'up' : 'down'}"></i></button>
      <div id="ar-menu-${id}" class="p-3 space-y-2 ${arOpen[id] ? '' : 'hidden'}">${extra}${inner}</div></div>`;
    const en = arData.enloteria || {};
    const ago = (iso) => { if (!iso) return 'nunca'; const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000); return m < 1 ? 'hace menos de 1 min' : m < 90 ? `hace ${m} min` : `hace ${Math.round(m / 60)} h`; };
    const apiBox = `
        ${en.hasToken ? '' : '<p class="text-[#CE1126] font-bold">Falta la variable ENLOTERIA_TOKEN en Render: la API no funcionará hasta agregarla.</p>'}
        <div class="flex items-center gap-2"><span class="w-64">Activo</span>${sel('ar-api', s.apiEnabled)}</div>
        <p>Conexión: ${!en.hasToken ? '<b class="text-[#CE1126]">sin token</b>' : en.lastError ? `<b class="text-[#CE1126]">error: ${esc(en.lastError)}</b>` : en.lastOkAt ? `<b class="text-[#0038A8]">funcionando</b> (última consulta ${ago(en.lastOkAt)})` : 'todavía no ha consultado'}</p>
        <p>Último resultado recibido: <b>${ago(en.lastEventAt)}</b>${en.hasCursor ? '' : ' · <span class="text-slate-500">recuperación tras caídas: aún sin punto de control</span>'}</p>
        ${(en.unmatched || []).length ? `<div class="border-t border-slate-200 pt-2"><div class="font-bold text-[#0038A8]">Loterías de EnLoteria que no coinciden con ninguna suya</div>
          <p class="text-slate-500">Si vende alguna de estas, escriba este nombre en "Nombre para buscar" de su lotería (con Auto marcado).</p>
          <p class="font-mono text-xs">${en.unmatched.map((u) => esc(u.name) + (u.ambiguous ? ' (varias coinciden)' : '')).join(' · ')}</p></div>` : ''}`;
    const logTbl = `
      <div class="flex justify-end mb-2"><button type="button" onclick="arClearLog()" class="h-9 px-4 bg-[#CE1126] text-white font-semibold"><i class="fa-solid fa-eraser"></i> Borrar registro</button></div>
      <div class="overflow-x-auto"><table class="w-full text-sm border border-slate-200">
        <thead><tr class="bg-[#0038A8] text-white text-left"><th class="py-2 px-2 w-32">Hora</th><th class="py-2 px-2">Lotería</th><th class="py-2 px-2 w-24">Quién</th><th class="py-2 px-2">Resultado</th></tr></thead>
        <tbody>${arData.log.map((g, i) => `<tr class="border-t border-slate-200 ${i % 2 ? 'bg-slate-50' : ''}"><td class="py-1.5 px-2 font-mono text-xs">${esc(g.at)}</td>
          <td class="py-1.5 px-2">${esc(g.lottery)}</td><td class="py-1.5 px-2">${g.method === 'api' ? 'API EnLoteria' : g.method === 'ia' ? 'IA (antes)' : 'Programa (antes)'}</td>
          <td class="py-1.5 px-2 ${g.ok ? 'text-[#0038A8]' : 'text-[#CE1126]'}">${esc(g.message)}</td></tr>`).join('') || '<tr><td colspan="4" class="py-4 text-center text-slate-500">Todavía no hay intentos.</td></tr>'}</tbody></table></div>`;
    const lotName = (id) => (arData.lotteries.find((l) => l.id === id) || {}).name || id;
    const pendBox = pend.length ? `<div class="border-2 border-[#0038A8] bg-[#e6ecf8] p-3 mb-3">
        <div class="flex items-center justify-between gap-2 mb-2"><h4 class="font-extrabold text-[#0038A8]">Resultados pendientes de publicar</h4>
          <button type="button" onclick="arPublish()" class="h-9 px-4 bg-[#0038A8] text-white font-semibold">Publicar todos</button></div>
        <div class="space-y-2">${pend.map((x) => `<div class="bg-white border border-slate-200 p-2 flex flex-wrap items-center gap-3">
          <b class="min-w-[9rem]">${esc(lotName(x.lotteryId))}</b>
          <span class="font-mono font-extrabold text-[#0038A8] text-base">${esc(x.b1)} - ${esc(x.b2)} - ${esc(x.b3)}</span>
          <span class="text-slate-500 text-xs">${x.method === 'api' ? 'API EnLoteria' : x.method === 'ia' ? 'IA (antes)' : 'Programa (antes)'}</span>
          <span class="ml-auto flex gap-2"><button type="button" onclick="arPublish(${x.id})" class="h-9 px-4 bg-[#0038A8] text-white font-semibold">Publicar</button>
            <button type="button" onclick="arReject(${x.id})" class="h-9 px-4 bg-[#CE1126] text-white font-semibold">Rechazar</button></span></div>`).join('')}</div></div>` : '';
    $('ar-body').innerHTML = `
      ${pendBox}
      ${menu('api', 'API de EnLoteria', apiBox)}
      ${menu('wa', 'WhatsApp (aviso y aprobación)', '<p class="text-slate-500">Cargando WhatsApp…</p>')}
      ${menu('log', 'Registro de intentos', logTbl)}
      <h4 class="font-extrabold text-[#0038A8] mt-4 mb-1">Loterías</h4>
      <p class="text-slate-500 mb-2">"Nombre para buscar" es el nombre con el que EnLoteria publica la lotería (el mismo que ve en su página). Con Auto marcado, el resultado llega solo y queda pendiente de aprobar. Si no llega, se digita a mano.</p>
      <div class="relative mb-3 max-w-md"><i class="fa-solid fa-magnifying-glass absolute left-3 top-3 text-slate-400"></i>
        <input type="text" id="ar-filter" oninput="arFilter()" placeholder="Buscar lotería… (ej: anguilla)" class="w-full h-10 pl-9 pr-2 border border-slate-300"></div>
      <div class="overflow-x-auto"><table class="w-full text-sm border border-slate-200">
        <thead><tr class="bg-[#0038A8] text-white text-left"><th class="py-2 px-2 w-14 text-center">Auto</th><th class="py-2 px-2">Lotería</th><th class="py-2 px-2 w-20">Cierre</th>
          <th class="py-2 px-2">Nombre para buscar</th></tr></thead>
        <tbody>${arData.lotteries.map((l, i) => `<tr class="ar-row border-t border-slate-200 ${i % 2 ? 'bg-slate-50' : ''}" data-n="${esc((l.name + ' ' + (l.sourceName || '')).toLowerCase())}">
          <td class="py-1.5 px-2 text-center"><input type="checkbox" id="ar-auto-${esc(l.id)}" ${l.auto ? 'checked' : ''} class="accent-[#0038A8] w-4 h-4"></td>
          <td class="py-1.5 px-2 font-semibold">${esc(l.name)}</td><td class="py-1.5 px-2 font-mono">${esc(l.closeTime || '')}</td>
          <td class="py-1.5 px-2"><input type="text" id="ar-src-${esc(l.id)}" value="${esc(l.sourceName)}" placeholder="${esc(l.name)}" class="w-full h-8 px-2 border border-slate-300"></td></tr>`).join('')}</tbody></table></div>`;
    arLoadWa();
  }
  async function arLoadWa() {
    let w;
    try { w = await api('/whatsapp'); } catch (err) { $('ar-menu-wa').innerHTML = `<p class="text-[#CE1126]">${esc(err.message)}</p>`; return; }
    const st = w.settings;
    const miss = [!w.configured && 'WHATSAPP_TOKEN y WHATSAPP_PHONE_ID', !w.hasVerifyToken && 'WHATSAPP_VERIFY_TOKEN', !w.hasAppSecret && 'WHATSAPP_APP_SECRET'].filter(Boolean);
    $('ar-menu-wa').innerHTML = `<p class="text-slate-500">Cada resultado encontrado le llega a este número con los botones <b>Aprobar</b> y <b>Rechazar</b>. Al aprobar, se guarda en todos los consorcios.</p>
      ${miss.length ? `<p class="text-[#CE1126] font-bold">Falta en Render: ${miss.join(', ')}.</p>` : '<p class="text-[#0038A8] font-bold">Conexión con WhatsApp configurada.</p>'}
      <div class="flex flex-wrap items-end gap-3">
        <div><label class="block font-bold mb-1">Activo</label><select id="wa-enabled" class="h-9 px-2 border border-slate-300 bg-white"><option value="No">No</option><option value="Si" ${st.enabled ? 'selected' : ''}>Si</option></select></div>
        <div><label class="block font-bold mb-1">Su número (con código de país)</label><input id="wa-to" value="${esc(st.to)}" placeholder="18095551234" class="h-9 w-48 px-2 border border-slate-300 font-mono"></div>
        <div><label class="block font-bold mb-1">Plantilla (fuera de 24 h)</label><input id="wa-template" value="${esc(st.template)}" class="h-9 w-48 px-2 border border-slate-300 font-mono"></div>
        <button type="button" onclick="waSave()" class="h-9 px-4 bg-[#0038A8] text-white font-semibold">Guardar WhatsApp</button>
        <button type="button" onclick="waTest()" class="h-9 px-4 border border-[#0038A8] text-[#0038A8] font-semibold">Enviar prueba</button>
      </div>`;
  }
  window.waSave = async function () {
    try { await api('/whatsapp', { method: 'PUT', body: { enabled: val('wa-enabled'), to: val('wa-to'), template: val('wa-template') } }); toast('WhatsApp guardado.', 'success'); arLoadWa(); } catch (err) { toast(err.message, 'error'); }
  };
  window.waTest = async function () {
    try { await window.waSave(); await api('/whatsapp/test', { method: 'POST' }); toast('Mensaje de prueba enviado. Revise su WhatsApp.', 'success'); } catch (err) { toast(err.message, 'error'); }
  };
  function arBody() {
    return {
      settings: { apiEnabled: val('ar-api') },
      lotteries: arData.lotteries.map((l) => ({ id: l.id, auto: $(`ar-auto-${l.id}`).checked ? 'Si' : 'No', sourceName: val(`ar-src-${l.id}`).trim() })),
    };
  }
  window.arSave = async function () {
    if (!arData) return;
    try { await api('/auto-results', { method: 'PUT', body: arBody() }); toast('Pizarra automática guardada.', 'success'); arLoad(); } catch (err) { toast(err.message, 'error'); }
  };
  window.arTest = async function () {
    try {
      const out = await api('/auto-results/test', { method: 'POST', body: {} });
      toast(out.message, out.ok ? 'success' : 'error');
    } catch (err) { toast(err.message, 'error'); }
  };
  window.arRun = async function () {
    try {
      const out = await api('/auto-results/run', { method: 'POST', body: {} });
      toast(out.error ? `Error: ${out.error}` : out.skipped ? out.skipped : out.saved || out.updated ? 'Llegaron resultados nuevos. Revise la pizarra.' : 'Consulta hecha: no hay resultados nuevos.', out.error ? 'error' : 'success'); await refresh(true); arLoad(); } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ asistente de IA (solo consultas)
  // Cambiar mi clave (pide la actual; cierra las otras sesiones)
  async function changePassword() {
    const current = prompt('Clave actual:');
    if (!current) return;
    const next = prompt('Clave nueva (mínimo 10, con letras y números):');
    if (!next) return;
    if (prompt('Repita la clave nueva:') !== next) return toast('Las claves nuevas no coinciden.', 'error');
    try {
      const r = await api('/me/password', { method: 'POST', body: { current, password: next } });
      token = r.token;
      try { sessionStorage.setItem(TOKEN_KEY, token); } catch (err) { /* ignorar */ }
      toast('Clave cambiada. Las otras sesiones abiertas se cerraron.', 'success');
    } catch (err) { toast(err.message, 'error'); }
  }

  const chat = { open: false, msgs: [], busy: false };
  function chatFmt(t) { return esc(t).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/\n/g, '<br>'); }
  function chatRender() {
    let box = $('ia-chat');
    if (!box) {
      const btn = document.createElement('button');
      btn.id = 'ia-chat-btn'; btn.type = 'button';
      btn.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9001;background:#0038A8;color:#fff;font:800 13px Inter,sans-serif;padding:11px 16px;border-radius:999px;box-shadow:0 4px 12px rgba(0,0,0,.25);border:2px solid #fff';
      btn.innerHTML = '<i class="fa-solid fa-robot"></i> Asistente IA';
      btn.onclick = () => { chat.open = !chat.open; chatRender(); if (chat.open) setTimeout(() => $('ia-chat-in')?.focus(), 50); };
      document.body.appendChild(btn);
      box = document.createElement('div');
      box.id = 'ia-chat';
      box.style.cssText = 'position:fixed;right:16px;bottom:72px;z-index:9001;width:min(380px,calc(100vw - 32px));height:min(520px,calc(100vh - 120px));background:#fff;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden;font-family:Inter,sans-serif';
      box.innerHTML = `<div style="background:#0038A8;color:#fff;padding:10px 14px;display:flex;align-items:center;justify-content:space-between">
          <div><b style="font-size:14px">Asistente IA</b><div style="font-size:11px;opacity:.85">Solo consulta: no cambia nada</div></div>
          <button type="button" id="ia-chat-x" aria-label="Cerrar" style="color:#fff;font-size:18px;background:none;border:none">✕</button></div>
        <div id="ia-chat-list" style="flex:1;overflow-y:auto;padding:12px;background:#f8fafc;font-size:13px"></div>
        <form id="ia-chat-form" style="display:flex;gap:6px;padding:10px;border-top:1px solid #e2e8f0">
          <input id="ia-chat-in" autocomplete="off" maxlength="500" placeholder="¿Cuánto vendió la banca 001 hoy?" style="flex:1;height:38px;padding:0 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px">
          <button type="submit" style="background:#CE1126;color:#fff;font-weight:800;padding:0 14px;border-radius:8px;border:none">Enviar</button></form>`;
      document.body.appendChild(box);
      $('ia-chat-x').onclick = () => { chat.open = false; chatRender(); };
      $('ia-chat-form').onsubmit = (e) => { e.preventDefault(); chatSend(); };
    }
    box.style.display = chat.open ? 'flex' : 'none';
    const list = $('ia-chat-list');
    const sugg = ['¿Cuánto se vendió hoy?', '¿Qué bancas están en pérdida?', '¿Cuáles son los números más jugados hoy?', '¿Ya salieron todos los resultados?'];
    list.innerHTML = (chat.msgs.length ? '' : `<p style="color:#475569;margin:0 0 8px">Pregúnteme sobre ventas, pérdidas, números más jugados, resultados o el balance de una banca.</p>
        ${sugg.map((t) => `<button type="button" class="ia-sugg" style="display:block;margin:4px 0;padding:6px 10px;border:1px solid #0038A8;color:#0038A8;background:#fff;border-radius:8px;font-size:12px;text-align:left">${esc(t)}</button>`).join('')}`)
      + chat.msgs.map((m) => `<div style="display:flex;justify-content:${m.role === 'user' ? 'flex-end' : 'flex-start'};margin:6px 0">
          <div style="max-width:85%;padding:8px 11px;border-radius:12px;line-height:1.45;${m.role === 'user' ? 'background:#0038A8;color:#fff' : m.error ? 'background:#fbe7e9;color:#CE1126' : 'background:#fff;border:1px solid #e2e8f0;color:#0f172a'}">${chatFmt(m.content)}</div></div>`).join('')
      + (chat.busy ? '<div style="color:#64748b;font-size:12px;margin:6px 0">Pensando…</div>' : '');
    list.querySelectorAll('.ia-sugg').forEach((b) => { b.onclick = () => { $('ia-chat-in').value = b.textContent; chatSend(); }; });
    list.scrollTop = list.scrollHeight;
  }
  async function chatSend() {
    const inp = $('ia-chat-in');
    const text = inp.value.trim();
    if (!text || chat.busy) return;
    inp.value = '';
    chat.msgs.push({ role: 'user', content: text });
    chat.busy = true; chatRender();
    try {
      const out = await api('/assistant', { method: 'POST', body: { messages: chat.msgs.filter((m) => !m.error).slice(-12) } });
      chat.msgs.push({ role: 'assistant', content: out.reply });
    } catch (err) { chat.msgs.push({ role: 'assistant', content: err.message, error: true }); }
    chat.busy = false; chatRender();
  }
  window.openAssistant = function () { chat.open = true; chatRender(); };
  setTimeout(() => { if (token) chatRender(); }, 1200);

  // ------------------------------------------------------------------ App POS: código de actualización
  async function apLoad() {
    try {
      const st = (await api('/app-update')).settings;
      $('ap-code').value = st.code || ''; $('ap-version').value = st.version || ''; $('ap-min').value = st.minVersion || ''; $('ap-url').value = st.url || '';
    } catch (err) { toast(err.message, 'error'); }
  }
  window.apSave = async function () {
    try {
      await api('/app-update', { method: 'PUT', body: { code: val('ap-code').trim(), version: val('ap-version').trim(), minVersion: val('ap-min').trim(), url: val('ap-url').trim() } });
      toast('Guardado.', 'success');
    } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ monitor por fecha
  const monCache = { date: null, list: [] };
  const origMonitor = window.renderMonitoreoSections;
  window.renderMonitoreoSections = function () {
    const box = $('mon-filter-date');
    const today = window.getSystemDateIso();
    if (box && !box.value) box.value = today;
    const d = box ? box.value : today;
    if (d === today) return origMonitor();
    if (monCache.date !== d) {
      api(`/monitor/tickets?date=${d}`).then((out) => {
        monCache.date = d; monCache.list = safeText(out.tickets);
        window.renderMonitoreoSections();
      }).catch((err) => toast(err.message, 'error'));
      return;
    }
    const saved = db.tickets;
    db.tickets = monCache.list;
    try { origMonitor(); } finally { db.tickets = saved; }
  };

  // ------------------------------------------------------------------ tickets y monitoreo
  window.tVoid = async function (serial) {
    if (!confirm(`¿Anular el ticket ${serial}?`)) return;
    await act(() => api(`/tickets/${encodeURIComponent(serial)}/void`, { method: 'POST' }), 'Ticket anulado.');
  };
  // ------------------------------------------------------------------ Manejo de Ticket: solo por búsqueda
  const MT_STATUS = { valid: 'Válido', void: 'Anulado', paid: 'Pagado' };
  const MT_VERDICT = {
    ganador: ['GANADOR', 'background:#dcfce7;color:#166534'],
    perdedor: ['NO TIENE PREMIO', 'background:#f1f5f9;color:#334155'],
    pendiente: ['PENDIENTE DE RESULTADOS', 'background:#fef9c3;color:#854d0e'],
    pagado: ['YA FUE PAGADO', 'background:#dbeafe;color:#1e3a8a'],
    anulado: ['TICKET ANULADO', 'background:#fee2e2;color:#991b1b'],
    vencido: ['PREMIO VENCIDO', 'background:#fee2e2;color:#991b1b'],
  };
  const PLAY_TYPE = { quiniela: 'Quiniela', pale: 'Palé', tripleta: 'Tripleta' };
  const money = (n) => `RD$ ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  let mtCurrent = null;

  function mtFill(data) {
    mtCurrent = data;
    const t = data && data.ticket;
    const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    set('mt-date', t ? t.printed_at : '---');
    set('mt-sn', t ? t.serial : '---');
    set('mt-banca', t ? `${t.banca_code} - ${t.banca_name}` : '---');
    set('mt-term', t ? t.terminal : '---');
    set('mt-amount', t ? money(t.total) : '---');
    set('mt-prize', t ? (t.verdict === 'pendiente' ? 'Pendiente' : money(t.status === 'void' ? 0 : t.prize_total)) : '---');
    set('mt-status', t ? (MT_STATUS[t.status] || t.status) + (t.status === 'paid' && t.paid_at ? ` (${t.paid_at})` : t.status === 'void' && t.voided_at ? ` (${t.voided_at})` : '') : '---');
    if ($('mt-detail')) $('mt-detail').disabled = !t;
    if ($('mt-void')) $('mt-void').disabled = !t || t.status !== 'valid';
    if (!t) { $('mt-plays').classList.add('hidden'); $('mt-verdict').classList.add('hidden'); }
  }

  async function mtLoad() {
    const serial = String(val('mt-serial')).trim();
    if (!serial) { toast('Escriba el número de ticket.', 'warning'); return null; }
    try {
      const data = await api(`/tickets/${encodeURIComponent(serial)}`);
      mtFill(data);
      $('mt-plays').classList.add('hidden');
      $('mt-verdict').classList.add('hidden');
      return data;
    } catch (err) {
      mtFill(null);
      toast(err.message || 'Ticket no encontrado', 'error');
      return null;
    }
  }

  window.mtSearch = async function (e) { if (e) e.preventDefault(); await mtLoad(); };

  window.mtValidate = async function () {
    const data = await mtLoad();
    if (!data) return;
    const t = data.ticket;
    const [label, style] = MT_VERDICT[t.verdict] || [t.verdict, ''];
    const box = $('mt-verdict');
    box.textContent = t.verdict === 'ganador' ? `${label}: ${money(t.prize_total)}` : label;
    box.style.cssText = style;
    box.classList.remove('hidden');
  };

  window.mtDetail = function () {
    if (!mtCurrent) return;
    $('mt-plays-body').innerHTML = mtCurrent.plays.map((p) => `
      <tr>
        <td class="py-1.5">${esc(p.lottery)}</td>
        <td><b>${esc(PLAY_TYPE[p.type] || p.type)}</b> <span class="font-mono">${esc(p.number.match(/../g).join('-'))}</span></td>
        <td class="text-right font-mono">${money(p.amount)}</td>
        <td class="text-right font-mono ${p.prize > 0 ? 'text-emerald-700 font-bold' : ''}">${p.settled ? money(p.prize) : '—'}</td>
      </tr>`).join('');
    $('mt-plays').classList.toggle('hidden');
  };

  window.mtVoid = async function () {
    if (!mtCurrent || mtCurrent.ticket.status !== 'valid') return;
    const serial = mtCurrent.ticket.serial;
    if (!confirm(`¿Anular el ticket ${serial}?`)) return;
    const ok = await act(() => api(`/tickets/${encodeURIComponent(serial)}/void`, { method: 'POST' }), 'Ticket anulado.');
    if (ok) await mtLoad();
  };

  window.mtClear = function () {
    if ($('mt-serial')) $('mt-serial').value = '';
    mtFill(null);
    if ($('mt-serial')) $('mt-serial').focus();
  };

  window.verifyAllTickets = async function () { await refresh(true); toast('Datos actualizados desde el servidor.', 'success'); };
  window.pingTerminalNow = async function () { await refresh(true); toast('Estado actualizado.', 'info'); };
  const origForce = window.forceRefreshSucursalesNow;
  window.forceRefreshSucursalesNow = async function () { await refresh(true); origForce(); };

  // ------------------------------------------------------------------ cobradores y movimientos
  window.handleCreateCobrador = async function (e) {
    e.preventDefault();
    const manual = val('cob-token-manual').replace(/\D/g, '');
    if (manual && (manual.length < 2 || manual.length > 5)) return toast('El token debe tener entre 2 y 5 dígitos.', 'error');
    const token = manual || window.generateNumericCobradorToken();
    const name = val('cob-name').trim();
    try {
      const out = await api('/collectors', { method: 'POST', body: { name, phone: val('cob-phone').trim(), routeId: val('cob-route') || null, token } });
      $('cob-name').value = ''; $('cob-phone').value = ''; $('cob-token-manual').value = '';
      await refresh();
      showSecrets(`Cobrador creado: ${name}`, [{ Nombre: name, 'Usuario (app)': out.collector.username, 'PIN (app)': out.initialPin, 'Token (panel)': token }]);
    } catch (err) { toast(err.message, 'error'); }
  };
  window.regenCobradorToken = async function (id) {
    const t = window.generateNumericCobradorToken();
    await act(() => api(`/collectors/${id}`, { method: 'PUT', body: { token: t } }), `Nuevo token: ${t}`);
  };
  // ------------------------------------------------------------------ doble verificación (superadmin)
  let tfChallenge = null;
  async function tfLoad() {
    const box = $('tf-body');
    if (!box) return;
    try {
      const st = await api('/twofa');
      tfChallenge = null;
      const warn = [];
      if (!st.whatsapp) warn.push('WhatsApp no está configurado en el servidor (Render). Sin eso no se pueden mandar los códigos.');
      if (st.emergencyOff) warn.push('Está apagada por emergencia (ADMIN_2FA=off en Render). Quite esa variable para que vuelva a pedir el código.');
      box.innerHTML = `${warn.map((w) => `<p class="mb-2 p-2 rounded bg-[#fbe7e9] text-[#CE1126] font-bold">${esc(w)}</p>`).join('')}
        ${st.enabled ? `
          <p class="text-sm mb-3"><span class="px-2 py-0.5 rounded bg-[#0038A8] text-white font-bold">ACTIVA</span>
            Al entrar al panel se pide un código que llega por WhatsApp al <b>${esc(st.phone)}</b>.</p>
          <div class="flex flex-wrap gap-2 items-end">
            <div><label class="block font-bold mb-1">Su clave para apagarla</label><input id="tf-pass" type="password" autocomplete="current-password" class="h-10 px-2 border border-slate-300"></div>
            <button type="button" onclick="tfDisable()" class="h-10 px-4 border-2 border-[#CE1126] text-[#CE1126] font-bold">Apagar</button>
          </div>`
        : `
          <p class="text-sm mb-3"><span class="px-2 py-0.5 rounded bg-[#fbe7e9] text-[#CE1126] font-bold">APAGADA</span> Hoy se entra solo con usuario y clave.</p>
          <div class="flex flex-wrap gap-2 items-end">
            <div><label class="block font-bold mb-1">Número de WhatsApp (con 1 delante)</label><input id="tf-phone" inputmode="tel" placeholder="18095551234" class="h-10 px-2 border border-slate-300 font-mono"></div>
            <div><label class="block font-bold mb-1">Su clave del panel</label><input id="tf-pass" type="password" autocomplete="current-password" class="h-10 px-2 border border-slate-300"></div>
            <button type="button" onclick="tfStart()" class="h-10 px-4 bg-[#0038A8] text-white font-bold">Enviar código de prueba</button>
          </div>
          <div id="tf-step2" class="hidden mt-3 flex flex-wrap gap-2 items-end">
            <div><label class="block font-bold mb-1">Código que le llegó</label><input id="tf-code" inputmode="numeric" maxlength="6" class="h-10 px-2 border-2 border-[#0038A8] font-mono text-lg tracking-widest w-36 text-center"></div>
            <button type="button" onclick="tfConfirm()" class="h-10 px-4 bg-[#0038A8] text-white font-bold">Activar</button>
          </div>
          <p class="text-slate-500 mt-3">Solo se activa si el código de prueba llega bien, así no se queda fuera del panel.</p>`}`;
    } catch (err) { box.innerHTML = `<p class="text-[#CE1126]">${esc(err.message)}</p>`; }
  }
  window.tfStart = async function () {
    try {
      const r = await api('/twofa/start', { method: 'POST', body: { phone: val('tf-phone'), password: $('tf-pass').value } });
      tfChallenge = r.challenge; $('tf-step2').classList.remove('hidden'); $('tf-code').focus();
      toast(`Código enviado al ${r.phone}.`, 'success');
    } catch (err) { toast(err.message, 'error'); }
  };
  window.tfConfirm = async function () {
    if (!tfChallenge) return toast('Primero envíe el código de prueba.', 'error');
    try { await api('/twofa/confirm', { method: 'POST', body: { challenge: tfChallenge, code: val('tf-code') } }); toast('Doble verificación activada.', 'success'); tfLoad(); }
    catch (err) { toast(err.message, 'error'); }
  };
  window.tfDisable = async function () {
    if (!confirm('¿Apagar la doble verificación? Se podrá entrar solo con usuario y clave.')) return;
    try { await api('/twofa/disable', { method: 'POST', body: { password: val('tf-pass') } }); toast('Doble verificación apagada.', 'success'); tfLoad(); }
    catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ números cerca del tope
  window.topeLoad = async function () {
    const box = $('home-tope-body');
    if (!box) return;
    try {
      const { alerts, configured } = await api('/limit-alerts?pct=90');
      $('home-tope-count').textContent = alerts.length;
      if (!configured) { box.innerHTML = '<p class="text-slate-500">No hay límites asignados. Asigne un registro en <b>Límites</b> al consorcio, a un grupo o a una banca.</p>'; return; }
      if (!alerts.length) { box.innerHTML = '<p class="text-slate-500">Ningún número ha llegado al 90 % de su tope hoy.</p>'; return; }
      box.innerHTML = `<div class="overflow-x-auto"><table class="w-full text-sm">
        <thead><tr class="text-left text-[11px] uppercase text-slate-500 border-b border-slate-200">
          <th class="py-1.5 px-2">Lotería</th><th class="py-1.5 px-2">Jugada</th><th class="py-1.5 px-2 text-right">Vendido</th>
          <th class="py-1.5 px-2 text-right">Tope</th><th class="py-1.5 px-2 text-right">Queda</th><th class="py-1.5 px-2 w-40"></th><th class="py-1.5 px-2">Dónde</th></tr></thead>
        <tbody>${alerts.map((a) => `<tr class="border-b border-slate-100">
          <td class="py-1.5 px-2 font-semibold">${esc(a.lottery)}</td>
          <td class="py-1.5 px-2"><span class="font-mono font-bold text-[#0038A8]">${esc(a.number)}</span> <span class="text-slate-500">${esc(a.type)}</span></td>
          <td class="py-1.5 px-2 text-right font-mono">${fmtMoney(a.sold)}</td>
          <td class="py-1.5 px-2 text-right font-mono">${fmtMoney(a.limit)}</td>
          <td class="py-1.5 px-2 text-right font-mono font-bold ${a.full ? 'text-[#CE1126]' : 'text-[#0038A8]'}">${a.full ? 'LLENO' : fmtMoney(a.left)}</td>
          <td class="py-1.5 px-2"><div class="h-2.5 rounded-full bg-[#e6ecf8] overflow-hidden"><div class="h-full ${a.full ? 'bg-[#CE1126]' : 'bg-[#0038A8]'}" style="width:${a.pct}%"></div></div>
            <div class="text-[10px] text-right font-bold ${a.full ? 'text-[#CE1126]' : 'text-[#0038A8]'}">${a.pct}%</div></td>
          <td class="py-1.5 px-2 text-slate-500 whitespace-nowrap">${esc(a.where)}</td></tr>`).join('')}</tbody></table></div>`;
    } catch (err) { box.innerHTML = `<p class="text-[#CE1126]">${esc(err.message)}</p>`; }
  };
  function fmtMoney(n) { return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  setTimeout(() => window.topeLoad(), 1500);
  setInterval(() => { if (!document.hidden && $('spa-home-view') && !$('spa-home-view').classList.contains('hidden')) window.topeLoad(); }, 60000);

  // ------------------------------------------------------------------ mensajes POS
  async function mpLoad() {
    try {
      if ($('mp-to').options.length <= 1) {
        const { bancas } = await api('/bancas');
        $('mp-to').innerHTML = '<option value="">Todas las bancas</option>' + bancas.map((b) => `<option value="${b.id}">${esc(b.code)} - ${esc(b.name)}</option>`).join('');
      }
      const { messages } = await api('/pos-messages');
      mpBadge(0);
      $('mp-list').innerHTML = messages.length ? `<table class="w-full text-sm border border-slate-200">
        <thead><tr class="bg-[#0038A8] text-white text-left"><th class="py-2 px-2.5">Fecha</th><th class="py-2 px-2.5">De</th><th class="py-2 px-2.5">Para</th><th class="py-2 px-2.5">Mensaje</th><th class="py-2 px-2.5"></th></tr></thead>
        <tbody>${messages.map((m) => `<tr class="border-t border-slate-200 ${m.fromOffice ? '' : 'bg-[#e6ecf8]'}">
          <td class="py-1.5 px-2.5 whitespace-nowrap">${esc(m.at)}</td>
          <td class="py-1.5 px-2.5 whitespace-nowrap font-semibold ${m.fromOffice ? 'text-[#0038A8]' : 'text-[#CE1126]'}">${m.fromOffice ? 'Oficina' : esc(m.banca || 'Banca')}</td>
          <td class="py-1.5 px-2.5 whitespace-nowrap">${m.fromOffice ? (m.bancaId ? esc(m.banca) : 'Todas') + ` <span class="text-slate-400">(leído por ${m.reads})</span>` : 'Oficina'}</td>
          <td class="py-1.5 px-2.5">${esc(m.body)}</td>
          <td class="py-1.5 px-2.5 whitespace-nowrap">${m.fromOffice ? `<button type="button" onclick="mpDelete('${m.id}')" class="px-2 py-1 border border-[#CE1126] text-[#CE1126] font-semibold">Borrar</button>`
            : `<button type="button" onclick="mpReply('${m.bancaId}')" class="px-2 py-1 border border-[#0038A8] text-[#0038A8] font-semibold">Responder</button>`}</td></tr>`).join('')}</tbody></table>`
        : '<p class="text-slate-500">No hay mensajes.</p>';
    } catch (err) { toast(err.message, 'error'); }
  }
  function mpBadge(n) { const b = $('mp-badge'); if (!b) return; b.textContent = n; b.classList.toggle('hidden', !n); }
  window.mpSend = async function () {
    const body = $('mp-body').value.trim();
    if (!body) return toast('Escriba el mensaje.', 'error');
    try { await api('/pos-messages', { method: 'POST', body: { body, bancaId: $('mp-to').value || null } }); $('mp-body').value = ''; toast('Mensaje enviado.', 'success'); mpLoad(); } catch (err) { toast(err.message, 'error'); }
  };
  window.mpReply = function (bancaId) { $('mp-to').value = bancaId; $('mp-body').focus(); };
  window.mpDelete = async function (id) {
    if (!confirm('¿Borrar este aviso?')) return;
    try { await api(`/pos-messages/${id}`, { method: 'DELETE' }); mpLoad(); } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ recargas
  let rcOps = [];
  const rcMoney = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  async function rcLoad() {
    let c;
    try { c = await api('/recharge-settings'); } catch (err) { return toast(err.message, 'error'); }
    rcOps = c.operators;
    $('rc-enabled').value = c.enabled ? 'Si' : 'No';
    $('rc-provider').innerHTML = c.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('rc-provider').value = c.provider;
    const inp = 'class="w-24 px-2 py-1.5 border border-slate-300 font-mono"';
    $('rc-ops').innerHTML = rcOps.map((o, i) => `<tr class="border-t border-slate-200 ${i % 2 ? 'bg-slate-50' : ''}">
        <td class="py-2 px-2.5 font-semibold">${esc(o.name)}</td>
        <td class="py-2 px-2.5"><input type="number" min="0" max="100" step="0.01" id="rc-pct-${o.id}" value="${o.commissionPct}" ${inp}></td>
        <td class="py-2 px-2.5"><input type="number" min="1" id="rc-min-${o.id}" value="${o.min}" ${inp}></td>
        <td class="py-2 px-2.5"><input type="number" min="1" id="rc-max-${o.id}" value="${o.max}" ${inp}></td>
        <td class="py-2 px-2.5 text-center"><input type="checkbox" id="rc-act-${o.id}" ${o.active ? 'checked' : ''} class="accent-[#0038A8]"></td></tr>`).join('');
    const today = iso(window.getMasterDateObject ? window.getMasterDateObject() : new Date());
    if (!$('rc-from').value) $('rc-from').value = today;
    if (!$('rc-to').value) $('rc-to').value = today;
    rcLoadList();
  }
  window.rcSaveSettings = async function () {
    const body = { enabled: val('rc-enabled'), provider: val('rc-provider'),
      operators: rcOps.map((o) => ({ id: o.id, commissionPct: Number(val(`rc-pct-${o.id}`)) || 0, min: Number(val(`rc-min-${o.id}`)) || 1,
        max: Number(val(`rc-max-${o.id}`)) || 1, active: $(`rc-act-${o.id}`).checked ? 'Si' : 'No' })) };
    try { await api('/recharge-settings', { method: 'PUT', body }); toast('Configuración de recargas guardada.', 'success'); rcLoad(); } catch (err) { toast(err.message, 'error'); }
  };
  window.rcLoadList = async function () {
    const qs = new URLSearchParams({ from: val('rc-from'), to: val('rc-to') });
    if (val('rc-status')) qs.set('status', val('rc-status'));
    let list;
    try { list = (await api(`/recharges?${qs}`)).recharges; } catch (err) { return toast(err.message, 'error'); }
    const tag = (x) => `<span class="px-2 py-0.5 text-[10px] font-bold ${x.status === 'done' ? 'bg-[#0038A8] text-white' : x.status === 'pending' ? 'bg-[#e6ecf8] text-[#0038A8]' : 'bg-[#fbe7e9] text-[#CE1126]'}">${esc(x.statusLabel)}</span>`;
    const btns = (x) => (x.status === 'pending'
      ? `<button type="button" onclick="rcSet(${x.id},'done')" class="px-2 py-1 bg-[#0038A8] text-white font-semibold">Aplicada</button>
         <button type="button" onclick="rcSet(${x.id},'failed')" class="px-2 py-1 border border-[#CE1126] text-[#CE1126] font-semibold">Fallida</button>`
      : x.status === 'done' ? `<button type="button" onclick="rcSet(${x.id},'void')" class="px-2 py-1 border border-[#CE1126] text-[#CE1126] font-semibold">Anular</button>` : '');
    $('rc-list').innerHTML = `<table class="w-full text-sm border border-slate-200"><thead><tr class="bg-[#0038A8] text-white text-left">
        <th class="py-2 px-2.5">Fecha</th><th class="py-2 px-2.5">Sucursal</th><th class="py-2 px-2.5">Compañía</th><th class="py-2 px-2.5">Teléfono</th>
        <th class="py-2 px-2.5 text-right">Monto</th><th class="py-2 px-2.5 text-right">Comisión</th><th class="py-2 px-2.5">Estatus</th><th class="py-2 px-2.5"></th></tr></thead><tbody>
      ${list.map((x, i) => `<tr class="border-t border-slate-200 ${i % 2 ? 'bg-slate-50' : ''}"><td class="py-2 px-2.5">${esc(x.at)}</td><td class="py-2 px-2.5">${esc(x.banca)}</td>
        <td class="py-2 px-2.5">${esc(x.operator)}</td><td class="py-2 px-2.5 font-mono">${esc(x.phone.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3'))}</td>
        <td class="py-2 px-2.5 text-right font-mono">$${rcMoney(x.amount)}</td><td class="py-2 px-2.5 text-right font-mono">$${rcMoney(x.commission)}</td>
        <td class="py-2 px-2.5">${tag(x)}</td><td class="py-2 px-2.5 whitespace-nowrap">${btns(x)}</td></tr>`).join('')
      || '<tr><td colspan="8" class="py-6 text-center text-slate-500">No hay recargas en este rango.</td></tr>'}</tbody></table>`;
  };
  window.rcSet = async function (id, status) {
    const label = { done: 'Aplicada', failed: 'Fallida', void: 'Anulada' }[status];
    if (status !== 'done' && !confirm(`¿Marcar la recarga como ${label}? Ya no contará en el balance de la banca.`)) return;
    try { await api(`/recharges/${id}`, { method: 'PUT', body: { status } }); toast(`Recarga marcada como ${label}.`, 'success'); window.rcLoadList(); } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ supervisores
  let supList = []; let supId = null;
  async function supLoad() {
    try { supList = (await api('/supervisors')).supervisors; } catch (err) { return toast(err.message, 'error'); }
    const gname = (id) => (db.groups || []).find((g) => g.id === id)?.name || '';
    $('sup-tbody').innerHTML = supList.map((x, i) => `<tr class="${i % 2 ? 'bg-slate-50' : 'bg-white'} border-t border-slate-200">
        <td class="py-2.5 px-2.5 uppercase">${esc(x.name)}</td><td class="py-2.5 px-2.5 text-right font-mono">${x.pct}%</td>
        <td class="py-2.5 px-2.5">${x.groupIds.map((g) => esc(gname(g))).join(', ') || '<span class="text-slate-400">Sin grupos</span>'}</td>
        <td class="py-2.5 px-2.5 text-center"><input type="checkbox" disabled ${x.active ? 'checked' : ''} class="accent-[#0038A8]"></td>
        <td class="py-2.5 px-2.5 text-center"><button type="button" onclick="supOpen(${x.id})" title="Editar" class="text-[#0038A8] text-lg"><i class="fa-solid fa-circle-check"></i></button></td>
      </tr>`).join('') || '<tr><td colspan="5" class="py-6 text-center text-slate-500">No hay supervisores.</td></tr>';
  }
  window.supOpen = function (id) {
    supId = id || null;
    const x = supList.find((s) => s.id === id) || { name: '', cedula: '', phone: '', pct: 0, active: true, groupIds: [] };
    $('sup-name').value = x.name; $('sup-cedula').value = x.cedula; $('sup-phone').value = x.phone; $('sup-pct').value = x.pct;
    $('sup-status').value = x.active ? 'Si' : 'No';
    // un grupo solo puede tener un supervisor: se indica si ya lo tiene otro
    const owner = {}; supList.forEach((s) => s.groupIds.forEach((g) => { owner[g] = s; }));
    $('sup-groups').innerHTML = (db.groups || []).map((g) => {
      const o = owner[g.id]; const other = o && o.id !== supId;
      return `<label class="flex items-center gap-2"><input type="checkbox" class="sup-g accent-[#0038A8]" value="${g.id}" ${x.groupIds.includes(g.id) ? 'checked' : ''}>
        ${esc(g.name)}${other ? ` <span class="text-[10px] text-[#CE1126]">(de ${esc(o.name)})</span>` : ''}</label>`;
    }).join('') || '<span class="text-slate-400">No hay grupos.</span>';
    $('sup-list-view').classList.add('hidden'); $('sup-form-view').classList.remove('hidden');
  };
  window.supBack = function () { $('sup-form-view').classList.add('hidden'); $('sup-list-view').classList.remove('hidden'); supLoad(); };
  window.supSave = async function () {
    const body = { name: val('sup-name').trim(), cedula: val('sup-cedula').trim(), phone: val('sup-phone').trim(), pct: Number(val('sup-pct')) || 0,
      active: val('sup-status'), groupIds: [...document.querySelectorAll('.sup-g:checked')].map((e) => Number(e.value)) };
    if (!body.name) return toast('Escriba el nombre.', 'error');
    if (body.pct < 0 || body.pct > 100) return toast('El porcentaje debe estar entre 0 y 100.', 'error');
    try {
      await api(supId ? `/supervisors/${supId}` : '/supervisors', { method: supId ? 'PUT' : 'POST', body });
      toast('Supervisor guardado.', 'success');
      window.supBack();
    } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ cuentas contables
  const ACC_TYPE = { activo: 'Activo', pasivo: 'Pasivo', capital: 'Capital', ingreso: 'Ingreso', gasto: 'Gasto' };
  let accList = []; let accEditId = null;
  async function accFetch() { accList = (await api('/accounting-accounts')).accounts; return accList; }
  async function accLoad() {
    try { await accFetch(); } catch (err) { return toast(err.message, 'error'); }
    $('acc-tbody').innerHTML = accList.map((x, i) => `<tr class="${i % 2 ? 'bg-slate-50' : 'bg-white'} border-t border-slate-200">
        <td class="py-2.5 px-2.5 font-mono">${esc(x.code)}</td><td class="py-2.5 px-2.5">${esc(x.name)}</td>
        <td class="py-2.5 px-2.5">${esc(ACC_TYPE[x.type] || x.type)}</td>
        <td class="py-2.5 px-2.5 text-center"><input type="checkbox" disabled ${x.active ? 'checked' : ''} class="accent-[#0038A8]"></td>
        <td class="py-2.5 px-2.5 text-center"><button type="button" onclick="accEdit(${x.id})" title="Editar" class="text-[#0038A8] text-lg"><i class="fa-solid fa-circle-check"></i></button></td>
      </tr>`).join('');
  }
  window.accReset = function () {
    accEditId = null; $('acc-code').value = ''; $('acc-name').value = ''; $('acc-type').value = 'activo'; $('acc-status').value = 'Si';
    $('acc-save-btn').textContent = 'Crear'; $('acc-cancel-btn').classList.add('hidden');
  };
  window.accEdit = function (id) {
    const x = accList.find((a) => a.id === id); if (!x) return;
    accEditId = id; $('acc-code').value = x.code; $('acc-name').value = x.name; $('acc-type').value = x.type; $('acc-status').value = x.active ? 'Si' : 'No';
    $('acc-save-btn').textContent = 'Guardar'; $('acc-cancel-btn').classList.remove('hidden');
  };
  window.accSave = async function () {
    const body = { code: val('acc-code').trim(), name: val('acc-name').trim(), type: val('acc-type'), active: val('acc-status') };
    if (!body.code || !body.name) return toast('Indique el código y el nombre.', 'error');
    try {
      if (accEditId) await api(`/accounting-accounts/${accEditId}`, { method: 'PUT', body });
      else await api('/accounting-accounts', { method: 'POST', body });
      toast(accEditId ? 'Cuenta actualizada.' : 'Cuenta creada.', 'success');
      window.accReset(); accLoad();
    } catch (err) { toast(err.message, 'error'); }
  };

  // ------------------------------------------------------------------ registro de responsables
  const RESP_KIND = { custodio: 'Custodio', caja: 'Caja', banco: 'Banco', vendedor: 'Vendedor', rifero: 'Rifero' };
  let respList = []; let respRef = null;
  window.renderCobradorSection = function () {};
  async function respLoad() {
    try { respList = (await api('/responsables')).responsables; } catch (err) { return toast(err.message, 'error'); }
    $('resp-tbody').innerHTML = respList.map((x, i) => `<tr class="${i % 2 ? 'bg-slate-50' : 'bg-white'} border-t border-slate-200">
        <td class="py-2.5 px-2.5 uppercase">${esc(x.name)} <span class="text-[10px] text-slate-500 normal-case">(${esc(RESP_KIND[x.kind] || x.kind)})</span></td>
        <td class="py-2.5 px-2.5 font-mono">${esc(x.token)}</td>
        <td class="py-2.5 px-2.5 text-center"><input type="checkbox" disabled ${x.active ? 'checked' : ''} class="accent-[#0038A8]"></td>
        <td class="py-2.5 px-2.5 text-center"><button type="button" onclick="respOpen('${x.ref}')" title="Editar" class="text-[#0038A8] text-lg"><i class="fa-solid fa-circle-check"></i></button></td>
      </tr>`).join('') || '<tr><td colspan="4" class="py-6 text-center text-slate-500">No hay registros.</td></tr>';
  }
  async function respGroups(sel) {
    const gs = (await api('/custodian-groups')).groups;
    $('resp-cgroup').innerHTML = '<option value="">Seleccionar...</option>' + gs.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    if (sel) $('resp-cgroup').value = String(sel);
  }
  window.respKindChanged = function () {
    const people = !['caja', 'banco'].includes(val('resp-kind'));
    document.querySelectorAll('#resp-form-view .resp-people').forEach((el) => el.classList.toggle('hidden', !people));
  };
  window.respOpen = async function (ref) {
    respRef = ref || null;
    let x = { kind: '', name: '', cedula: '', account: '', balanceLimit: 0, allowExceed: null, validateRoute: null, routeId: null, custodianGroupId: null, active: null, token: '', externalCode: '' };
    try {
      if (ref) x = (await api(`/responsables/${ref}`)).responsable;
      await respGroups(x.custodianGroupId);
      const accs = (await accFetch()).filter((a) => a.active || a.code === x.account);
      $('resp-account').innerHTML = '<option value="">Seleccionar...</option>' + accs.map((a) => `<option value="${esc(a.code)}">${esc(a.code)} - ${esc(a.name)}</option>`).join('');
      $('resp-account').value = x.account || '';
    } catch (err) { return toast(err.message, 'error'); }
    $('resp-route').innerHTML = '<option value="">Seleccionar...</option>' + (db.routes || []).map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    const yn = (v) => (v === null || v === undefined ? '' : v ? 'Si' : 'No');
    $('resp-kind').value = x.kind; $('resp-name').value = x.name; $('resp-cedula').value = x.cedula;
    $('resp-limit').value = x.balanceLimit || 0; $('resp-exceed').value = yn(x.allowExceed); $('resp-valroute').value = yn(x.validateRoute);
    $('resp-route').value = x.routeId ? String(x.routeId) : ''; $('resp-status').value = yn(x.active);
    $('resp-token').value = x.token; $('resp-ext').value = x.externalCode;
    $('resp-kind').disabled = false;
    $('resp-del-btn').classList.toggle('hidden', !ref);
    window.respKindChanged();
    $('resp-list-view').classList.add('hidden'); $('resp-form-view').classList.remove('hidden');
  };
  window.respBack = function () { $('resp-form-view').classList.add('hidden'); $('resp-list-view').classList.remove('hidden'); respLoad(); };
  window.respNewGroup = async function () {
    const name = (prompt('Nombre del nuevo Grupo de Custodios:') || '').trim();
    if (!name) return;
    try { const g = (await api('/custodian-groups', { method: 'POST', body: { name } })).group; await respGroups(g.id); } catch (err) { toast(err.message, 'error'); }
  };
  window.respSave = async function () {
    const kind = val('resp-kind'); const people = !['caja', 'banco'].includes(kind);
    if (!kind) return toast('Seleccione el Tipo.', 'error');
    if (!val('resp-name').trim()) return toast('Indique la Descripción.', 'error');
    if (!val('resp-status')) return toast('Seleccione el Estatus.', 'error');
    if (people && (!val('resp-exceed') || !val('resp-valroute'))) return toast('Seleccione Permitir Exceder y Validar Ruta en Cuadre.', 'error');
    const body = { kind, name: val('resp-name').trim(), cedula: val('resp-cedula').trim(), account: val('resp-account'), active: val('resp-status'), externalCode: val('resp-ext').trim() };
    if (people) Object.assign(body, { balanceLimit: Number(val('resp-limit')) || 0, allowExceed: val('resp-exceed'), validateRoute: val('resp-valroute'), routeId: val('resp-route') || null, custodianGroupId: val('resp-cgroup') || null });
    try {
      if (respRef) {
        await api(`/responsables/${respRef}`, { method: 'PUT', body });
        toast('Registro actualizado.', 'success');
      } else {
        const out = await api('/responsables', { method: 'POST', body });
        if (out.username) showSecrets(`Registro creado: ${body.name}`, [{ Descripción: body.name, Token: out.token, 'Usuario (app)': out.username, 'PIN (app)': out.initialPin }]);
        else toast(`Registro creado. Token: ${out.token}`, 'success');
      }
      await refresh();
      window.respBack();
    } catch (err) { toast(err.message, 'error'); }
  };
  window.respDelete = async function () {
    if (!respRef || !confirm('¿Eliminar este registro? Si ya tiene movimientos solo se desactivará.')) return;
    try {
      const out = await api(`/responsables/${respRef}`, { method: 'DELETE' });
      toast(out.deactivated ? 'Tiene movimientos: se desactivó para no perder el historial.' : 'Registro eliminado.', 'success');
      await refresh();
      window.respBack();
    } catch (err) { toast(err.message, 'error'); }
  };

  async function postMoves(moves, okMsg) {
    return act(() => api('/moves', { method: 'POST', body: { moves } }), okMsg);
  }

  window.confirmCustodioSettlement = async function (e) {
    e.preventDefault();
    const mode = val('settle-mode'); const gId = val('settle-origin-group'); const bId = val('settle-origin-banca');
    const c = db.cobradores.find((x) => x.id === val('settle-custodio-select'));
    const label = val('settle-op-type'); const transNo = val('settle-trans-no');
    const amt = parseFloat(val('settle-amount-input')) || 0;
    if (!c) return toast('Seleccione una Caja / Custodio.', 'error');
    if (amt <= 0) return toast('Ingrese un monto mayor a 0.', 'error');
    const d = window.getMasterDateObject(); d.setDate(d.getDate() - 1);
    const date = iso(d);
    let moves;
    if (mode === 'group') {
      const gb = db.bancas.filter((b) => b.groupId === gId);
      if (!gb.length) return toast('Este grupo no tiene bancas.', 'error');
      const each = Math.floor((amt / gb.length) * 100) / 100;
      moves = gb.map((b) => ({ collectorId: c.id, bancaId: b.id, label, amount: each, date, status: 'approved', note: `#${transNo}` })).filter((m) => m.amount > 0);
    } else {
      if (!bId) return;
      moves = [{ collectorId: c.id, bancaId: bId, label, amount: amt, date, status: 'approved', note: `#${transNo}` }];
    }
    const ok = await postMoves(moves, `Transacción #${transNo} procesada.`);
    if (ok) window.closeCustodioSettleModal();
  };

  window.handleRegisterCobradorMove = async function (e) {
    e.preventDefault();
    const tk = val('mov-token').replace(/\D/g, '');
    const cob = db.cobradores.find((c) => String(c.dailyToken) === tk);
    if (!cob) return toast('Token de cobrador no válido.', 'error');
    const label = val('mov-type'); const amount = parseFloat(val('mov-amount')) || 0;
    if (amount <= 0) return toast('Ingrese un monto mayor a 0.', 'error');
    await postMoves([{ collectorId: cob.id, bancaId: val('mov-banca-select') || null, label, amount, status: label === 'Gasto' ? 'pending' : 'approved' }], `Movimiento "${label}" registrado.`);
  };

  window.approveExpense = async function (id) {
    const m = db.cobradorMoves.find((x) => x.id === id);
    if (m && m.status !== 'Pendiente') return toast('Este gasto ya fue resuelto.', 'info');
    await act(() => api(`/moves/${id}/approve`, { method: 'POST' }), 'Gasto autorizado.');
  };
  window.deleteMove = async function (id) {
    if (!confirm('¿Eliminar este movimiento?')) return;
    await act(() => api(`/moves/${id}`, { method: 'DELETE' }), 'Movimiento eliminado.');
  };

  // ------------------------------------------------------------------ cosas del simulador que ya no aplican
  window.emitPosTicket = function () { toast('Las ventas se hacen desde la app Android (POS).', 'warning'); };
  window.handleSaveMasterDateTime = function (e) { if (e) e.preventDefault(); toast('La fecha y hora las controla el servidor.', 'info'); };

  // ------------------------------------------------------------------ arranque
  document.addEventListener('DOMContentLoaded', () => {
    const posBtn = document.querySelector("button[onclick=\"openSubmenuPage('pos-venta')\"]");
    if (posBtn) {
      posBtn.innerHTML = '<i class="fa-solid fa-right-from-bracket"></i> <span>Salir</span>';
      posBtn.setAttribute('onclick', '');
      posBtn.addEventListener('click', () => logout(false));
    }
    if (token) refresh(true).then(() => { if (!db.groups.length && !db.lotteries.length) { /* sesión vencida ya mostró login */ } });
    else buildLogin();
    // Actualización automática cada 30 s, sin molestar si el usuario está escribiendo.
    setInterval(() => {
      const a = document.activeElement;
      if (document.hidden || !token || (a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName))) return;
      refresh();
    }, 30000);
  });
})();
