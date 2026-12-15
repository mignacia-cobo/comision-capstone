/* Panel de la comisión CAPSTONE · versión web
   Acceso con Google, datos en Firestore y servicios del navegador (dictado, descargas).
   Este archivo no contiene datos de estudiantes: todo se lee de Firestore después de iniciar sesión. */
(function () {
  'use strict';
  const CFG = window.PANEL_CONFIG || {};
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const gate = $('#gate'), gateBody = $('#gateBody'), modal = $('#modal');
  /* 12 puestos: la comisión puede cambiar de un equipo a otro, así que cada persona que entra ocupa su propio puesto todo el día */
  const SEATS = [['doc', 'Docente de la asignatura']].concat(Array.from({ length: 12 }, (_, i) => ['c' + (i + 1), 'Comisión ' + (i + 1)]));
  let auth = null, db = null, me = null, started = false;
  const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* sin almacenamiento */ } };
  const fail = (code, userMessage) => ({ code, message: userMessage, userMessage });
  /* motores de Claude: clave de API (ENG) y puente local con Claude Code (BR) */
  const ENG = { key: '', scope: 'asks' };
  const BR = { url: CFG.puente || 'http://127.0.0.1:8765', on: lsGet('bridge') === '1', ok: false, info: null };
  /* 15-12-2026: con la clave guardada todo responde directo con ella, también lo de la docente (su plan Max trae crédito mensual de API). Sin clave: puente de la Terminal y, si no, copiar y pegar. */
  const ownEngine = () => ENG.key ? 'api' : ((BR.on && BR.ok) ? 'local' : 'manual');
  const askEngine = () => ENG.key ? 'api' : (BR.on && BR.ok ? 'local' : 'manual');
  function engClass() { const b = document.body; [...b.classList].filter(c => c.startsWith('eng-')).forEach(c => b.classList.remove(c)); if (window.PANEL) b.classList.add('eng-' + window.PANEL.engine); }
  async function ping(ms) {
    if (!BR.on) { BR.ok = false; engClass(); return false; }
    try { const c = new AbortController(), t = setTimeout(() => c.abort(), ms || 1500); const r = await fetch(BR.url + '/ping', { signal: c.signal }); clearTimeout(t); const j = await r.json(); BR.ok = !!(j && j.ok); BR.info = j; }
    catch (e) { BR.ok = false; }
    engClass(); return BR.ok;
  }

  /* ---------- pantalla de entrada ---------- */
  function gateShow(html) { gate.hidden = false; gateBody.innerHTML = html; }
  const gateBusy = t => gateShow(`<p class="gate-busy">${esc(t)}</p>`);
  function gateError(e, retry) {
    const off = e && (e.code === 'unavailable' || e.code === 'auth/network-request-failed');
    gateShow(`<p><b>${off ? 'No hay conexión con el servidor.' : 'No se pudo abrir el panel.'}</b></p><p class="hint">${esc(off ? 'Revisa tu conexión a internet y vuelve a intentarlo.' : ((e && (e.message || e.code)) || 'Error desconocido'))}</p><div class="row"><button class="btn primary" id="gRetry">Reintentar</button>${me ? '<button class="btn" id="gOut">Usar otra cuenta</button>' : ''}</div>`);
    $('#gRetry').onclick = retry || (() => location.reload());
    if ($('#gOut')) $('#gOut').onclick = signOut;
  }
  function gateSignIn(msg) {
    gateShow(`<p>Entra con tu cuenta de Google institucional para evaluar.</p>${msg ? `<div class="banner">${esc(msg)}</div>` : ''}<div class="row"><button class="btn primary" id="gIn">Entrar con Google</button></div><p class="hint">Solo pueden entrar la docente de la asignatura y los integrantes de la comisión que ella haya agregado.</p>`);
    $('#gIn').onclick = () => {
      const p = new firebase.auth.GoogleAuthProvider();
      const params = { prompt: 'select_account' };
      if (CFG.dominio) params.hd = CFG.dominio;
      p.setCustomParameters(params);
      $('#gIn').disabled = true;
      auth.signInWithPopup(p).catch(e => {
        const c = e && e.code;
        if (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request') return gateSignIn();
        if (c === 'auth/popup-blocked') return gateSignIn('El navegador bloqueó la ventana de Google. Permite las ventanas emergentes para este sitio y vuelve a intentarlo.');
        if (c === 'auth/unauthorized-domain') return gateSignIn('Este dominio no está autorizado en Firebase. En la consola de Firebase, en Authentication > Configuración > Dominios autorizados, agrega ' + location.hostname + '.');
        gateSignIn('No se pudo iniciar sesión (' + (c || 'error') + ').');
      });
    };
  }
  function signOut() { return auth.signOut().then(() => location.reload()); }

  /* ---------- carga y respaldo de datos (solo docente) ---------- */
  async function importSeed(file, onStep) {
    let j;
    try { j = JSON.parse(await file.text()); } catch (e) { throw new Error('El archivo no es un JSON válido.'); }
    if (!j || !['capstone-panel-datos', 'capstone-panel-f3', 'capstone-panel-f3b'].includes(j.format)) throw new Error('Este archivo no es un archivo de datos del panel.');
    const ops = [];
    /* expedientes de la Fase 3: se agregan al expediente de cada equipo sin tocar lo que ya tiene (informe y presentación de la Fase 2, revisiones) */
    if (j.format === 'capstone-panel-f3' || j.format === 'capstone-panel-f3b') {
      for (const [id, d] of Object.entries(j.teams || {})) ops.push(['Equipo ' + id, () => db.doc('teams/' + id).set(d, { merge: true })]);
      for (const [id, d] of Object.entries(j.dossiers || {})) if (d && d.f3) ops.push(['Expediente de Fase 3 ' + id, () => db.doc('dossiers/' + id).set({ f3: d.f3 }, { merge: true })]);
      let k = 0; for (const [label, run] of ops) { onStep && onStep(++k, ops.length, label); await run(); }
      return ops.length;
    }
    const c = j.config || {};
    if (c.rubrics) ops.push(['Rúbricas', () => db.doc('config/rubrics').set(c.rubrics)]);
    if (c.tpl_f2) ops.push(['Plantilla de planilla', () => db.doc('config/tpl_f2').set(c.tpl_f2)]);
    if (c.seats) ops.push(['Evaluadores', async () => { const d = await db.doc('config/seats').get(); if (!d.exists) await db.doc('config/seats').set(c.seats); }]);
    for (const [id, d] of Object.entries(j.teams || {})) ops.push(['Equipo ' + id, () => db.doc('teams/' + id).set(d, { merge: true })]);
    for (const [id, d] of Object.entries(j.dossiers || {})) ops.push(['Expediente ' + id, () => db.doc('dossiers/' + id).set(d)]);
    for (const col of ['evals', 'notes', 'saved']) for (const [id, d] of Object.entries(j[col] || {})) ops.push([col + ' ' + id, () => db.doc(col + '/' + id).set(d)]);
    let i = 0;
    for (const [label, run] of ops) { onStep && onStep(++i, ops.length, label); await run(); }
    return ops.length;
  }
  async function exportBackup() {
    const out = { format: 'capstone-panel-datos', tipo: 'respaldo', generado: new Date().toISOString() };
    for (const col of ['teams', 'evals', 'notes', 'saved', 'access']) {
      const sn = await db.collection(col).get(); out[col] = {}; sn.docs.forEach(d => { out[col][d.id] = d.data(); });
    }
    const s = await db.doc('config/seats').get(); out.config = { seats: s.exists ? s.data() : null };
    const day = new Date().toISOString().slice(0, 10);
    await downloads.save({ filename: `respaldo-panel-capstone-${day}.json`, data: JSON.stringify(out, null, 1) });
  }
  function gateSetup() {
    gateShow(`<p><b>El panel todavía no tiene datos.</b></p><p>Elige el archivo de datos del panel (<code>datos-panel-capstone.json</code>) para cargar los equipos, los expedientes y las rúbricas. Se guardan en tu proyecto de Firebase, no en el sitio público.</p><div class="row"><input type="file" id="gSeed" accept=".json,application/json"></div><p class="hint" id="gProg"></p><div class="row"><button class="btn" id="gOut">Usar otra cuenta</button></div>`);
    $('#gOut').onclick = signOut;
    $('#gSeed').onchange = async ev => {
      const f = ev.target.files[0]; if (!f) return;
      ev.target.disabled = true;
      try { await importSeed(f, (i, n, l) => { $('#gProg').textContent = `Cargando ${i} de ${n}: ${l}`; }); enter(me); }
      catch (e) { $('#gProg').textContent = 'No se pudo cargar: ' + (e.message || e.code); ev.target.disabled = false; }
    };
  }

  /* ---------- entrada: quién es y qué puede hacer ---------- */
  async function enter(user) {
    me = user;
    const email = String(user.email || '').toLowerCase();
    gateBusy('Comprobando tu acceso…');
    let owner = false, seat = null, seatNm = '';
    try { await db.doc('private/owner').get(); owner = true; }
    catch (e) { if (e.code !== 'permission-denied') return gateError(e, () => enter(user)); }
    if (!owner) {
      try { const d = await db.doc('access/' + email).get(); if (d.exists) { seat = d.data().seat || null; seatNm = String(d.data().name || ''); } }
      catch (e) { if (e.code !== 'permission-denied') return gateError(e, () => enter(user)); }
    }
    if (!owner && !seat) {
      return gateJoin(user, email);
    }
    let rub, tpl;
    try { [rub, tpl] = await Promise.all([db.doc('config/rubrics').get(), db.doc('config/tpl_f2').get()]); }
    catch (e) { return gateError(e, () => enter(user)); }
    if (!rub.exists) {
      if (owner) return gateSetup();
      gateShow(`<p><b>El panel todavía no tiene datos cargados.</b></p><p class="hint">Vuelve a entrar cuando la docente de la asignatura los haya cargado.</p><div class="row"><button class="btn" id="gOut">Salir</button></div>`);
      $('#gOut').onclick = signOut; return;
    }
    let RUB, LVIDX;
    try { RUB = JSON.parse(rub.data().json); LVIDX = JSON.parse(rub.data().lvidx); }
    catch (e) { return gateError({ message: 'Las rúbricas guardadas no se pueden leer. Vuelve a cargar el archivo de datos.' }); }
    ENG.key = ''; ENG.scope = 'asks';
    if (owner) { try { const c = await db.doc('private/claude').get(); if (c.exists && c.data().key) { ENG.key = String(c.data().key); ENG.scope = c.data().scope === 'all' ? 'all' : 'asks'; } } catch (e) { /* sin clave */ } }
    /* motor de lo propio: 'api' (clave para todo), 'local' (Claude Code de este computador), 'mixed' (clave solo para la comisión; lo propio por copiar y pegar) o 'manual' */
    window.PANEL = {
      mode: 'web', owner, seat: owner ? 'doc' : seat, email, name: (!owner && seatNm) || user.displayName || email, tab: Math.random().toString(36).slice(2, 10),
      get engine() { if (!owner) return 'none'; const o = ownEngine(); return o === 'manual' && ENG.key ? 'mixed' : o; },
      get askEngine() { return owner ? askEngine() : 'manual'; },
      get hint() { return ''; }
    };
    if (owner && BR.on) ping(1500);
    if (owner) watchAccess();
    window.PANEL_DATA = { RUB, LVIDX, TPL_F2: tpl.exists ? tpl.data().b64 : '' };
    const services = { db, user: userSvc(user, owner), sample: owner ? pickSample() : null, dictation: makeDictation(), recorder: makeRecorder(), downloads };
    window.claude = { use: n => Promise.resolve(services[n] || null) };
    if (started) return; started = true;
    const s = document.createElement('script'); s.src = 'app.js?v=20261215z';
    s.onload = () => { gate.hidden = true; $('#app').hidden = false; document.body.classList.add('web', owner ? 'is-owner' : 'is-member'); engClass(); topButton(); const jn = lsGet('joinNote'); if (jn) { lsSet('joinNote', ''); const sy = $('#sync'); if (sy) sy.textContent = jn; } };
    s.onerror = () => gateError({ message: 'No se pudo cargar app.js.' });
    document.body.appendChild(s);
  }

  /* ---------- ingreso de la comisión con código de invitación ----------
     Quien no está en la lista puede entrar con el código que entrega la docente: elige su puesto, escribe su nombre
     y queda registrado con su cuenta de Google. Las reglas de Firestore validan el código y que el puesto esté libre. */
  const CSEATS = SEATS.filter(x => x[0] !== 'doc');
  function gateJoin(user, email, msg, keep) {
    const k = keep || {};
    gateShow(`<p><b>Ingreso de la comisión evaluadora</b></p><p class="hint">Entraste como ${esc(email)}. Para evaluar, escribe el código que te entregó la docente de la asignatura, tu nombre y el puesto que te indicaron.</p>
      ${msg ? `<div class="banner">${esc(msg)}</div>` : ''}
      <label class="field gate-f">Código de invitación <input type="text" id="jCode" autocomplete="off" autocapitalize="characters" spellcheck="false" value="${esc(k.code || '')}"></label>
      <label class="field gate-f">Tu nombre <input type="text" id="jName" maxlength="80" value="${esc(k.name != null ? k.name : (user.displayName || ''))}"></label>
      <label class="field gate-f">Tu rol <select id="jSeat">${CSEATS.map(([id, label]) => `<option value="${id}" ${k.seat === id ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <div class="row"><button class="btn primary" id="jGo">Entrar a evaluar</button><button class="btn" id="gOut">Usar otra cuenta</button></div>
      <p class="hint">Si la docente ya agregó tu correo y aun así ves esta pantalla, revisa que hayas entrado con esa misma cuenta.</p>`);
    $('#gOut').onclick = signOut;
    let seatT = null;
    const seatOpts = async () => {
      const c = $('#jCode') ? $('#jCode').value.trim().toUpperCase() : ''; if (c.length < 6) return;
      let tk = null; try { const d = await db.doc('invites/' + c).get(); if (d.exists) tk = d.data().taken || []; } catch (e) { /* sin permiso para ver los puestos: se ofrecen todos */ }
      const sel = $('#jSeat'); if (!sel || !tk || !$('#jCode') || $('#jCode').value.trim().toUpperCase() !== c) return;
      const free = CSEATS.filter(x => !tk.includes(x[0])), cur = sel.value;
      if (!free.length) { sel.innerHTML = '<option value="">No quedan puestos libres</option>'; sel.disabled = true; $('#jGo').disabled = true; return; }
      sel.disabled = false; $('#jGo').disabled = false;
      sel.innerHTML = free.map(([id, label]) => `<option value="${id}" ${cur === id ? 'selected' : ''}>${label}</option>`).join('');
    };
    $('#jCode').addEventListener('input', () => { clearTimeout(seatT); seatT = setTimeout(seatOpts, 350); });
    seatOpts();
    $('#jGo').onclick = async () => {
      const code = $('#jCode').value.trim().toUpperCase(), name = $('#jName').value.trim().replace(/\s+/g, ' '), pick = $('#jSeat').value;
      const again = m => gateJoin(user, email, m, { code, name, seat: pick });
      if (code.length < 6) return again('Escribe el código de invitación completo.');
      if (name.length < 2) return again('Escribe tu nombre.');
      gateBusy('Registrando tu acceso…');
      if (!pick) return again('No quedan puestos libres. Avisa a la docente.');
      const order = [pick].concat(CSEATS.map(x => x[0]).filter(x => x !== pick));
      for (const seat of order) {
        try {
          const b = db.batch();
          b.set(db.doc('claims/' + seat), { mail: email, code, at: Date.now() });
          b.set(db.doc('access/' + email), { seat, name, code, self: true, at: Date.now() });
          await b.commit();
          if (seat !== pick) lsSet('joinNote', 'El puesto que elegiste ya estaba ocupado: quedaste como ' + (CSEATS.find(x => x[0] === seat) || [])[1] + '.');
          return enter(user);
        } catch (e) {
          if (e.code !== 'permission-denied') return gateError(e, () => gateJoin(user, email, '', { code, name, seat: pick }));
        }
      }
      again('No se pudo registrar tu acceso. Revisa el código con la docente; si el código está bien, puede que los cuatro puestos de la comisión ya estén ocupados.');
    };
  }
  /* la docente mantiene al día los nombres de quienes entraron con código */
  let accessUnsub = null;
  /* puestos de la comisión ya ocupados: quedan anotados en el código de invitación para no ofrecerlos al ingresar */
  const takenOf = docs => [...new Set(docs.map(d => d && d.seat).filter(x => CSEATS.some(c => c[0] === x)))].sort();
  async function syncTaken(docs) {
    try {
      const tk = takenOf(docs), inv = await db.collection('invites').get();
      for (const d of inv.docs) if (JSON.stringify((d.data().taken || []).slice().sort()) !== JSON.stringify(tk)) await d.ref.set({ taken: tk }, { merge: true });
    } catch (e) { /* se reintenta con el próximo cambio */ }
  }
  function watchAccess() {
    if (accessUnsub) return;
    try {
      accessUnsub = db.collection('access').onSnapshot(async sn => {
        syncTaken(sn.docs.map(d => d.data()));
        const self = sn.docs.map(d => d.data()).filter(d => d.self && d.seat && d.name); if (!self.length) return;
        try {
          const cur = await db.doc('config/seats').get();
          const seats = (cur.exists && cur.data().seats) || SEATS.map(([id]) => ({ id, name: '' }));
          let ch = false;
          self.forEach(a => { let x = seats.find(q => q.id === a.seat); if (!x) { x = { id: a.seat, name: '' }; seats.push(x); } if (x.name !== a.name) { x.name = a.name; ch = true; } });
          if (ch) await db.doc('config/seats').set({ seats });
        } catch (e) { /* se reintenta con el próximo cambio */ }
      }, () => {});
    } catch (e) { /* sin permiso: no es la docente */ }
  }
  const userSvc = (u, owner) => ({ can: async () => true, isOwner: async () => owner, canEdit: async () => owner, id: async () => u.uid, me: async () => ({ id: u.uid, name: u.displayName || '' }) });

  /* ---------- ventana modal ---------- */
  let onClose = null;
  function openModal(html, closer) { if (onClose) { const f = onClose; onClose = null; f(); } modal.innerHTML = `<div class="modal-card card pad stack" role="dialog" aria-modal="true">${html}</div>`; modal.hidden = false; onClose = closer || null; }
  function closeModal(silent) { modal.hidden = true; modal.innerHTML = ''; const f = onClose; onClose = null; if (f && !silent) f(); }
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !modal.hidden) closeModal(); });
  modal.addEventListener('mousedown', e => { if (e.target === modal && !modal.querySelector('#manualAnswer')) closeModal(); });

  /* ---------- administración (docente) y cuenta ---------- */
  function topButton() {
    const b = document.createElement('button'); b.className = 'btn sm'; b.id = 'webAcct';
    b.textContent = window.PANEL.owner ? 'Comisión y datos' : String(window.PANEL.name).split(' ')[0];
    b.title = window.PANEL.email;
    b.onclick = () => window.PANEL.owner ? adminModal() : accountModal();
    $('.top-in').appendChild(b);
  }
  document.addEventListener('click', e => { const b = e.target.closest('[data-web]'); if (b && b.dataset.web === 'admin' && window.PANEL && window.PANEL.owner) adminModal(); });
  function accountModal() {
    openModal(`<h2>Tu cuenta</h2><p>Entraste como <b>${esc(window.PANEL.name)}</b> (${esc(window.PANEL.email)}).</p><div class="row"><button class="btn" id="mOut">Cerrar sesión</button><button class="btn primary" id="mX">Volver al panel</button></div>`);
    $('#mOut').onclick = signOut; $('#mX').onclick = () => closeModal();
  }
  async function adminModal() {
    openModal(`<h2>Comisión y datos</h2><p class="hint">Cargando…</p>`);
    let seats = [], acc = {}, accNm = {}, inv = [], invOk = true;
    try {
      const [s, a] = await Promise.all([db.doc('config/seats').get(), db.collection('access').get()]);
      seats = (s.exists && s.data().seats) || []; a.docs.forEach(d => { acc[d.data().seat] = d.id; if (d.data().self && d.data().name) accNm[d.data().seat] = d.data().name; });
      try { inv = (await db.collection('invites').get()).docs.map(d => d.id); } catch (e) { invOk = false; }
    } catch (e) { openModal(`<h2>Comisión y datos</h2><div class="banner">No se pudo leer la configuración (${esc(e.code || e.message)}).</div><div class="row"><button class="btn" id="mX">Cerrar</button></div>`); $('#mX').onclick = () => closeModal(); return; }
    const nm = id => (seats.find(x => x.id === id) || {}).name || accNm[id] || '';
    openModal(`<h2>Comisión y datos</h2>
      <div class="stack" style="gap:8px"><b>Quién evalúa la Fase 3</b>
        <span class="hint">Cada integrante de la comisión entra con su cuenta de Google y queda fijo en su puesto. La Fase 2 no tiene comisión: solo la ves tú.</span>
        ${SEATS.filter(([id], i) => i < 5 || nm(id)).map(([id, label]) => `<div class="acc-row" data-seat="${id}"><span>${label}</span><input type="text" data-k="name" value="${esc(nm(id))}" placeholder="Nombre" aria-label="Nombre de ${label}">${id === 'doc' ? `<span class="hint">${esc(window.PANEL.email)}</span>` : `<input type="text" inputmode="email" autocapitalize="off" spellcheck="false" data-k="mail" value="${esc(acc[id] || '')}" placeholder="correo@duoc.cl" aria-label="Correo de ${label}">`}</div>`).join('')}
        <div class="row"><button class="btn primary" id="mSave">Guardar evaluadores</button><span class="hint" id="mMsg" aria-live="polite"></span></div></div>
      <div class="stack" style="gap:8px"><b>Ingreso de la comisión con código</b>
        <span class="hint">${invOk ? 'Con un código, cada integrante entra con su cuenta de Google, elige su puesto y escribe su nombre, sin que tengas que anotar su correo. Entrégalo solo a la comisión y desactívalo al terminar: quien lo tenga puede ver el panel de la Fase 3.' : 'Todavía no está habilitado: faltan las reglas nuevas de Firestore. Mientras tanto, agrega arriba el correo de cada integrante.'}</span>
        ${invOk ? `<div class="row"><input type="text" id="mInv" value="${esc(inv[0] || '')}" placeholder="Sin código activo" autocomplete="off" spellcheck="false" aria-label="Código de invitación" style="flex:0 1 170px;text-transform:uppercase;letter-spacing:.08em"><button class="btn sm" id="mInvGen">Generar</button><button class="btn" id="mInvSave">Activar código</button>${inv.length ? '<button class="btn ghost" id="mInvOff">Desactivar</button>' : ''}</div>
        <span class="hint" id="mInvMsg" aria-live="polite">${inv.length ? 'Código activo. Dirección del panel: ' + esc(location.origin + location.pathname) : 'No hay código activo: solo entran los correos de la lista.'}</span>` : ''}</div>
      <div class="stack" style="gap:8px"><b>Datos del panel</b>
        <label class="field" style="flex-wrap:wrap">Cargar o actualizar equipos y expedientes <input type="file" id="mSeed" accept=".json,application/json"></label>
        <span class="hint" id="mProg">Usa el archivo de datos del panel. No borra evaluaciones, apuntes ni horarios.</span>
        <div class="row"><button class="btn" id="mBackup">Descargar respaldo de las evaluaciones</button></div></div>
      <div class="stack" style="gap:8px"><b>Sin clave: tus consultas por la Terminal de este computador</b>
        <span class="hint">Tus consultas (briefing, preguntas, niveles, feedback) se responden aquí mismo con tu sesión, sin copiar y pegar. Solo se usa si no hay una clave guardada. Abre la Terminal, ejecuta <code>node ~/Desktop/comision-capstine/puente-claude.js</code> y déjala abierta mientras evalúas. La primera vez, Chrome puede pedirte permiso para que esta página se conecte con tu computador.</span>
        <label class="field"><input type="checkbox" id="mBridge" ${BR.on ? 'checked' : ''}> Responder mis consultas por la Terminal</label>
        <div class="row"><button class="btn sm" id="mBridgeTest">Probar conexión</button><span class="hint" id="mBridgeMsg" aria-live="polite">${BR.on ? (BR.ok ? 'Conectado' + (BR.info && BR.info.claude ? ': ' + esc(BR.info.claude) : '') : 'No se detecta el puente.') : 'Desactivado.'}</span></div></div>
      <div class="stack" style="gap:8px"><b>Clave de la API para la comisión</b>
        <span class="hint">${!ENG.key ? 'Con una clave de la API de Anthropic (se crea en console.anthropic.com y se paga por uso: centavos por consulta) las consultas de la comisión se responden solas apenas llegan. La clave se guarda en tu proyecto de Firebase y solo tú puedes leerla.' : 'Activa: la clave responde directo tus consultas y las de la comisión, sin copiar y pegar.'}</span>
        <label class="field" hidden><input type="radio" name="mScope" value="asks" ${ENG.scope !== 'all' ? 'checked' : ''}> Usar la clave solo para las consultas de la comisión</label>
        <label class="field" hidden><input type="radio" name="mScope" value="all" ${ENG.scope === 'all' ? 'checked' : ''}> Usar la clave para todo</label>
        <div class="row"><input type="password" id="mKey" placeholder="sk-ant-…" autocomplete="off" aria-label="Clave de la API de Anthropic" style="flex:1 1 220px"><button class="btn" id="mKeySave">Guardar</button>${ENG.key ? '<button class="btn ghost" id="mKeyDel">Quitar clave</button>' : ''}</div>
        <span class="hint" id="mKeyMsg" aria-live="polite"></span></div>
      <div class="row" style="justify-content:space-between"><span class="hint">${esc(window.PANEL.email)}</span><span class="row"><button class="btn" id="mOut">Cerrar sesión</button><button class="btn" id="mX">Volver al panel</button></span></div>`);
    $('#mX').onclick = () => closeModal(); $('#mOut').onclick = signOut;
    if ($('#mInvSave')) {
      const im = $('#mInvMsg');
      const wipe = async () => { const c = await db.collection('invites').get(); for (const d of c.docs) await d.ref.delete(); };
      $('#mInvGen').onclick = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const r = new Uint32Array(8); crypto.getRandomValues(r); $('#mInv').value = [...r].map(n => A[n % A.length]).join(''); im.textContent = 'Presiona "Activar código" para que empiece a funcionar.'; };
      $('#mInvSave').onclick = async () => {
        const c = $('#mInv').value.trim().toUpperCase();
        if (!/^[A-Z0-9]{6,20}$/.test(c)) { im.textContent = 'El código debe tener entre 6 y 20 letras o números, sin espacios.'; return; }
        try { await wipe(); let tk = []; try { tk = takenOf((await db.collection('access').get()).docs.map(d => d.data())); } catch (e) { /* sin lista */ } await db.doc('invites/' + c).set({ at: Date.now(), taken: tk }); $('#mInv').value = c; im.textContent = 'Código activo: ' + c + '. Entrégalo a la comisión junto con la dirección ' + location.origin + location.pathname; }
        catch (e) { im.textContent = 'No se pudo activar (' + (e.code || e.message) + ').'; }
      };
      if ($('#mInvOff')) $('#mInvOff').onclick = async () => { try { await wipe(); $('#mInv').value = ''; im.textContent = 'Código desactivado. Quienes ya entraron siguen en la lista hasta que borres su correo.'; } catch (e) { im.textContent = 'No se pudo desactivar (' + (e.code || e.message) + ').'; } };
    }
    const brMsg = () => { $('#mBridgeMsg').textContent = BR.on ? (BR.ok ? 'Conectado' + (BR.info && BR.info.claude ? ': ' + BR.info.claude : '') + '.' : 'No se detecta el puente. Revisa que esté abierto en la Terminal.') : 'Desactivado.'; };
    $('#mBridge').onchange = async ev => { BR.on = ev.target.checked; lsSet('bridge', BR.on ? '1' : '0'); $('#mBridgeMsg').textContent = BR.on ? 'Buscando el puente…' : 'Desactivado.'; await ping(2500); brMsg(); };
    $('#mBridgeTest').onclick = async () => { if (!BR.on) { $('#mBridgeMsg').textContent = 'Marca primero la casilla.'; return; } $('#mBridgeMsg').textContent = 'Buscando el puente…'; await ping(2500); brMsg(); };
    $('#mKeySave').onclick = async () => {
      const k = $('#mKey').value.trim(), m = $('#mKeyMsg'), sc = (modal.querySelector('[name="mScope"]:checked') || {}).value === 'all' ? 'all' : 'asks';
      const has = !!ENG.key;
      if (!k && !has) { m.textContent = 'Pega primero la clave.'; return; }
      if (k && !/^sk-ant-[\w-]{20,}$/.test(k)) { m.textContent = 'Esa no parece una clave de la API de Anthropic (empiezan con sk-ant-).'; return; }
      try { await db.doc('private/claude').set(k ? { key: k, scope: sc, at: Date.now() } : { scope: sc }, { merge: true }); m.textContent = 'Guardado. Recargando…'; setTimeout(() => location.reload(), 600); }
      catch (e) { m.textContent = 'No se pudo guardar (' + (e.code || e.message) + ').'; }
    };
    if ($('#mKeyDel')) $('#mKeyDel').onclick = async () => { try { await db.doc('private/claude').delete(); location.reload(); } catch (e) { $('#mKeyMsg').textContent = 'No se pudo quitar (' + (e.code || e.message) + ').'; } };
    $('#mSave').onclick = async () => {
      const msg = $('#mMsg'), rows = [...modal.querySelectorAll('.acc-row')];
      const newSeats = [], want = new Map();
      for (const r of rows) {
        const id = r.dataset.seat, name = $('[data-k="name"]', r).value.trim(), mi = $('[data-k="mail"]', r);
        newSeats.push({ id, name });
        if (!mi) continue;
        const mail = mi.value.trim().toLowerCase(); if (!mail) continue;
        if (!/^[^\s@\/]+@[^\s@\/]+\.[^\s@\/]+$/.test(mail)) { msg.textContent = `El correo "${mail}" no es válido.`; mi.focus(); return; }
        if (mail === window.PANEL.email) { msg.textContent = 'Tu propio correo ya tiene acceso como docente.'; mi.focus(); return; }
        if (want.has(mail)) { msg.textContent = `El correo ${mail} está repetido.`; mi.focus(); return; }
        want.set(mail, { seat: id, name });
      }
      $('#mSave').disabled = true; msg.textContent = 'Guardando…';
      try {
        await db.doc('config/seats').set({ seats: newSeats });
        const cur = await db.collection('access').get();
        for (const d of cur.docs) if (!want.has(d.id)) await db.doc('access/' + d.id).delete();
        for (const [mail, v] of want) await db.doc('access/' + mail).set(v);
        /* puestos ocupados: así nadie que entre con código toma un puesto que ya asignaste */
        try { const bySeat = {}; want.forEach((v, mail) => { bySeat[v.seat] = mail; }); for (const [id] of CSEATS) { if (bySeat[id]) await db.doc('claims/' + id).set({ mail: bySeat[id], at: Date.now() }); else await db.doc('claims/' + id).delete(); } } catch (e) { /* reglas nuevas aún sin publicar */ }
        msg.textContent = want.size ? `Guardado. ${want.size} ${want.size === 1 ? 'persona puede' : 'personas pueden'} entrar además de ti.` : 'Guardado. Nadie más tiene acceso por ahora.';
      } catch (e) { msg.textContent = 'No se pudo guardar (' + (e.code || e.message) + ').'; }
      $('#mSave').disabled = false;
    };
    $('#mSeed').onchange = async ev => {
      const f = ev.target.files[0]; if (!f) return; const p = $('#mProg'); ev.target.disabled = true;
      try { const n = await importSeed(f, (i, t, l) => { p.textContent = `Cargando ${i} de ${t}: ${l}`; }); p.textContent = `Listo: ${n} documentos actualizados. Si cambiaron las rúbricas, recarga la página.`; }
      catch (e) { p.textContent = 'No se pudo cargar: ' + (e.message || e.code); }
      ev.target.disabled = false; ev.target.value = '';
    };
    $('#mBackup').onclick = async ev => { ev.target.disabled = true; try { await exportBackup(); } catch (e) { $('#mProg').textContent = 'No se pudo generar el respaldo (' + (e.code || e.message) + ').'; } ev.target.disabled = false; };
  }

  /* ---------- consultas a Claude: las ejecuta la docente en su propia sesión ---------- */
  function turnsText(input) {
    if (typeof input === 'string') return input;
    const t = input.slice(); const head = t.shift().content;
    if (t.length && t[0].role === 'assistant') t.shift();
    return head + '\n\n# CONVERSACIÓN\n' + t.map(m => (m.role === 'user' ? 'Docente: ' : 'Claude: ') + m.content).join('\n\n') + '\n\nResponde la última consulta de la docente.';
  }
  function parseLoose(text) {
    let s = String(text).trim().replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
    try { return JSON.parse(s); } catch (e) { /* busca el bloque JSON dentro del texto */ }
    const a = s.search(/[\[{]/); if (a < 0) throw new Error('sin JSON');
    const close = s[a] === '[' ? ']' : '}'; const b = s.lastIndexOf(close); if (b <= a) throw new Error('sin JSON');
    return JSON.parse(s.slice(a, b + 1));
  }
  function manualSample() {
    const mk = json => (input, opts) => new Promise((resolve, reject) => {
      const prompt = turnsText(input); let done = false;
      const cancel = () => { if (done) return; done = true; reject({ code: 'cancelled', message: 'Consulta cancelada' }); };
      openModal(`<h2>Consulta para Claude</h2>
        <ol class="steps">
          <li><b>Copia la consulta.</b> Incluye el expediente del equipo, los apuntes de todos los evaluadores y la tarea (${prompt.length.toLocaleString('es-CL')} caracteres).
            <div class="row"><button class="btn primary" id="manualCopy">Copiar consulta</button><a class="btn" href="https://claude.ai/new" target="_blank" rel="noopener">Abrir Claude ↗</a></div>
            <details><summary>Ver la consulta</summary><textarea id="manualPrompt" readonly rows="8"></textarea></details></li>
          <li><b>Pégala en tu sesión de Claude</b> y espera la respuesta.</li>
          <li><b>Pega aquí la respuesta${json ? ' completa, tal como la entrega Claude' : ''}.</b>
            <textarea id="manualAnswer" rows="7" placeholder="Respuesta de Claude"></textarea></li>
        </ol>
        <div class="banner" id="manualErr" hidden></div>
        <div class="row" style="justify-content:flex-end"><button class="btn" id="manualCancel">Cancelar</button><button class="btn primary" id="manualUse">Usar respuesta</button></div>`, cancel);
      $('#manualPrompt').value = prompt;
      const err = t => { const e = $('#manualErr'); e.textContent = t; e.hidden = !t; };
      $('#manualCopy').onclick = async ev => {
        try { await navigator.clipboard.writeText(prompt); ev.target.textContent = 'Copiada'; }
        catch (e) { const d = modal.querySelector('details'); d.open = true; const p = $('#manualPrompt'); p.focus(); p.select(); err('El navegador no permitió copiar. El texto quedó seleccionado: cópialo con Ctrl+C.'); }
      };
      $('#manualCancel').onclick = () => closeModal();
      $('#manualUse').onclick = () => {
        const text = $('#manualAnswer').value.trim();
        if (!text) return err('Pega primero la respuesta de Claude.');
        let val;
        if (json) { try { val = parseLoose(text); } catch (e) { return err('La respuesta no trae los datos completos. Copia el mensaje entero de la respuesta (con el botón de copiar del mensaje) y pégalo de nuevo.'); } }
        else val = { text, truncated: false };
        done = true; closeModal(true); resolve(val);
      };
      if (opts && opts.signal) opts.signal.addEventListener('abort', () => { if (!done) closeModal(); });
      $('#manualCopy').focus();
      navigator.clipboard && navigator.clipboard.writeText(prompt).then(() => { const b = $('#manualCopy'); if (b) b.textContent = 'Copiada: pégala en Claude'; }).catch(() => { });
      const onFocus = async () => {
        const ta = $('#manualAnswer'); if (done || !ta) { window.removeEventListener('focus', onFocus); return; }
        if (ta.value.trim()) return;
        try { const t = (await navigator.clipboard.readText()).trim(); if (t && t !== prompt.trim() && $('#manualAnswer') && !$('#manualAnswer').value.trim()) { $('#manualAnswer').value = t; err(''); $('#manualUse').focus(); } } catch (e) { /* sin permiso para leer el portapapeles: se pega a mano */ }
      };
      window.addEventListener('focus', onFocus);
    });
    const s = mk(false); s.json = mk(true); s.limits = async () => ({}); return s;
  }

  function pickSample() {
    const man = manualSample(), api = ENG.key ? apiSample(ENG.key) : null, loc = localSample();
    const choose = async o => {
      if (api) return api;
      if (BR.on) { if (!BR.ok) await ping(900); if (BR.ok) return loc; }
      return man;
    };
    const s = async (i, o) => (await choose(o))(i, o); s.json = async (i, o) => (await choose(o)).json(i, o); s.limits = async () => ({}); return s;
  }
  /* Claude Code de este computador, por el puente local: una consulta, una respuesta en vivo */
  function localSample() {
    async function run(input, opts, json) {
      opts = opts || {}; const prompt = turnsText(input); let r;
      try { r = await fetch(BR.url + '/ask', { method: 'POST', signal: opts.signal, headers: { 'content-type': 'application/json', 'x-panel': '1' }, body: JSON.stringify({ prompt }) }); }
      catch (e) { if (e && e.name === 'AbortError') throw { code: 'cancelled', message: 'cancelada' }; BR.ok = false; engClass(); throw fail('bridge', 'No se pudo conectar con Claude Code en este computador. Revisa que el puente siga abierto en la Terminal.'); }
      if (!r.ok) { let m = ''; try { m = (await r.json()).error || ''; } catch (e) { /* sin detalle */ } throw fail('bridge', 'El puente no aceptó la consulta (' + r.status + (m ? ': ' + m : '') + ').'); }
      const reader = r.body.getReader(), dec = new TextDecoder(); let buf = '', text = '', end = null;
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true }); let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
            let ev; try { ev = JSON.parse(line); } catch (e) { continue; }
            if (ev.t === 'd') { text += ev.x; if (opts.onText) opts.onText({ text, delta: ev.x }); }
            else if (ev.t === 'end') end = ev;
            else if (ev.t === 'err') throw Object.assign(fail('bridge', 'Claude Code no respondió: ' + ev.message), { text });
          }
        }
      } catch (e) { if (e && e.name === 'AbortError') throw { code: 'cancelled', message: 'cancelada', text }; if (e && e.code) throw e; throw Object.assign(fail('bridge', 'Se cortó la conexión con el puente.'), { text }); }
      if (!end) throw Object.assign(fail('bridge', 'El puente cerró la conexión antes de terminar.'), { text });
      const out = end.text || text;
      if (!json) return { text: out, truncated: !!end.truncated };
      try { return parseLoose(out); } catch (e) { throw { code: 'invalid_json', message: 'respuesta incompleta' }; }
    }
    const s = (i, o) => run(i, o, false); s.json = (i, o) => run(i, o, true); return s;
  }
  function apiSample(key) {
    const MODELS = { quick: 'claude-haiku-5-5', default: 'claude-sonnet-5-5', complex: 'claude-opus-5-5' };
    const NOTHINK = {}; /* por modelo: false si no acepta responder sin razonamiento previo */
    async function run(input, opts, json) {
      opts = opts || {};
      const turns = typeof input === 'string' ? [{ role: 'user', content: input }] : input.map(t => ({ role: t.role, content: t.content }));
      const first = turns[0].content, cut = turns.length === 1 ? first.lastIndexOf('\n\n# TAREA') : -1;
      /* el expediente va primero y se marca para caché: las consultas siguientes sobre el mismo equipo cuestan menos */
      turns[0] = { role: 'user', content: cut > 0 ? [{ type: 'text', text: first.slice(0, cut), cache_control: { type: 'ephemeral' } }, { type: 'text', text: first.slice(cut + 2) }] : [{ type: 'text', text: first, cache_control: { type: 'ephemeral' } }] };
      /* Los modelos actuales piensan antes de responder y ese razonamiento cuenta dentro de max_tokens: con el límite anterior (8000)
         la sugerencia de niveles se cortaba antes de entregar el JSON. Se sube el límite y se pide responder sin razonamiento previo,
         que además es más rápido en vivo; si el modelo no acepta esa opción (400), se reintenta sin ella. */
      const call = think => fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: opts.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        body: JSON.stringify(Object.assign({ model: MODELS[opts.modelTier] || MODELS.default, max_tokens: json ? 32000 : 16000, stream: true, messages: turns }, think ? { thinking: think } : {}))
      });
      let r;
      try {
        const mdl = MODELS[opts.modelTier] || MODELS.default;
        r = await call(NOTHINK[mdl] === false ? null : { type: 'between_tools' });
        if (r.status === 400 && NOTHINK[mdl] !== false) { NOTHINK[mdl] = false; r = await call(null); }
      } catch (e) { throw e && e.name === 'AbortError' ? { code: 'cancelled', message: 'cancelada' } : fail('network', 'No se pudo conectar con Claude. Revisa tu conexión.'); }
      if (!r.ok) {
        let msg = ''; try { msg = ((await r.json()).error || {}).message || ''; } catch (e) { /* sin detalle */ }
        if (r.status === 401) throw fail('api_key', 'La clave de la API no es válida. Revísala en "Comisión y datos".');
        if (r.status === 429) throw { code: 'rate_limited', message: msg };
        if (r.status === 413 || /too long|too large/i.test(msg)) throw { code: 'prompt_too_large', message: msg };
        if (/credit balance/i.test(msg)) throw fail('credit', 'La cuenta de la API no tiene saldo. Agrégalo en console.anthropic.com.');
        throw fail('api', 'Claude no pudo responder (' + r.status + (msg ? ': ' + msg.slice(0, 140) : '') + ').');
      }
      const reader = r.body.getReader(), dec = new TextDecoder(); let buf = '', text = '', truncated = false;
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            let ev; try { ev = JSON.parse(line.slice(5)); } catch (e) { continue; }
            if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { text += ev.delta.text; if (opts.onText) opts.onText({ text, delta: ev.delta.text }); }
            else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason === 'max_tokens') truncated = true;
            else if (ev.type === 'error') throw fail('api', 'Se interrumpió la respuesta' + (ev.error && ev.error.message ? ': ' + ev.error.message.slice(0, 140) : '.'));
          }
        }
      } catch (e) { if (e && e.name === 'AbortError') throw { code: 'cancelled', message: 'cancelada', text }; if (e && e.code) { e.text = text; throw e; } throw Object.assign(fail('network', 'Se cortó la conexión con Claude.'), { text }); }
      if (!json) return { text, truncated };
      try { return parseLoose(text); } catch (e) { throw { code: 'invalid_json', message: 'respuesta incompleta' }; }
    }
    const s = (i, o) => run(i, o, false); s.json = (i, o) => run(i, o, true); s.limits = async () => ({}); return s;
  }

  /* ---------- dictado con el reconocimiento de voz del navegador ----------
     Una vez que empezó a escuchar no se rinde: si el navegador lo corta (silencio, cambio de pestaña, red),
     vuelve a abrirlo solo hasta que la persona presione Detener. */
  function makeDictation() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition; if (!SR) return null;
    let rec = null, want = false, state = 'idle', live = false, begun = false, denied = false, fails = 0, lastStart = 0, lastErr = '', lang = '', retryT = null, pend = null, warned = false, got = false, ns = 0;
    const hF = [], hP = [], hS = [];
    const sub = (arr, h) => { arr.push(h); return () => { const i = arr.indexOf(h); if (i >= 0) arr.splice(i, 1); }; };
    const set = (s, reason, detail) => { state = s; hS.forEach(h => h({ state: s, reason, detail })); };
    const later = ms => { clearTimeout(retryT); retryT = setTimeout(open, ms); };
    function close(reason, detail) {
      clearTimeout(retryT); want = false; live = false; set('idle', reason, detail);
      if (pend) { const p = pend; pend = null; if (begun) p.res(); else p.rej({ code: denied ? 'not_granted' : 'upstream_error', message: 'No se pudo abrir el micrófono' }); }
    }
    function open() {
      if (!want || live) return;
      const r = new SR(); rec = r;
      r.lang = lang === 'es' ? 'es-CL' : (lang || navigator.language || 'es-CL'); r.continuous = true; r.interimResults = true;
      r.onstart = () => {
        if (r !== rec) return; live = true; lastStart = Date.now();
        const back = warned; warned = false; if (!begun || state !== 'listening' || back) set('listening', begun && back ? 'resumed' : undefined);
        begun = true; if (pend) { const p = pend; pend = null; p.res(); }
      };
      r.onresult = e => {
        if (r !== rec) return; fails = 0; got = true; ns = 0; lastErr = '';
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const x = e.results[i];
          if (x.isFinal) { const t = x[0].transcript.trim(); if (t) hF.forEach(h => h({ text: ' ' + t })); } else interim += x[0].transcript;
        }
        hP.forEach(h => h({ text: interim }));
      };
      r.onerror = e => { if (r !== rec) return; if (e.error === 'not-allowed' || e.error === 'service-not-allowed') denied = true; else if (e.error === 'no-speech') ns++; else if (e.error !== 'aborted') lastErr = e.error; };
      r.onend = () => {
        if (r !== rec) return; live = false;
        hP.forEach(h => h({ text: '' }));
        if (!want) return close('stopped');
        if (denied) return close('not_granted');
        fails = (lastStart && Date.now() - lastStart > 4000) ? 0 : fails + 1;
        if (!begun && fails >= 4) return close('upstream_error', lastErr);
        /* aviso inmediato: con un error del servicio de voz, o si se abre y nunca llega voz */
        if (begun && !warned && (lastErr || fails >= 4 || (!got && ns >= 2))) { warned = true; set('listening', 'retrying', lastErr || (document.hidden ? 'hidden' : (!got && ns >= 2 ? 'no-speech' : ''))); }
        later(fails ? Math.min(5000, 500 * fails) : 0);
      };
      try { r.start(); }
      catch (e) { if (!begun) { fails++; if (fails >= 4) return close('upstream_error', String(e && e.name || e)); } later(2000); }
    }
    function start(opts) {
      return new Promise((res, rej) => {
        if (state !== 'idle') return res();
        want = true; begun = false; denied = false; warned = false; got = false; ns = 0; fails = 0; lastErr = ''; lastStart = 0; lang = (opts && opts.language) || '';
        pend = { res, rej }; set('starting'); open();
      });
    }
    function stop() {
      return new Promise(res => {
        if (state === 'idle') return res();
        want = false; clearTimeout(retryT);
        if (!live || !rec) { close('stopped'); return res(); }
        set('finishing'); const r = rec; r.addEventListener('end', () => res(), { once: true });
        try { r.stop(); } catch (e) { close('stopped'); res(); }
      });
    }
    /* al volver a la pestaña o recuperar la red, se reabre de inmediato */
    const wake = () => { if (want && !live && !document.hidden) { fails = Math.min(fails, 3); later(150); } };
    document.addEventListener('visibilitychange', wake); window.addEventListener('focus', wake); window.addEventListener('online', wake);
    return { start, stop, active: () => state !== 'idle', onFinal: h => sub(hF, h), onPartial: h => sub(hP, h), onState: h => sub(hS, h) };
  }

  /* ---------- grabación del audio en este computador ----------
     Sigue grabando aunque la pestaña quede en segundo plano. El archivo no se sube a ninguna parte: se descarga al detener. */
  function makeRecorder() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) return null;
    let mr = null, stream = null, chunks = [], t0 = 0, label = '', done = null, last = null;
    const hS = [];
    const emit = (state, extra) => hS.forEach(h => h(Object.assign({ state }, extra || {})));
    const stamp = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    function download(o) { const a = document.createElement('a'); a.href = o.url; a.download = o.filename; document.body.appendChild(a); a.click(); a.remove(); }
    function finish() {
      const type = (mr && mr.mimeType) || 'audio/webm'; const blob = new Blob(chunks, { type }); chunks = [];
      try { stream && stream.getTracks().forEach(t => t.stop()); } catch (e) { /* ya cerrado */ }
      const secs = Math.round((Date.now() - t0) / 1000);
      if (last && last.url) { try { URL.revokeObjectURL(last.url); } catch (e) { /* nada */ } }
      last = blob.size ? { url: URL.createObjectURL(blob), filename: `audio_${label || 'presentacion'}_${stamp(new Date(t0))}.${/mp4/.test(type) ? 'm4a' : 'webm'}`, secs, bytes: blob.size } : null;
      mr = null; stream = null;
      if (last) download(last);
      emit('idle', { file: last });
      if (done) { const f = done; done = null; f(last); }
    }
    async function start(name) {
      if (mr) return;
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
      const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(m => MediaRecorder.isTypeSupported(m)) || '';
      mr = new MediaRecorder(stream, Object.assign({ audioBitsPerSecond: 32000 }, mime ? { mimeType: mime } : {}));
      chunks = []; t0 = Date.now(); label = String(name || '').replace(/[^\w-]+/g, '_');
      mr.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onstop = finish; mr.onerror = () => { try { mr.stop(); } catch (e) { finish(); } };
      stream.getAudioTracks().forEach(t => { t.onended = () => { if (mr && mr.state !== 'inactive') { try { mr.stop(); } catch (e) { finish(); } } }; });
      mr.start(5000); emit('recording');
    }
    function stop() { return new Promise(res => { if (!mr) return res(last); done = res; try { mr.stop(); } catch (e) { finish(); } }); }
    window.addEventListener('beforeunload', e => { if (mr) { e.preventDefault(); e.returnValue = ''; } });
    return { start, stop, active: () => !!mr, seconds: () => mr ? Math.round((Date.now() - t0) / 1000) : 0, last: () => last, again: () => { if (last) download(last); }, onState: h => { hS.push(h); } };
  }

  /* ---------- descargas ---------- */
  const downloads = {
    save: async ({ filename, data }) => {
      const blob = data instanceof Blob ? data : new Blob([data], { type: /\.csv$/i.test(filename) ? 'text/csv;charset=utf-8' : /\.json$/i.test(filename) ? 'application/json' : 'application/octet-stream' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    }
  };

  /* ---------- arranque ---------- */
  const fb = CFG.firebase || {};
  if (!fb.apiKey || /PEGA|TU_|REEMPLAZA/i.test(fb.apiKey) || !fb.projectId) {
    gateShow(`<p><b>Falta conectar el panel con Firebase.</b></p><p class="hint">Abre el archivo <code>config.js</code> y pega la configuración de tu proyecto de Firebase, como indica el archivo LEEME.</p>`);
    return;
  }
  if (!window.firebase || !firebase.auth || !firebase.firestore) { gateShow(`<p><b>No se pudieron cargar los archivos de Firebase.</b></p><p class="hint">Revisa que la carpeta <code>vendor</code> esté publicada junto a esta página.</p>`); return; }
  try {
    firebase.initializeApp(fb); auth = firebase.auth(); db = firebase.firestore();
    try { db.settings({ ignoreUndefinedProperties: true, merge: true }); } catch (e) { /* ajustes opcionales */ }
  } catch (e) { gateError(e); return; }
  gateBusy('Conectando…');
  auth.onAuthStateChanged(u => { if (started) { if (!u) location.reload(); return; } if (u) enter(u); else gateSignIn(); }, e => gateError(e));
})();
