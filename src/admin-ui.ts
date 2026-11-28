/** Returns the self-contained Sapiens Memory Inspector & Manager HTML shell. */
export function buildAdminHtml(): string {
  return `<!doctype html>
<html lang="it">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sapiens — Gestione Memoria</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f6fa; --card: #ffffff; --ink: #172033; --muted: #5a6578;
      --line: #dce3ee; --accent: #2458c6; --ok: #13734b; --warn: #b45309; --bad: #b91c1c;
      --chip: #eef2f8;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a; --card: #1e293b; --ink: #f1f5f9; --muted: #94a3b8;
        --line: #334155; --accent: #60a5fa; --ok: #34d399; --warn: #fbbf24; --bad: #f87171;
        --chip: #293548;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font: 14px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); }
    header { background: var(--card); border-bottom: 1px solid var(--line); padding: 14px 20px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
    header h1 { margin: 0; font-size: 18px; }
    main { width: 100%; padding: 18px 24px; display: grid; gap: 16px; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; }
    .card.clickable { cursor: pointer; transition: border-color .15s; }
    .card.clickable:hover { border-color: var(--accent); }
    .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
    .stat-num { font-size: 26px; font-weight: 700; margin-top: 4px; }
    .muted { color: var(--muted); font-size: 12px; }
    input, select, textarea, button {
      font: inherit; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--line);
      background: var(--bg); color: var(--ink);
    }
    button { cursor: pointer; background: var(--card); font-weight: 500; }
    button:hover:not(:disabled) { border-color: var(--accent); }
    button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    button.ok { color: var(--ok); border-color: var(--ok); }
    button.bad { color: var(--bad); border-color: var(--bad); }
    button.active-tab { background: var(--accent); color: #fff; border-color: var(--accent); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip { background: var(--chip); border: 1px solid var(--line); border-radius: 999px; padding: 2px 10px; font-size: 12px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--line); }
    .badge.confirmed { color: var(--ok); border-color: var(--ok); }
    .badge.proposed { color: var(--warn); border-color: var(--warn); }
    .badge.rejected, .badge.expired, .badge.superseded { color: var(--bad); border-color: var(--bad); }
    .memory-item { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; display: grid; gap: 8px; }
    .memory-content { font-size: 15px; white-space: pre-wrap; word-break: break-word; }
    .hidden { display: none !important; }
    dialog { border: 1px solid var(--line); border-radius: 12px; background: var(--card); color: var(--ink); max-width: 560px; width: 92%; padding: 18px; }
    dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
    .field { display: grid; gap: 4px; margin-bottom: 10px; }
    .banner { padding: 10px 14px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); font-size: 13px; }
    .banner.error { color: var(--bad); border-color: var(--bad); }
    .banner.ok { color: var(--ok); border-color: var(--ok); }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Sapiens — Memoria & Statistiche</h1>
      <div class="muted">Ispezione, approvazione e correzione memorie (token solo in sessionStorage)</div>
      <a href="/admin/jobs">Job documentali</a>
    </div>
    <form id="auth-form" class="row">
      <input id="token-input" type="password" placeholder="Bearer token (es. token admin o connettore)" size="36" autocomplete="off">
      <button type="submit" class="primary">Connetti</button>
      <button type="button" id="logout-btn" class="hidden">Disconnetti</button>
    </form>
  </header>

  <main>
    <div id="status-msg" class="banner muted">Inserisci un token con scope di lettura per visualizzare statistiche e memorie.</div>

    <section id="dashboard" class="hidden" style="display:grid; gap:16px;">
      <div class="grid-4" id="summary-cards"></div>

      <div class="grid-3">
        <div class="card"><strong>Orizzonti</strong><div id="horizon-chips" class="chips"></div></div>
        <div class="card"><strong>Tipi</strong><div id="kind-chips" class="chips"></div></div>
        <div class="card"><strong>Top Topic & Client</strong><div id="topic-chips" class="chips"></div></div>
      </div>

      <div class="card">
        <div class="row" style="justify-content:space-between; margin-bottom:10px;">
          <strong>Nuova memoria manuale</strong>
          <div class="row">
            <button type="button" id="expire-btn">Marca scadute</button>
            <button type="button" id="export-btn">Esporta JSON (scope)</button>
            <button type="button" id="refresh-btn">Aggiorna</button>
          </div>
        </div>
        <form id="create-form" class="row">
          <input id="new-content" type="text" placeholder="Contenuto atomico da ricordare..." style="flex:2; min-width:240px;" required>
          <select id="new-horizon">
            <option value="short">short</option>
            <option value="medium">medium</option>
            <option value="long" selected>long</option>
          </select>
          <select id="new-kind">
            <option value="fact">fact</option>
            <option value="preference" selected>preference</option>
            <option value="episode">episode</option>
            <option value="goal">goal</option>
            <option value="procedure">procedure</option>
            <option value="hypothesis">hypothesis</option>
          </select>
          <input id="new-topic" type="text" placeholder="topic" value="general" size="14" required>
          <input id="new-scope" type="text" placeholder="scope" value="personal" size="12" required>
          <button type="submit" class="primary">Proponi</button>
        </form>
      </div>

      <div class="card">
        <div class="row" id="status-tabs" style="margin-bottom:12px;">
          <button type="button" data-status="" class="active-tab">Tutte</button>
          <button type="button" data-status="proposed">Da approvare</button>
          <button type="button" data-status="confirmed">Confermate</button>
          <button type="button" data-status="rejected">Rifiutate</button>
          <button type="button" data-status="expired">Scadute</button>
        </div>

        <form id="filter-form" class="row" style="margin-bottom:12px;" autocomplete="off">
          <input id="filter-q" type="search" placeholder="Cerca testo o topic..." style="flex:1; min-width:200px;" autocomplete="off">
          <select id="filter-status" autocomplete="off">
            <option value="" selected>Tutti gli stati</option>
            <option value="proposed">proposed (in attesa)</option>
            <option value="confirmed">confirmed</option>
            <option value="rejected">rejected</option>
            <option value="superseded">superseded</option>
            <option value="expired">expired</option>
          </select>
          <select id="filter-review" autocomplete="off">
            <option value="" selected>Tutti i promemoria</option>
            <option value="overdue">Review scadute</option>
            <option value="upcoming">Review entro 14 giorni</option>
          </select>
          <select id="filter-horizon" autocomplete="off">
            <option value="" selected>Tutti gli orizzonti</option>
            <option value="short">short</option>
            <option value="medium">medium</option>
            <option value="long">long</option>
          </select>
          <select id="filter-kind" autocomplete="off">
            <option value="" selected>Tutti i tipi</option>
            <option value="fact">fact</option>
            <option value="preference">preference</option>
            <option value="episode">episode</option>
            <option value="goal">goal</option>
            <option value="procedure">procedure</option>
            <option value="hypothesis">hypothesis</option>
          </select>
          <input id="filter-scope" type="text" placeholder="scope (es. personal)" size="14" autocomplete="off">
          <button type="submit" class="primary">Filtra</button>
          <button type="button" id="reset-filters">Reset filtri</button>
        </form>

        <div class="row" id="bulk-bar" style="justify-content:space-between; margin-bottom:10px; padding:8px 10px; border:1px solid var(--line); border-radius:8px;">
          <label class="row" style="cursor:pointer;">
            <input type="checkbox" id="select-all">
            <span>Seleziona tutte nella pagina</span>
            <span id="selected-count" class="muted">(0 selezionate)</span>
          </label>
          <div class="row">
            <button type="button" id="bulk-confirm" class="ok" disabled>Conferma selezionate</button>
            <button type="button" id="bulk-reject" class="bad" disabled>Rifiuta selezionate</button>
            <button type="button" id="bulk-delete" class="bad hidden" disabled>Elimina selezionate</button>
          </div>
        </div>

        <div id="memories-list" style="display:grid; gap:10px;"></div>

        <div class="row" style="justify-content:space-between; margin-top:12px;">
          <span id="page-info" class="muted"></span>
          <div class="row">
            <button type="button" id="prev-page">Precedente</button>
            <button type="button" id="next-page">Successiva</button>
          </div>
        </div>
      </div>
    </section>
  </main>

  <dialog id="edit-dialog">
    <form id="edit-form" method="dialog">
      <h3 style="margin-top:0;">Correggi memoria</h3>
      <input type="hidden" id="edit-id">
      <div class="field"><label>Contenuto</label><textarea id="edit-content" rows="3" required></textarea></div>
      <div class="row">
        <div class="field" style="flex:1;"><label>Orizzonte</label>
          <select id="edit-horizon"><option value="short">short</option><option value="medium">medium</option><option value="long">long</option></select>
        </div>
        <div class="field" style="flex:1;"><label>Topic</label><input id="edit-topic" type="text" required></div>
        <div class="field" style="width:100px;"><label>Confidenza</label><input id="edit-confidence" type="number" min="0" max="1" step="0.05" required></div>
      </div>
      <div class="field">
        <label>Scadenza (ISO UTC opzionale, lascia vuoto per invariata o spunta per rimuovere)</label>
        <div class="row">
          <input id="edit-valid-until" type="text" placeholder="2026-12-31T23:59:59.000Z" style="flex:1;">
          <label class="row muted"><input id="edit-clear-expiry" type="checkbox"> Rimuovi scadenza</label>
        </div>
      </div>
      <div class="row" style="justify-content:flex-end; margin-top:12px;">
        <button type="button" id="edit-cancel">Annulla</button>
        <button type="submit" class="primary">Salva correzione</button>
      </div>
    </form>
  </dialog>

  <dialog id="versions-dialog">
    <h3 style="margin-top:0;">Storico versioni</h3>
    <div id="versions-list" style="display:grid; gap:8px; max-height:360px; overflow:auto;"></div>
    <div class="row" style="justify-content:flex-end; margin-top:12px;">
      <button type="button" id="versions-close">Chiudi</button>
    </div>
  </dialog>

  <dialog id="review-dialog">
    <h3 style="margin-top:0;">Revisione vincolata alla versione</h3>
    <div id="review-summary" class="muted"></div>
    <details id="review-diff" class="hidden" style="margin:10px 0;"><summary>Confronto con la revisione precedente</summary><pre id="review-diff-content" style="white-space:pre-wrap; max-height:180px; overflow:auto;"></pre></details>
    <pre id="review-content" class="memory-item" style="white-space:pre-wrap; font:inherit; max-height:220px; overflow:auto;"></pre>
    <details style="margin:10px 0;"><summary>Fonti ed estratti autorizzati</summary><pre id="review-evidence" style="white-space:pre-wrap; max-height:180px; overflow:auto;"></pre></details>
    <div id="review-reject-fields" class="hidden">
      <label>Motivo rifiuto
        <select id="review-reject-label"><option value="incorrect">Affermazione errata</option><option value="outdated">Non più attuale</option><option value="duplicate">Duplicata</option><option value="wrong_scope">Scope errato</option><option value="other">Altro</option></select>
      </label>
      <label>Feedback breve<textarea id="review-reject-note" maxlength="500" rows="3" placeholder="Motivo utile per la valutazione (facoltativo)"></textarea></label>
    </div>
    <div class="row" style="justify-content:flex-end; margin-top:12px;">
      <button type="button" id="review-cancel">Annulla</button>
      <button type="button" id="review-reject" class="bad">Rifiuta con feedback</button>
      <button type="button" id="review-confirm" class="ok">Conferma questa revisione</button>
    </div>
  </dialog>

  <dialog id="batch-review-dialog">
    <h3 style="margin-top:0;">Anteprima revisione multipla</h3>
    <p class="muted">Ogni azione userà esattamente ID e revisione mostrati. Gli errori saranno riportati per singola memoria.</p>
    <pre id="batch-review-preview" class="memory-item" style="white-space:pre-wrap; font:inherit; max-height:360px; overflow:auto;"></pre>
    <div id="batch-reject-fields" class="hidden">
      <label>Motivo comune
        <select id="batch-reject-label"><option value="incorrect">Affermazione errata</option><option value="outdated">Non più attuale</option><option value="duplicate">Duplicata</option><option value="wrong_scope">Scope errato</option><option value="other">Altro</option></select>
      </label>
      <label>Feedback breve<textarea id="batch-reject-note" maxlength="500" rows="3"></textarea></label>
    </div>
    <div class="row" style="justify-content:flex-end; margin-top:12px;">
      <button type="button" id="batch-review-cancel">Annulla</button>
      <button type="button" id="batch-review-reject" class="bad">Rifiuta revisioni mostrate</button>
      <button type="button" id="batch-review-confirm" class="ok">Conferma revisioni mostrate</button>
    </div>
  </dialog>

  <dialog id="delete-dialog">
    <h3 style="margin-top:0;">Elimina memoria</h3>
    <p class="muted" style="margin-top:0;">Questa azione elimina definitivamente la memoria selezionata mantenendo solo la traccia di audit.</p>
    <div id="delete-preview" class="memory-item" style="margin-bottom:12px;"></div>
    <div class="row" style="justify-content:flex-end;">
      <button type="button" id="delete-cancel">Annulla</button>
      <button type="button" id="delete-confirm" class="bad">Elimina definitivamente</button>
    </div>
  </dialog>

  <script>
    const TOKEN_KEY = 'sapiens_admin_token';
    let state = { offset: 0, limit: 20, total: 0, identity: null, editRevision: null, reviewTarget: null, batchItems: [], deleteTargetIds: [], visibleItems: [], selectedIds: new Set(), conflictIds: new Set() };

    const $ = (id) => document.getElementById(id);
    const getToken = () => sessionStorage.getItem(TOKEN_KEY) || '';
    const hasScope = (prefix, scope) => Boolean(state.identity && Array.isArray(state.identity.scopes) && state.identity.scopes.includes(prefix + scope));
    const hasAnyScopePrefix = (prefix) => Boolean(state.identity && Array.isArray(state.identity.scopes) && state.identity.scopes.some((s) => s.startsWith(prefix)));

    function setMsg(text, kind = 'muted') {
      const el = $('status-msg');
      el.textContent = text;
      el.className = 'banner ' + kind;
    }

    function formatApiError(err) {
      if (err && err.message === 'forbidden_scope') {
        return 'Permesso mancante sul token corrente (es. memory:delete:personal o memory:export:personal).';
      }
      if (err && err.message === 'memory_revision_conflict') return 'La memoria è cambiata. Aggiorna la lista e rileggi il contenuto prima di riprovare.';
      return err && err.message ? err.message : 'Errore imprevisto';
    }

    function revisionHeaders(item) {
      if (!item || !Number.isSafeInteger(item.revision) || item.revision < 1) throw new Error('Revisione non disponibile. Aggiorna la lista prima di modificare.');
      return { 'If-Match': '"revision-' + item.revision + '"' };
    }

    async function api(path, options = {}) {
      const token = getToken();
      const headers = { ...(options.headers || {}), Authorization: 'Bearer ' + token };
      if (options.body) headers['Content-Type'] = 'application/json';
      const res = await fetch(path, { ...options, headers });
      if (res.status === 204) return null;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function addChip(container, label, count) {
      const span = document.createElement('span');
      span.className = 'chip';
      span.textContent = label + ': ' + count;
      container.appendChild(span);
    }

    function addStatCard(container, label, value, hint, filterStatus, filterReview) {
      const card = document.createElement('div');
      card.className = filterStatus !== undefined || filterReview !== undefined ? 'card clickable' : 'card';
      const l = document.createElement('div'); l.className = 'muted'; l.textContent = label;
      const v = document.createElement('div'); v.className = 'stat-num'; v.textContent = String(value);
      card.append(l, v);
      if (hint) { const h = document.createElement('div'); h.className = 'muted'; h.textContent = hint; card.appendChild(h); }
      if (filterStatus !== undefined) {
        card.onclick = () => {
          $('filter-q').value = '';
          $('filter-horizon').value = '';
          $('filter-kind').value = '';
          $('filter-scope').value = '';
          selectStatusTab(filterStatus);
        };
      } else if (filterReview !== undefined) {
        card.onclick = () => {
          $('filter-q').value = '';
          $('filter-status').value = 'confirmed';
          $('filter-horizon').value = '';
          $('filter-kind').value = '';
          $('filter-scope').value = '';
          $('filter-review').value = filterReview;
          state.offset = 0;
          loadMemories().catch((err) => setMsg('Errore: ' + formatApiError(err), 'error'));
        };
      }
      container.appendChild(card);
    }

    function syncTabs() {
      const current = $('filter-status').value;
      document.querySelectorAll('#status-tabs button').forEach((btn) => {
        btn.className = btn.dataset.status === current ? 'active-tab' : '';
      });
    }

    async function selectStatusTab(status) {
      $('filter-status').value = status;
      syncTabs();
      state.offset = 0;
      try {
        await loadMemories();
      } catch (err) {
        setMsg('Errore: ' + formatApiError(err), 'error');
      }
    }

    async function loadStats() {
      const stats = await api('/v1/stats');
      const cards = $('summary-cards');
      cards.replaceChildren();
      addStatCard(cards, 'Totale memorie', stats.total, stats.lastUpdatedAt ? 'Agg: ' + stats.lastUpdatedAt.slice(0, 10) : 'Nessun dato', '');
      addStatCard(cards, 'In attesa (proposed)', stats.byStatus.proposed, 'Clicca per filtrare', 'proposed');
      addStatCard(cards, 'Confermate', stats.byStatus.confirmed, 'Clicca per filtrare', 'confirmed');
      addStatCard(cards, 'Scadute / In scadenza (7gg)', stats.expiredCount + ' / ' + stats.expiringSoonCount, 'Rifiutate: ' + stats.byStatus.rejected, 'expired');
      addStatCard(cards, 'Verificare', stats.reviewDueCount, 'Review dovuta; i ricordi restano attivi', undefined, 'overdue');
      addStatCard(cards, 'Review prossime (14gg)', stats.reviewUpcomingCount, 'Promemoria programmati', undefined, 'upcoming');
      addStatCard(cards, 'Conflitti aperti', stats.unresolvedConflictCount, 'Richiedono scelta owner');

      const tabLabels = {
        '': 'Tutte (' + stats.total + ')',
        'proposed': 'Da approvare (' + stats.byStatus.proposed + ')',
        'confirmed': 'Confermate (' + stats.byStatus.confirmed + ')',
        'rejected': 'Rifiutate (' + stats.byStatus.rejected + ')',
        'expired': 'Scadute (' + stats.byStatus.expired + ')',
      };
      document.querySelectorAll('#status-tabs button').forEach((btn) => {
        if (tabLabels[btn.dataset.status] !== undefined) btn.textContent = tabLabels[btn.dataset.status];
      });

      const hChips = $('horizon-chips'); hChips.replaceChildren();
      Object.entries(stats.byHorizon).forEach(([k, v]) => addChip(hChips, k, v));

      const kChips = $('kind-chips'); kChips.replaceChildren();
      Object.entries(stats.byKind).forEach(([k, v]) => addChip(kChips, k, v));

      const tChips = $('topic-chips'); tChips.replaceChildren();
      stats.topTopics.slice(0, 6).forEach((t) => addChip(tChips, '#' + t.topic, t.count));
      stats.topClients.slice(0, 4).forEach((c) => addChip(tChips, '@' + c.client, c.count));
      addChip(tChips, 'Senza link evidenza', stats.missingEvidenceCount);
    }

    function openEdit(item) {
      state.editRevision = item.revision;
      $('edit-id').value = item.id;
      $('edit-content').value = item.content;
      $('edit-horizon').value = item.horizon;
      $('edit-topic').value = item.topic;
      $('edit-confidence').value = String(item.confidence);
      $('edit-valid-until').value = item.validUntil || '';
      $('edit-clear-expiry').checked = false;
      $('edit-dialog').showModal();
    }

    async function runItemAction(fn, okMessage) {
      try {
        await fn();
        await refreshAll(okMessage);
      } catch (err) {
        setMsg('Errore: ' + formatApiError(err), 'error');
      }
    }

    async function openReview(item) {
      state.reviewTarget = { id: item.id, revision: item.revision, item };
      $('review-summary').textContent = 'Revisione ' + item.revision + ' · ' + item.status + ' · ' + item.kind + ' · ' + item.horizon + ' · topic:' + item.topic + ' · scope:' + item.scope + ' · validità ' + item.validFrom + ' → ' + (item.validUntil || 'senza scadenza') + ' · fonte ' + item.source.type + ' · richiesta da ' + item.source.client + (item.source.reference ? ' · ' + item.source.reference : '') + (item.reviewDueAt ? ' · review dovuta ' + item.reviewDueAt : '');
      $('review-content').textContent = item.content;
      $('review-evidence').textContent = JSON.stringify({ source: item.source, evidenceSources: item.evidenceSources || [] }, null, 2);
      $('review-diff').classList.add('hidden');
      $('review-reject-fields').classList.remove('hidden');
      $('review-reject-note').value = '';
      $('review-reject-label').value = 'incorrect';
      $('review-dialog').showModal();
      if (item.revision > 1) {
        try {
          const history = await api('/v1/memories/' + item.id + '/versions');
          const prior = history.items.find((version) => version.revision === item.revision - 1);
          if (prior) {
            const before = prior.snapshot || { content: prior.content };
            const after = { content: item.content, kind: item.kind, horizon: item.horizon, topic: item.topic, confidence: item.confidence, validFrom: item.validFrom, validUntil: item.validUntil || null };
            $('review-diff-content').textContent = 'Prima (revisione ' + prior.revision + '):\\n' + JSON.stringify(before, null, 2) + '\\n\\nPayload da confermare (revisione ' + item.revision + '):\\n' + JSON.stringify(after, null, 2);
            $('review-diff').classList.remove('hidden');
          }
        } catch (_) { /* The exact current payload remains visible if history is unavailable. */ }
      }
    }

    function openBatchReview(status) {
      state.batchItems = state.visibleItems.filter((item) => state.selectedIds.has(item.id))
        .map((item) => ({ id: item.id, revision: item.revision, content: item.content, evidenceSources: item.evidenceSources || [], scope: item.scope }));
      if (!state.batchItems.length) return;
      $('batch-review-preview').textContent = JSON.stringify(state.batchItems, null, 2);
      $('batch-reject-fields').classList.toggle('hidden', status !== 'rejected');
      $('batch-review-reject').classList.toggle('hidden', status !== 'rejected');
      $('batch-review-confirm').classList.toggle('hidden', status !== 'confirmed');
      $('batch-review-dialog').dataset.status = status;
      $('batch-review-dialog').showModal();
    }

    async function runBatchTransition(status) {
      const outcomes = [];
      const feedback = status === 'rejected' ? { label: $('batch-reject-label').value, note: $('batch-reject-note').value.trim() } : null;
      for (const item of state.batchItems) {
        try {
          await api('/v1/memories/' + item.id + '/' + (status === 'confirmed' ? 'confirm' : 'reject'), {
            method: 'POST', headers: revisionHeaders(item), ...(feedback ? { body: JSON.stringify(feedback) } : {}),
          });
          outcomes.push({ id: item.id, ok: true });
        } catch (error) { outcomes.push({ id: item.id, ok: false, error: formatApiError(error) }); }
      }
      $('batch-review-dialog').close();
      state.batchItems = [];
      await refreshAll();
      const failures = outcomes.filter((item) => !item.ok);
      const success = outcomes.length - failures.length;
      setMsg(success + ' riuscite, ' + failures.length + ' fallite.' + (failures.length ? ' ' + failures.map((item) => item.id + ': ' + item.error).join(' · ') : ''), failures.length ? 'error' : 'ok');
    }

    function renderItem(item) {
      const box = document.createElement('div');
      box.className = 'memory-item';

      const top = document.createElement('div');
      top.className = 'row';
      top.style.justifyContent = 'space-between';

      const metaLeft = document.createElement('div');
      metaLeft.className = 'row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state.selectedIds.has(item.id);
      cb.onchange = () => {
        if (cb.checked) state.selectedIds.add(item.id);
        else state.selectedIds.delete(item.id);
        syncSelectionUi();
      };
      const badge = document.createElement('span');
      badge.className = 'badge ' + item.status;
      badge.textContent = item.status;
      const meta = document.createElement('span');
      meta.className = 'muted';
      meta.textContent = [item.horizon, item.kind, 'scope:' + item.scope, 'topic:' + item.topic, 'conf:' + item.confidence, 'client:' + item.source.client].join(' · ');
      metaLeft.append(cb, badge, meta);

      const actions = document.createElement('div');
      actions.className = 'row';

      if (item.status === 'proposed') {
        const btnConfirm = document.createElement('button');
        btnConfirm.className = 'ok';
        btnConfirm.textContent = 'Conferma';
        btnConfirm.onclick = () => openReview(item);

        const btnReject = document.createElement('button');
        btnReject.className = 'bad';
        btnReject.textContent = 'Rifiuta';
        btnReject.onclick = () => openReview(item);

        actions.append(btnConfirm, btnReject);
      }

      if (item.status === 'confirmed' && item.reviewDueAt && hasScope('memory:approve:', item.scope)) {
        const btnReconfirm = document.createElement('button');
        btnReconfirm.textContent = 'Riconferma';
        btnReconfirm.onclick = () => runItemAction(() => api('/v1/memories/' + item.id + '/review', { method: 'POST', headers: revisionHeaders(item), body: JSON.stringify({ action: 'reconfirm' }) }), 'Promemoria aggiornato secondo policy.');
        const btnPostpone = document.createElement('button');
        btnPostpone.textContent = 'Rimanda 30 giorni';
        btnPostpone.onclick = () => runItemAction(() => api('/v1/memories/' + item.id + '/review', { method: 'POST', headers: revisionHeaders(item), body: JSON.stringify({ action: 'postpone', reviewDueAt: new Date(Date.now() + 30 * 86400000).toISOString() }) }), 'Review rimandata di 30 giorni.');
        const btnDisable = document.createElement('button');
        btnDisable.textContent = 'Disattiva promemoria';
        btnDisable.onclick = () => runItemAction(() => api('/v1/memories/' + item.id + '/review', { method: 'POST', headers: revisionHeaders(item), body: JSON.stringify({ action: 'disable' }) }), 'Promemoria disattivato.');
        actions.append(btnReconfirm, btnPostpone, btnDisable);
      }

      if (item.status !== 'rejected' && item.status !== 'expired') {
        const btnEdit = document.createElement('button');
        btnEdit.textContent = 'Correggi';
        btnEdit.onclick = () => openEdit(item);
        actions.appendChild(btnEdit);
      }

      const btnVersions = document.createElement('button');
      btnVersions.textContent = 'Storico';
      btnVersions.onclick = async () => {
        try {
          const res = await api('/v1/memories/' + item.id + '/versions');
          const list = $('versions-list');
          list.replaceChildren();
          res.items.forEach((v) => {
            const row = document.createElement('div');
            row.className = 'memory-item';
            const metaV = document.createElement('div');
            metaV.className = 'muted';
            metaV.textContent = v.createdAt + ' · ' + v.changedBy + (v.changeReason ? (' · ' + v.changeReason) : '');
            const textV = document.createElement('div');
            textV.textContent = v.content;
            row.append(metaV, textV);
            list.appendChild(row);
          });
          $('versions-dialog').showModal();
        } catch (err) {
          setMsg('Errore storico: ' + formatApiError(err), 'error');
        }
      };
      actions.appendChild(btnVersions);

      if (hasScope('memory:delete:', item.scope)) {
        const btnForget = document.createElement('button');
        btnForget.className = 'bad';
        btnForget.textContent = 'Dimentica';
        btnForget.onclick = () => {
          state.deleteTargetIds = [item.id];
          $('delete-preview').textContent = item.content;
          $('delete-dialog').showModal();
        };
        actions.appendChild(btnForget);
      }

      top.append(metaLeft, actions);

      const content = document.createElement('div');
      content.className = 'memory-content';
      content.textContent = item.content;

      const evidence = document.createElement('details');
      const evidenceSummary = document.createElement('summary');
      evidenceSummary.textContent = 'Fonti selezionate (' + (item.evidenceSources || []).length + ')';
      const evidenceBody = document.createElement('pre');
      evidenceBody.style.whiteSpace = 'pre-wrap';
      evidenceBody.textContent = JSON.stringify({ source: item.source, evidenceSources: item.evidenceSources || [] }, null, 2);
      evidence.append(evidenceSummary, evidenceBody);
      if (state.conflictIds.has(item.id)) {
        const conflict = document.createElement('div');
        conflict.className = 'badge proposed';
        conflict.textContent = 'Conflitto aperto: richiede scelta esplicita';
        evidence.appendChild(conflict);
      }

      const footer = document.createElement('div');
      footer.className = 'muted';
      footer.textContent = 'ID: ' + item.id + ' · Creata: ' + item.createdAt + (item.validUntil ? (' · Scade: ' + item.validUntil) : '') + (item.reviewDueAt ? (' · Review: ' + item.reviewDueAt) : '');

      box.append(top, content, evidence, footer);
      return box;
    }

    function syncSelectionUi() {
      const count = state.selectedIds.size;
      $('selected-count').textContent = '(' + count + ' selezionate)';
      $('select-all').checked = state.visibleItems.length > 0 && state.visibleItems.every((i) => state.selectedIds.has(i.id));
      $('bulk-confirm').disabled = count === 0;
      $('bulk-reject').disabled = count === 0;
      $('bulk-delete').disabled = count === 0;
    }

    async function loadMemories() {
      syncTabs();
      state.selectedIds.clear();
      const params = new URLSearchParams({ limit: String(state.limit), offset: String(state.offset) });
      const q = $('filter-q').value.trim();
      const status = $('filter-status').value;
      const horizon = $('filter-horizon').value;
      const kind = $('filter-kind').value;
      const scope = $('filter-scope').value.trim();
      const review = $('filter-review').value;
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      if (horizon) params.set('horizon', horizon);
      if (kind) params.set('kind', kind);
      if (scope) params.set('scope', scope);
      if (review) params.set('review', review);

      const data = await api('/v1/memories?' + params.toString());
      state.total = data.total;
      state.visibleItems = data.items;
      state.conflictIds = new Set();
      try {
        const conflicts = await api('/v1/memory-conflicts?status=unresolved');
        conflicts.items.forEach((group) => group.memoryIds.forEach((id) => state.conflictIds.add(id)));
      } catch (_) { /* Conflict annotations are optional for older grants. */ }
      const list = $('memories-list');
      list.replaceChildren();
      if (data.items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted';
        empty.textContent = 'Nessuna memoria trovata con i filtri correnti.';
        list.appendChild(empty);
      } else {
        data.items.forEach((item) => list.appendChild(renderItem(item)));
      }
      syncSelectionUi();
      const from = data.total === 0 ? 0 : state.offset + 1;
      const to = Math.min(state.offset + data.items.length, data.total);
      $('page-info').textContent = 'Risultati ' + from + '-' + to + ' di ' + data.total;
      $('prev-page').disabled = state.offset === 0;
      $('next-page').disabled = state.offset + state.limit >= data.total;
    }

    async function refreshAll(okMessage) {
      try {
        state.identity = await api('/v1/me');
        $('export-btn').disabled = !hasAnyScopePrefix('memory:export:');
        $('expire-btn').disabled = !hasAnyScopePrefix('memory:approve:');
        $('bulk-delete').classList.toggle('hidden', !hasAnyScopePrefix('memory:delete:'));
        await Promise.all([loadStats(), loadMemories()]);
        $('dashboard').classList.remove('hidden');
        $('logout-btn').classList.remove('hidden');
        const perms = state.identity.scopes.map((s) => s.split(':').slice(0, 2).join(':')).join(', ');
        setMsg(okMessage || ('Connesso come ' + state.identity.client + ' (' + perms + ').'), 'ok');
      } catch (err) {
        setMsg('Errore: ' + formatApiError(err), 'error');
      }
    }

    $('auth-form').onsubmit = async (e) => {
      e.preventDefault();
      const val = $('token-input').value.trim();
      if (!val) return;
      sessionStorage.setItem(TOKEN_KEY, val);
      $('token-input').value = '';
      state.offset = 0;
      await refreshAll();
    };

    $('logout-btn').onclick = () => {
      sessionStorage.removeItem(TOKEN_KEY);
      $('dashboard').classList.add('hidden');
      $('logout-btn').classList.add('hidden');
      setMsg('Disconnesso.');
    };

    document.querySelectorAll('#status-tabs button').forEach((btn) => {
      btn.onclick = () => selectStatusTab(btn.dataset.status || '');
    });

    $('filter-form').onsubmit = (e) => {
      e.preventDefault();
      state.offset = 0;
      loadMemories().catch((err) => setMsg('Errore: ' + formatApiError(err), 'error'));
    };

    ['filter-status', 'filter-review', 'filter-horizon', 'filter-kind'].forEach((id) => {
      $(id).onchange = () => {
        state.offset = 0;
        loadMemories().catch((err) => setMsg('Errore: ' + formatApiError(err), 'error'));
      };
    });

    $('reset-filters').onclick = () => {
      $('filter-q').value = '';
      $('filter-status').value = '';
      $('filter-review').value = '';
      $('filter-horizon').value = '';
      $('filter-kind').value = '';
      $('filter-scope').value = '';
      state.offset = 0;
      loadMemories().catch((err) => setMsg('Errore: ' + formatApiError(err), 'error'));
    };

    $('refresh-btn').onclick = () => refreshAll('Aggiornato.');
    $('prev-page').onclick = () => { state.offset = Math.max(0, state.offset - state.limit); loadMemories().catch((err) => setMsg(formatApiError(err), 'error')); };
    $('next-page').onclick = () => { state.offset += state.limit; loadMemories().catch((err) => setMsg(formatApiError(err), 'error')); };

    $('create-form').onsubmit = async (e) => {
      e.preventDefault();
      await runItemAction(async () => {
        await api('/v1/memories', {
          method: 'POST',
          body: JSON.stringify({
            content: $('new-content').value.trim(),
            horizon: $('new-horizon').value,
            kind: $('new-kind').value,
            topic: $('new-topic').value.trim(),
            scope: $('new-scope').value.trim(),
            source: { type: 'user_input', reference: 'admin-ui' },
          }),
        });
        $('new-content').value = '';
      }, 'Nuova proposta creata (in attesa di conferma).');
    };

    $('edit-cancel').onclick = () => $('edit-dialog').close();
    $('edit-form').onsubmit = async (e) => {
      e.preventDefault();
      const id = $('edit-id').value;
      const body = {
        content: $('edit-content').value.trim(),
        horizon: $('edit-horizon').value,
        topic: $('edit-topic').value.trim(),
        confidence: Number($('edit-confidence').value),
      };
      if ($('edit-clear-expiry').checked) {
        body.validUntil = null;
      } else if ($('edit-valid-until').value.trim()) {
        body.validUntil = $('edit-valid-until').value.trim();
      }
      await runItemAction(async () => {
        await api('/v1/memories/' + id, { method: 'PATCH', headers: revisionHeaders({ revision: state.editRevision }), body: JSON.stringify(body) });
        $('edit-dialog').close();
      }, 'Memoria corretta.');
    };

    $('versions-close').onclick = () => $('versions-dialog').close();
    $('review-cancel').onclick = () => { state.reviewTarget = null; $('review-dialog').close(); };
    $('review-confirm').onclick = async () => {
      const item = state.reviewTarget;
      if (!item) return;
      await runItemAction(async () => {
        await api('/v1/memories/' + item.id + '/confirm', { method: 'POST', headers: revisionHeaders(item) });
        $('review-dialog').close();
        state.reviewTarget = null;
      }, 'Revisione confermata.');
    };
    $('review-reject').onclick = async () => {
      const item = state.reviewTarget;
      if (!item) return;
      await runItemAction(async () => {
        await api('/v1/memories/' + item.id + '/reject', { method: 'POST', headers: revisionHeaders(item), body: JSON.stringify({
          label: $('review-reject-label').value, note: $('review-reject-note').value.trim(),
        }) });
        $('review-dialog').close();
        state.reviewTarget = null;
      }, 'Memoria rifiutata con feedback.');
    };
    $('batch-review-cancel').onclick = () => { state.batchItems = []; $('batch-review-dialog').close(); };
    $('batch-review-confirm').onclick = () => runBatchTransition('confirmed');
    $('batch-review-reject').onclick = () => runBatchTransition('rejected');
    $('delete-cancel').onclick = () => { state.deleteTargetIds = []; $('delete-dialog').close(); };
    $('delete-confirm').onclick = async () => {
      const ids = [...state.deleteTargetIds];
      state.deleteTargetIds = [];
      $('delete-dialog').close();
      if (ids.length === 0) return;
      await runItemAction(async () => {
        for (const id of ids) {
          await api('/v1/memories/' + id, { method: 'DELETE' });
        }
      }, ids.length === 1 ? 'Memoria eliminata.' : (ids.length + ' memorie eliminate.'));
    };

    $('select-all').onchange = () => {
      if ($('select-all').checked) {
        state.visibleItems.forEach((i) => state.selectedIds.add(i.id));
      } else {
        state.selectedIds.clear();
      }
      document.querySelectorAll('#memories-list input[type="checkbox"]').forEach((cb) => {
        cb.checked = $('select-all').checked;
      });
      syncSelectionUi();
    };

    $('bulk-confirm').onclick = () => openBatchReview('confirmed');

    $('bulk-reject').onclick = () => openBatchReview('rejected');

    $('bulk-delete').onclick = () => {
      const ids = [...state.selectedIds];
      if (ids.length === 0) return;
      state.deleteTargetIds = ids;
      $('delete-preview').textContent = 'Stai per eliminare definitivamente ' + ids.length + ' memorie selezionate.';
      $('delete-dialog').showModal();
    };
    $('expire-btn').onclick = async () => {
      try {
        const res = await api('/v1/maintenance/expire', { method: 'POST' });
        await refreshAll('Memorie marcate come scadute: ' + res.expiredCount);
      } catch (err) {
        setMsg('Errore scadenza: ' + formatApiError(err), 'error');
      }
    };

    $('export-btn').onclick = async () => {
      const scope = $('filter-scope').value.trim() || 'personal';
      try {
        const data = await api('/v1/export?scope=' + encodeURIComponent(scope));
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'sapiens-export-' + scope + '.json';
        a.click();
        URL.revokeObjectURL(a.href);
        setMsg('Export scaricato per scope "' + scope + '".', 'ok');
      } catch (err) {
        setMsg('Errore export: ' + formatApiError(err), 'error');
      }
    };

    if (getToken()) refreshAll();
  </script>
</body>
</html>`;
}
