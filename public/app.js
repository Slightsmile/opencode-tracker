const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const STATUS = {
  live: { label: 'Live', cls: 'ok' },
  denied: { label: 'Key rejected', cls: 'bad' },
  blocked: { label: 'Blocked', cls: 'bad' },
  limited: { label: 'Rate limited', cls: 'warn' },
  'no-models': { label: 'No model list', cls: 'warn' },
  error: { label: 'Error', cls: 'bad' },
  down: { label: 'Server error', cls: 'bad' },
  timeout: { label: 'Timeout', cls: 'warn' },
  offline: { label: 'Unreachable', cls: 'bad' },
  'no-key': { label: 'No key', cls: 'muted' },
  unsupported: { label: 'Check unavailable', cls: 'muted' },
  untested: { label: 'Not checked', cls: 'muted' },
};

const state = {
  view: 'overview',
  meta: null,
  providers: [],
  summaries: null,
  models: null,
  modelsLoading: false,
  usage: null,
  usageRange: '30d',
  usageLoading: false,
  checking: new Set(),
  probing: new Set(),
  checkProgress: null,
  checkRunning: false,
  auto: localStorage.getItem('tokendeck:auto') === '1',
  autoTimer: null,
  providerSearch: '',
  providerFilter: 'all',
  providerSort: 'default',
  modelSearch: '',
  modelProvider: 'all',
  modelFilter: 'all',
  modelSort: 'default',
  modelLimit: 80,
};

const nfInt = new Intl.NumberFormat('en-US');
const nfCompact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

const fmt = {
  n: (v) => nfInt.format(Math.round(v || 0)),
  c: (v) => (v == null ? '—' : nfCompact.format(v)),
  usd: (v) => (!v ? '$0' : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`),
  ms: (v) => (v == null ? '—' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`),
  pct: (v) => `${Math.round((v || 0) * 100)}%`,
  tps: (v) => (v == null ? '—' : `${v.toFixed(1)} t/s`),
  ago(ts) {
    if (!ts) return '—';
    const t = typeof ts === 'number' ? ts : new Date(ts).getTime();
    if (!Number.isFinite(t)) return '—';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 10) return 'just now';
    if (s < 60) return `${Math.round(s)}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  },
  when(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  },
  clock(d = new Date()) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  },
};

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function prettyModel(id) {
  let s = String(id || '').split('/').pop();
  s = s.replace(/[:]/g, ' ').replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/\b([a-z])/g, (m) => m.toUpperCase());
  return s.replace(/\bGpt\b/g, 'GPT').replace(/\bGlm\b/g, 'GLM').replace(/\bLlm\b/g, 'LLM').replace(/\bApi\b/g, 'API');
}

function shortPath(p) {
  if (!p) return '—';
  const parts = String(p).split(/[\\/]/);
  return parts.slice(-2).join('/');
}

function providerLabel(id) {
  if (!id) return '—';
  const p = state.providers.find((x) => x.id === id);
  return p ? p.name : id;
}

function keySourceLabel(p) {
  return { override: 'local override', config: 'OpenCode config', environment: 'environment', opencode: 'OpenCode account' }[p.keySource]
    || (p.keyOptional ? 'key optional' : 'no API key');
}

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(pathname, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(message, kind = 'info') {
  const wrap = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

/* ---------------- state loading ---------------- */

async function loadState() {
  const data = await api('/api/state');
  state.meta = data.meta;
  state.providers = data.providers;
  state.summaries = data.usage;
  fillMeta();
  renderAll();
}

async function loadModels() {
  if (state.modelsLoading) return;
  state.modelsLoading = true;
  try {
    const data = await api('/api/models');
    state.models = data.models;
  } catch (err) {
    toast(`Could not load models: ${err.message}`, 'bad');
  } finally {
    state.modelsLoading = false;
    if (state.view === 'models') renderModelsView();
  }
}

function fillMeta() {
  const m = state.meta;
  if (!m) return;
  const cfg = $('#metaConfig');
  cfg.textContent = m.configPath ? shortPath(m.configPath) : 'defaults';
  cfg.title = (m.configPaths || [m.configPath]).filter(Boolean).join('\n') || 'No config file; using connected accounts and environment';

  const db = $('#metaDb');
  db.textContent = m.dbFound ? 'connected' : 'missing';
  db.title = `${m.dbPath}${m.dbError ? `\n${m.dbError}` : ''}`;
  db.style.color = m.dbFound ? 'var(--muted)' : 'var(--bad)';
}

function lastCheckAt() {
  return state.providers
    .map((p) => p.last?.checkedAt)
    .filter(Boolean)
    .sort()
    .pop();
}

/* ---------------- rendering shell ---------------- */

function setView(view) {
  if (!['overview', 'providers', 'models', 'usage'].includes(view)) view = 'overview';
  state.view = view;
  if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  $$('.nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  renderAll();
}

function renderAll() {
  updateHeader();
  $$('.view').forEach((v) => {
    v.hidden = true;
  });
  const el = $(`#view-${state.view}`);
  if (!el) return;
  el.hidden = false;

  if (state.view === 'overview') renderOverview();
  else if (state.view === 'providers') renderProvidersView();
  else if (state.view === 'models') renderModelsView();
  else if (state.view === 'usage') renderUsageView();
}

function updateHeader() {
  const titles = { overview: 'Overview', providers: 'Providers', models: 'Models', usage: 'Usage' };
  $('#viewTitle').textContent = titles[state.view] || 'Overview';

  const last = lastCheckAt();
  const live = state.providers.filter((p) => p.last?.status === 'live').length;
  const subs = {
    overview: `${state.providers.length} providers · ${live} live · ${last ? `last check ${fmt.ago(last)}` : 'no checks yet'}`,
    providers: 'Endpoint and key health for your configured and connected providers',
    models: state.models
      ? `${fmt.n(state.models.length)} models across ${state.providers.length} providers`
      : 'Loading model catalog…',
    usage: 'Token usage recorded by OpenCode, read from opencode.db',
  };
  $('#viewSub').textContent = subs[state.view] || '';

  const metaUpdated = $('#metaUpdated');
  if (metaUpdated) metaUpdated.textContent = last ? fmt.ago(last) : '—';

  const btn = $('#checkAllBtn');
  if (btn) {
    if (state.checkProgress) {
      btn.textContent = `Checking ${state.checkProgress.done}/${state.checkProgress.total}…`;
      btn.disabled = true;
    } else {
      btn.textContent = state.checkRunning ? 'Checking…' : 'Check all APIs';
      btn.disabled = state.checkRunning;
    }
  }
}

function refreshVisible() {
  updateHeader();
  if (state.view === 'overview') renderOverview();
  else if (state.view === 'providers') renderProvidersGrid();
  else if (state.view === 'models') {
    if (!state.models) renderModelsView();
    else renderModelsBody();
  }
}

function loadingCard(text) {
  return `<div class="card loading">${esc(text)}</div>`;
}

/* ---------------- overview ---------------- */

function segbar(t) {
  const total = t.input + t.output + t.cacheRead + t.reasoning || 1;
  const seg = (v, cls) => (v > 0 ? `<i class="${cls}" style="width:${(v / total) * 100}%;background:var(--${cls === 'in' ? 'info' : cls === 'out' ? 'accent' : cls === 'cache' ? 'cache' : 'reason'})"></i>` : '');
  return `<div class="segbar">${seg(t.input, 'in')}${seg(t.output, 'out')}${seg(t.cacheRead, 'cache')}${seg(t.reasoning, 'reason')}</div>`;
}

function ring(live, total) {
  const r = 42;
  const c = 2 * Math.PI * r;
  const pct = total ? live / total : 0;
  return `<svg viewBox="0 0 100 100" class="ring" aria-hidden="true">
    <circle cx="50" cy="50" r="${r}" class="ring-track"></circle>
    <circle cx="50" cy="50" r="${r}" class="ring-fill" style="stroke-dasharray:${c.toFixed(1)};stroke-dashoffset:${(c * (1 - pct)).toFixed(1)}"></circle>
  </svg>`;
}

function usageChart(series) {
  if (!series || !series.length) return '<div class="empty">No usage recorded for this window.</div>';
  const max = Math.max(1, ...series.map((d) => d.input + d.output + d.cacheRead + d.reasoning));
  const cols = series.length;
  const bars = series
    .map((d) => {
      const total = d.input + d.output + d.cacheRead + d.reasoning;
      const h = (v) => (total && v > 0 ? `${Math.max(0.7, (v / max) * 100)}%` : '0%');
      const tip = `${d.date}\ninput ${fmt.n(d.input)} · output ${fmt.n(d.output)}\ncache read ${fmt.n(d.cacheRead)} · reasoning ${fmt.n(d.reasoning)}\ncost ${fmt.usd(d.cost)}`;
      return `<div class="bar-col" title="${esc(tip)}"><div class="bar-stack">
        <i class="s-input" style="height:${h(d.input)}"></i>
        <i class="s-output" style="height:${h(d.output)}"></i>
        <i class="s-cache" style="height:${h(d.cacheRead)}"></i>
        <i class="s-reason" style="height:${h(d.reasoning)}"></i>
      </div></div>`;
    })
    .join('');
  const step = Math.max(1, Math.ceil(cols / 7));
  const labels = series
    .map((d, i) =>
      i % step === 0
        ? `<span style="grid-column:${i + 1} / span ${Math.min(step, cols - i)}">${d.date.slice(5)}</span>`
        : '',
    )
    .join('');
  return `<div class="chart">
    <div class="chart-plot" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${bars}</div>
    <div class="chart-x" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${labels}</div>
  </div>`;
}

function legend() {
  return `<div class="legend">
    <span><i style="background:var(--info)"></i>input</span>
    <span><i style="background:var(--accent)"></i>output</span>
    <span><i style="background:var(--cache)"></i>cache read</span>
    <span><i style="background:var(--reason)"></i>reasoning</span>
  </div>`;
}

function statusOf(p) {
  if (state.checking.has(p.id)) return 'checking';
  return p.last?.status || 'untested';
}

function statusMeta(p) {
  const key = statusOf(p);
  if (key === 'checking') return { key, label: 'Checking', cls: 'checking' };
  return { key, ...(STATUS[key] || { label: key, cls: 'muted' }) };
}

function kpi(label, value, foot, cls = '') {
  return `<div class="kpi"><div class="k-label">${esc(label)}</div><div class="k-value ${cls}">${value}</div><div class="k-foot">${foot}</div></div>`;
}

function renderOverview() {
  const el = $('#view-overview');
  const all = state.summaries?.all;
  const d30 = state.summaries?.['30d'];
  if (!all) {
    el.innerHTML = loadingCard('Reading usage…');
    return;
  }

  const t = all.totals;
  const live = state.providers.filter((p) => p.last?.status === 'live');
  const checked = state.providers.filter((p) => p.last);
  const liveModels = state.providers.reduce((sum, p) => sum + (p.last?.status === 'live' ? p.last.count || 0 : 0), 0);
  const attention = state.providers.filter((p) => p.last && p.last.status !== 'live');
  const avg = t.total / Math.max(1, t.messages);

  const window14 = (d30?.series || []).slice(-14);
  const windowTotal = window14.reduce((sum, d) => sum + d.input + d.output + d.cacheRead + d.reasoning, 0);
  const peak = window14.reduce((best, d) => {
    const total = d.input + d.output + d.cacheRead + d.reasoning;
    return total > (best?.total || 0) ? { date: d.date, total } : best;
  }, null);

  const attentionRows = attention
    .slice(0, 6)
    .map((p) => {
      const s = statusMeta(p);
      return `<div class="list-row">
        <span class="dot ${s.cls}"></span>
        <div class="lr-main">
          <div class="lr-title">${esc(p.name)}</div>
          <div class="lr-sub">${esc(p.last.error || s.label)}</div>
        </div>
        <div class="lr-value">${esc(s.label)}</div>
      </div>`;
    })
    .join('');

  const topModels = (d30?.byModel || [])
    .slice(0, 6)
    .map((m) => {
      return `<div class="list-row">
        <div class="lr-main">
          <div class="lr-title">${esc(prettyModel(m.model))}</div>
          <div class="lr-sub">${esc(providerLabel(m.provider))} · ${fmt.n(m.messages)} calls</div>
        </div>
        <div class="share" title="${fmt.n(m.total)} tokens"><i style="width:${Math.max(1.5, (m.share || 0) * 100)}%"></i></div>
        <div class="lr-value">${fmt.c(m.total)}</div>
      </div>`;
    })
    .join('');

  const matrix = state.providers
    .map((p) => {
      const s = statusMeta(p);
      return `<button data-act="go-provider" data-pid="${esc(p.id)}" title="${esc(s.label)}${p.last?.latencyMs != null ? ` · ${fmt.ms(p.last.latencyMs)}` : ''}">
        <span class="dot ${s.cls}"></span>
        <span class="sm-name">${esc(p.name)}</span>
        <span class="sm-ms">${p.last?.latencyMs != null && p.last.status === 'live' ? fmt.ms(p.last.latencyMs) : ''}</span>
      </button>`;
    })
    .join('');

  el.innerHTML = `
    <section class="hero card">
      <div class="hero-main">
        <div class="kicker"><span class="live-dot"></span>Tokens processed · all time</div>
        <div class="hero-num">${fmt.c(t.total)}</div>
        <div class="hero-split">
          <span><i class="sw in"></i>${fmt.c(t.input)} input</span>
          <span><i class="sw out"></i>${fmt.c(t.output)} output</span>
          <span><i class="sw cache"></i>${fmt.c(t.cacheRead)} cache read</span>
          ${t.reasoning ? `<span><i class="sw reason"></i>${fmt.c(t.reasoning)} reasoning</span>` : ''}
        </div>
        ${segbar(t)}
        <div class="hero-foot">${fmt.n(t.total)} tokens · ${fmt.n(all.messageCount)} assistant messages · ${fmt.c(avg)} avg / message · cost ${fmt.usd(t.cost)}</div>
      </div>
      <div class="hero-side">
        <div class="ring-wrap">
          ${ring(live.length, state.providers.length)}
          <div class="ring-label"><b>${live.length}/${state.providers.length}</b><span>providers live</span></div>
        </div>
        <button class="btn btn-primary" data-act="check-all">${state.checkRunning ? 'Checking…' : 'Check all APIs'}</button>
      </div>
    </section>

    <div class="kpis">
      ${kpi('Listed models', fmt.n(liveModels), `${live.length} live provider${live.length === 1 ? '' : 's'}`)}
      ${kpi('Cache hit rate', fmt.pct(t.cacheHitRate), `${fmt.c(t.cacheRead)} cache-read tokens`)}
      ${kpi('Assistant messages', fmt.n(t.messages), `${fmt.n(checked.length)} of ${state.providers.length} providers checked`)}
      ${kpi('Total cost', fmt.usd(t.cost), t.cost ? 'reported by OpenCode' : 'no billed usage recorded')}
    </div>

    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h2>Last 14 days</h2>
          <span class="aside">${fmt.c(windowTotal)} tokens</span>
        </div>
        ${usageChart(window14)}
        <div style="margin-top:12px">${legend()}</div>
        <div class="mini-stats">
          <div><span>14-day tokens</span><b>${fmt.c(windowTotal)}</b></div>
          <div><span>Daily average</span><b>${fmt.c(windowTotal / 14)}</b></div>
          <div><span>Busiest day</span><b>${peak ? peak.date.slice(5) : '—'}</b></div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2>Needs attention</h2>
          <span class="aside">${attention.length ? `${attention.length} issue${attention.length === 1 ? '' : 's'}` : 'all clear'}</span>
        </div>
        ${attention.length ? `<div class="list">${attentionRows}</div>` : checked.length
          ? '<div class="empty">Every checked provider is responding.</div>'
          : '<div class="empty">No checks yet. Run “Check all APIs” to see which keys and endpoints are alive.</div>'}
      </section>
    </div>

    <div class="grid-2">
      <section class="card">
        <div class="card-head">
          <h2>Top models · 30 days</h2>
          <span class="aside">${fmt.n((d30?.byModel || []).length)} used</span>
        </div>
        ${topModels ? `<div class="list">${topModels}</div>` : '<div class="empty">No usage in the last 30 days.</div>'}
      </section>

      <section class="card">
        <div class="card-head">
          <h2>Provider status</h2>
          <span class="aside">click to inspect</span>
        </div>
        <div class="status-matrix">${matrix}</div>
      </section>
    </div>`;
}

/* ---------------- providers ---------------- */

function providerCard(p) {
  const s = statusMeta(p);
  const last = p.last;
  const note = !last
    ? 'Not checked yet'
    : last.status === 'live'
      ? last.warning || `${fmt.n(last.count)} model${last.count === 1 ? '' : 's'} listed · HTTP ${last.httpStatus}`
      : last.error || s.label;
  const noteCls = !last || last.status === 'live' ? (last?.warning ? 'warn' : 'muted') : 'bad';
  const history = (p.history || []).slice(-24);
  const uptime = history.length
    ? `<div class="uptime" title="Last ${history.length} checks">${history
        .map((h) => `<i class="${h.ok ? 'ok' : 'bad'}" title="${esc(fmt.ago(h.t))} · ${h.ok ? 'live' : 'failed'}${h.ms != null ? ` · ${fmt.ms(h.ms)}` : ''}"></i>`)
        .join('')}</div>`
    : '';

  return `<article class="card provider ${esc(s.cls)}" id="prov-${esc(p.id)}">
    <div class="p-head">
      <span class="dot ${esc(s.cls)}"></span>
      <div class="p-title">
        <h3 title="${esc(p.name)}">${esc(p.name)}</h3>
        <code title="${esc(p.baseURL)}">${esc(p.host)}</code>
      </div>
      <span class="pill ${esc(s.cls)}">${esc(s.label)}</span>
    </div>

    <div class="p-metrics">
      <div><span>Latency</span><b>${last ? fmt.ms(last.latencyMs) : '—'}</b></div>
      <div><span>Listed</span><b>${last ? fmt.n(last.count) : '—'}</b></div>
      <div><span>Catalog</span><b>${fmt.n(p.catalogCount)}</b></div>
      <div><span>Key</span><b class="k" title="${esc(keySourceLabel(p))}">${p.hasKey ? esc(p.keyHint) : p.keyOptional ? 'optional' : 'missing'}</b></div>
    </div>

    ${note ? `<p class="p-note ${noteCls}" title="${esc(note)}">${esc(note)}</p>` : ''}

    <div class="p-foot">
      <div style="display:flex;align-items:center;gap:9px;min-width:0">
        ${uptime}
        <span class="p-time">${last ? `${fmt.ago(last.checkedAt)}${last.httpStatus ? ` · HTTP ${last.httpStatus}` : ''}` : 'never checked'}</span>
      </div>
      <div class="p-actions">
        <button class="btn btn-sm" data-act="key" data-pid="${esc(p.id)}" title="Set a local API key override">Key</button>
        <button class="btn btn-sm" data-act="models" data-pid="${esc(p.id)}">Models</button>
        <button class="btn btn-sm btn-check" data-act="check" data-pid="${esc(p.id)}" ${state.checking.has(p.id) ? 'disabled' : ''}>${state.checking.has(p.id) ? 'Checking…' : 'Check'}</button>
      </div>
    </div>
  </article>`;
}

function renderProvidersView() {
  const el = $('#view-providers');
  el.innerHTML = `
    <div class="toolbar">
      <input class="input search" data-field="providerSearch" placeholder="Search provider, host, package…" value="${esc(state.providerSearch)}" />
      <select data-field="providerFilter">
        ${[
          ['all', 'All providers'],
          ['live', 'Live only'],
          ['issues', 'With issues'],
          ['untested', 'Not checked'],
          ['key', 'Key present'],
        ]
          .map(([v, l]) => `<option value="${v}" ${state.providerFilter === v ? 'selected' : ''}>${l}</option>`)
          .join('')}
      </select>
      <select data-field="providerSort">
        ${[
          ['default', 'Sort: name'],
          ['status', 'Sort: status'],
          ['latency', 'Sort: latency'],
        ]
          .map(([v, l]) => `<option value="${v}" ${state.providerSort === v ? 'selected' : ''}>${l}</option>`)
          .join('')}
      </select>
      <span class="spacer"></span>
      <span class="count" id="providerCount"></span>
      <button class="btn btn-sm" data-act="check-all" ${state.checkRunning ? 'disabled' : ''}>${state.checkRunning ? 'Checking…' : 'Check all'}</button>
    </div>
    <div id="providersGrid" class="providers"></div>`;
  renderProvidersGrid();
}

function renderProvidersGrid() {
  const grid = $('#providersGrid');
  if (!grid) return;

  const q = state.providerSearch.trim().toLowerCase();
  let list = state.providers.filter((p) => {
    if (q && !`${p.name} ${p.id} ${p.host} ${p.npm}`.toLowerCase().includes(q)) return false;
    const status = statusOf(p);
    if (state.providerFilter === 'live' && status !== 'live') return false;
    if (state.providerFilter === 'issues' && !(p.last && status !== 'live')) return false;
    if (state.providerFilter === 'untested' && p.last) return false;
    if (state.providerFilter === 'key' && !p.hasKey) return false;
    return true;
  });

  const rank = { live: 0, checking: 0, limited: 1, warn: 2, untested: 3, 'no-key': 3, unsupported: 3, blocked: 4, denied: 4, 'no-models': 4, down: 5, error: 5, timeout: 5, offline: 6 };
  if (state.providerSort === 'status') {
    list = [...list].sort((a, b) => (rank[statusOf(a)] ?? 9) - (rank[statusOf(b)] ?? 9) || a.name.localeCompare(b.name));
  } else if (state.providerSort === 'latency') {
    list = [...list].sort((a, b) => (a.last?.latencyMs ?? 1e9) - (b.last?.latencyMs ?? 1e9));
  }

  const count = $('#providerCount');
  if (count) count.textContent = `${list.length} / ${state.providers.length}`;

  grid.innerHTML = list.length ? list.map(providerCard).join('') : '<div class="empty">No providers match those filters.</div>';
}

/* ---------------- models ---------------- */

function renderModelsView() {
  const el = $('#view-models');
  if (!state.models) {
    el.innerHTML = loadingCard('Loading models…');
    loadModels();
    return;
  }

  updateHeader();

  el.innerHTML = `
    <div class="toolbar">
      <input class="input search" data-field="modelSearch" placeholder="Search model id, name or provider…" value="${esc(state.modelSearch)}" />
      <select data-field="modelProvider">
        <option value="all">All providers</option>
        ${state.providers
          .map((p) => `<option value="${esc(p.id)}" ${state.modelProvider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`)
          .join('')}
      </select>
      <select data-field="modelFilter">
        ${[
          ['all', 'All statuses'],
          ['live', 'Live (listed)'],
          ['verified', 'Verified by probe'],
          ['unlisted', 'Not served'],
          ['failed', 'Probe failed'],
          ['used', 'With recorded usage'],
        ]
          .map(([v, l]) => `<option value="${v}" ${state.modelFilter === v ? 'selected' : ''}>${l}</option>`)
          .join('')}
      </select>
      <select data-field="modelSort" aria-label="Sort models">
        ${[
          ['default', 'Sort: provider'],
          ['tps', 'Sort: TPS'],
          ['latency', 'Sort: response time'],
          ['tokens', 'Sort: tokens'],
          ['cost', 'Sort: cost'],
        ]
          .map(([v, l]) => `<option value="${v}" ${state.modelSort === v ? 'selected' : ''}>${l}</option>`)
          .join('')}
      </select>
      <span class="spacer"></span>
      <span class="count" id="modelCount"></span>
      <button class="btn btn-sm" data-act="refresh-metrics">Refresh metrics</button>
      <a class="btn btn-sm" href="/api/export" title="Download all-time usage by model">Export CSV</a>
    </div>
    <p class="metrics-note">All-time usage per provider and model. TPS counts output + reasoning tokens; end-to-end rates include the wait for the first token. Missing measurements show —.</p>
    <div id="modelsBody"></div>`;
  renderModelsBody();
}

function filterModels() {
  const q = state.modelSearch.trim().toLowerCase();
  const configured = new Set(state.providers.filter((p) => p.catalogCount > 0).map((p) => p.id));
  return state.models
    .filter((m) => {
      if (state.modelProvider !== 'all' && m.providerId !== state.modelProvider) return false;
      if (q && !`${m.id} ${m.name} ${m.providerName}`.toLowerCase().includes(q)) return false;
      if (state.modelFilter === 'live' && !m.listed) return false;
      if (state.modelFilter === 'verified' && !m.probe?.ok) return false;
      if (state.modelFilter === 'unlisted' && !(m.providerStatus === 'live' && !m.listed)) return false;
      if (state.modelFilter === 'failed' && !(m.probe && !m.probe.ok)) return false;
      if (state.modelFilter === 'used' && !m.usage?.messages) return false;
      return true;
    })
    .sort((a, b) => {
      if (state.modelSort !== 'default') {
        const value = (m) => state.modelSort === 'tps' ? modelSpeed(m.usage, m.probe).value
          : state.modelSort === 'latency' ? m.usage?.avgLatencyMs ?? (m.probe?.ok ? m.probe.latencyMs : null)
          : state.modelSort === 'tokens' ? m.usage?.total : m.usage?.cost;
        const av = value(a);
        const bv = value(b);
        if (av == null && bv != null) return 1;
        if (bv == null && av != null) return -1;
        if (av != null && bv != null && av !== bv) return state.modelSort === 'latency' ? av - bv : bv - av;
      }
      const ca = configured.has(a.providerId) ? 0 : 1;
      const cb = configured.has(b.providerId) ? 0 : 1;
      if (ca !== cb) return ca - cb;
      if (a.providerName !== b.providerName) return a.providerName.localeCompare(b.providerName);
      if (a.listed !== b.listed) return a.listed ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
}

function modelListedBadge(m) {
  if (m.providerStatus === 'untested') return { label: '—', cls: 'muted', title: 'Provider has not been checked yet' };
  if (m.providerStatus === 'checking') return { label: 'Checking', cls: 'checking', title: 'Provider check in progress' };
  if (m.providerStatus === 'live') {
    return m.listed
      ? { label: 'Live', cls: 'ok', title: 'Listed by the provider /models endpoint' }
      : { label: 'Not served', cls: 'muted', title: 'Configured locally but missing from /models' };
  }
  const s = STATUS[m.providerStatus] || { label: m.providerStatus, cls: 'warn' };
  return { label: s.label, cls: 'warn', title: 'Provider check failed, so model availability is unknown' };
}

function probeBadge(m) {
  const key = `${m.providerId}::${m.id}`;
  if (state.probing.has(key)) return `<span class="pill checking">Probing…</span>`;
  if (!m.probe) return '<span class="cell-muted">—</span>';
  if (m.probe.ok) {
    const tokens = m.probe.outputTokens ?? m.probe.usage?.completion_tokens ?? m.probe.usage?.output_tokens;
    const detail = tokens != null ? ` · ${fmt.n(tokens)} output tokens` : '';
    return `<span class="pill ok" title="${esc(`${m.probe.latencyMs} ms${detail} · reply: ${m.probe.reply || '(empty)'}`)}">${esc(fmt.ms(m.probe.latencyMs))}</span>`;
  }
  const reason = m.probe.error || STATUS[m.probe.status]?.label || 'failed';
  return `<span class="pill bad" title="${esc(reason)}">Failed</span>`;
}

function modelSpeed(usage, probe) {
  if (usage?.tps != null) return { value: usage.tps, label: 'streaming', samples: usage.generationMessages };
  if (usage?.e2eTps != null) return { value: usage.e2eTps, label: 'end-to-end', samples: usage.timedMessages };
  if (probe?.ok && probe.latencyMs > 0) {
    const tokens = probe.outputTokens ?? probe.usage?.completion_tokens ?? probe.usage?.output_tokens;
    const value = probe.e2eTps ?? (Number.isFinite(tokens) && tokens >= 0 ? tokens * 1000 / probe.latencyMs : null);
    if (value != null) return { value, label: 'probe · end-to-end', samples: 1 };
  }
  return { value: null, label: '', samples: 0 };
}

function performanceCells(usage, probe) {
  const speed = modelSpeed(usage, probe);
  const latency = usage?.avgLatencyMs ?? (probe?.ok ? probe.latencyMs : null);
  const latencyNote = usage?.p95LatencyMs != null ? `p95 ${fmt.ms(usage.p95LatencyMs)}` : probe?.ok ? 'last probe' : '';
  return `<td class="num cell-strong" title="${speed.samples ? `${fmt.n(speed.samples)} timed message${speed.samples === 1 ? '' : 's'}; total generated tokens / total measured seconds` : 'No valid timing and token measurements yet'}">
      ${fmt.tps(speed.value)}${speed.label ? `<div class="metric-detail">${esc(speed.label)}</div>` : ''}
    </td>
    <td class="num" title="${fmt.n(usage?.ttftMessages)} messages with first-token timing">${fmt.ms(usage?.avgTtftMs)}</td>
    <td class="num" title="${fmt.n(usage?.timedMessages)} messages with completion timing">
      ${fmt.ms(latency)}${latencyNote ? `<div class="metric-detail">${esc(latencyNote)}</div>` : ''}
    </td>`;
}

function modelUsageCells(usage) {
  const tokenTitle = usage ? `Input ${fmt.n(usage.input)} · output ${fmt.n(usage.output)} · reasoning ${fmt.n(usage.reasoning)} · cache read ${fmt.n(usage.cacheRead)} · cache write ${fmt.n(usage.cacheWrite)}` : 'No recorded usage';
  return `<td class="num cell-strong" title="${esc(tokenTitle)}">${usage ? fmt.c(usage.total) : '—'}
      ${usage ? `<div class="metric-detail">${fmt.c(usage.input)} in · ${fmt.c(usage.output)} out</div>` : ''}
    </td>
    <td class="num">${usage ? fmt.n(usage.messages) : '—'}</td>
    <td class="num" title="${usage ? `${fmt.usd(usage.avgCost)} average per message` : 'No recorded cost'}">${usage ? fmt.usd(usage.cost) : '—'}</td>
    <td class="num">${usage?.cacheHitRate != null ? fmt.pct(usage.cacheHitRate) : '—'}</td>`;
}

function metricHeaders() {
  return `<th class="num" title="Output + reasoning tokens per second; weighted by measured time">TPS</th>
    <th class="num" title="Average time to first token">TTFT</th>
    <th class="num" title="Average time from message creation to completion, with the 95th percentile below">Avg response</th>`;
}

function usageHeaders() {
  return `<th class="num" title="Total tokens; hover a value for the full breakdown">Tokens</th>
    <th class="num" title="Assistant messages recorded by OpenCode">Calls</th>
    <th class="num" title="Cost reported by OpenCode; hover a value for the average per message">Cost</th>
    <th class="num" title="Cache-read tokens / (input + cache-read tokens)">Cache hit</th>`;
}

function renderModelsBody() {
  const body = $('#modelsBody');
  if (!body || !state.models) return;

  const rows = filterModels();
  const shown = rows.slice(0, state.modelLimit);

  const count = $('#modelCount');
  if (count) {
    count.textContent = `${fmt.n(shown.length)} of ${fmt.n(rows.length)}${
      rows.length !== state.models.length ? ` · ${fmt.n(state.models.length)} total` : ''
    }`;
  }

  const table = `<div class="table-wrap" tabindex="0" role="region" aria-label="All-time model metrics">
    <table class="metrics-table">
      <thead>
        <tr>
          <th>Model</th>
          <th>Provider</th>
          <th>Listed</th>
          <th>Probe</th>
          ${metricHeaders()}
          ${usageHeaders()}
          <th class="num">Context</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${shown
          .map((m) => {
            const badge = modelListedBadge(m);
            const key = `${m.providerId}::${m.id}`;
            const busy = state.probing.has(key);
            return `<tr>
              <td class="model-cell">
                <div class="m-id">${esc(m.id)}</div>
                <div class="m-name">${esc(prettyModel(m.id))}${m.source === 'both' ? ' · configured' : ''}</div>
                ${m.releaseDate ? `<div class="m-name">Released ${esc(m.releaseDate)}</div>` : ''}
              </td>
              <td><span class="m-provider">${esc(m.providerName)}</span></td>
              <td><span class="pill ${badge.cls}" title="${esc(badge.title)}">${esc(badge.label)}</span></td>
              <td><div class="probe-cell">${probeBadge(m)}</div></td>
              ${performanceCells(m.usage, m.probe)}
              ${modelUsageCells(m.usage)}
              <td class="num">${m.context ? fmt.c(m.context) : '<span class="cell-muted">—</span>'}</td>
              <td class="num"><button class="btn btn-xs" data-act="probe" data-pid="${esc(m.providerId)}" data-mid="${esc(m.id)}" ${busy ? 'disabled' : ''}>Probe</button></td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
  </div>
  ${rows.length > shown.length ? `<div class="load-more"><button class="btn" data-act="more-models">Load ${Math.min(80, rows.length - shown.length)} more</button></div>` : ''}`;

  body.innerHTML = rows.length ? table : '<div class="empty">No models match those filters.</div>';
}

/* ---------------- usage ---------------- */

function statStrip(items) {
  return `<div class="stat-strip">${items
    .map(([label, value]) => `<div><span>${esc(label)}</span><b>${value}</b></div>`)
    .join('')}</div>`;
}

function shareBar(share, cls = '') {
  return `<div class="share ${cls}" title="${fmt.pct(share)} of window"><i style="width:${Math.max(1.2, (share || 0) * 100)}%"></i></div>`;
}

function renderUsageView() {
  const el = $('#view-usage');

  if (!state.usage || state.usage.range !== state.usageRange) {
    if (!state.usageLoading) {
      state.usageLoading = true;
      api(`/api/usage?range=${encodeURIComponent(state.usageRange)}`)
        .then((data) => {
          state.usage = data;
        })
        .catch((err) => toast(`Usage: ${err.message}`, 'bad'))
        .finally(() => {
          state.usageLoading = false;
          if (state.view === 'usage') renderUsageView();
        });
    }
    el.innerHTML = loadingCard('Reading usage from opencode.db…');
    return;
  }

  const u = state.usage;
  const t = u.totals;
  const days = u.series.length;

  const providerRows = u.byProvider
    .slice(0, 12)
    .map(
      (p) => `<tr>
        <td>
          <div>${esc(providerLabel(p.provider))}</div>
          ${providerLabel(p.provider) !== p.provider ? `<div class="m-name">${esc(p.provider)}</div>` : ''}
        </td>
        <td class="num cell-strong">${fmt.c(p.total)}</td>
        <td>${shareBar(p.share)}</td>
        <td class="num cell-muted">${fmt.usd(p.cost)}</td>
        <td class="num cell-muted">${fmt.n(p.messages)}</td>
      </tr>`,
    )
    .join('');

  const modelRows = u.byModel
    .map(
      (m) => `<tr>
        <td class="model-cell">
          <div class="m-id">${esc(prettyModel(m.model))}</div>
          <div class="m-name">${esc(m.model)}</div>
        </td>
        <td><span class="m-provider">${esc(providerLabel(m.provider))}</span></td>
        ${performanceCells(m)}
        ${modelUsageCells(m)}
        <td>${shareBar(m.share, 'blue')}</td>
      </tr>`,
    )
    .join('');

  const sessionRows = (u.sessions || [])
    .map(
      (s) => `<tr>
        <td><div class="title-clip" title="${esc(s.title)}">${esc(s.title)}</div></td>
        <td><span class="m-provider">${esc(prettyModel(s.model || '—'))}</span></td>
        <td><span class="cell-muted">${esc(providerLabel(s.provider))}</span></td>
        <td class="num">${fmt.c(s.input)}</td>
        <td class="num">${fmt.c(s.output)}</td>
        <td class="num cell-strong">${fmt.c(s.total)}</td>
        <td class="num cell-muted">${fmt.usd(s.cost)}</td>
        <td><span class="cell-muted">${esc(fmt.when(s.updated))}</span></td>
      </tr>`,
    )
    .join('');

  el.innerHTML = `
    <div class="toolbar">
      <div class="range-pills">
        ${[
          ['7d', '7 days'],
          ['30d', '30 days'],
          ['all', 'All time'],
        ]
          .map(([v, l]) => `<button data-act="range" data-range="${v}" class="${state.usageRange === v ? 'active' : ''}">${l}</button>`)
          .join('')}
      </div>
      <span class="spacer"></span>
      <span class="count">${fmt.n(u.messageCount)} assistant messages in window</span>
      <button class="btn btn-sm" data-act="refresh-metrics">Refresh metrics</button>
      <a class="btn btn-sm" href="/api/export" title="Download all-time usage by model">Export CSV</a>
    </div>

    ${
      !u.ok
        ? `<div class="notice"><span>⚠</span><div>Usage database unavailable: ${esc(u.error || 'unknown error')}<br /><span class="cell-muted">${esc(u.dbPath || '')}</span></div></div>`
        : ''
    }

    ${statStrip([
      ['Tokens', fmt.c(t.total)],
      ['Input', fmt.c(t.input)],
      ['Output', fmt.c(t.output)],
      ['Cache read', fmt.c(t.cacheRead)],
      ['Cost', fmt.usd(t.cost)],
      ['Cache hit', fmt.pct(t.cacheHitRate)],
    ])}

    <section class="card">
      <div class="card-head">
        <h2>Daily token usage</h2>
        <span class="aside">${esc(u.series[0]?.date || '')} → ${esc(u.series[u.series.length - 1]?.date || '')}${days > 60 ? ' · capped at 60 days' : ''}</span>
      </div>
      ${usageChart(u.series)}
      <div style="margin-top:12px">${legend()}</div>
    </section>

    <div class="usage-breakdowns">
      <section class="card">
        <div class="card-head"><h2>By provider</h2><span class="aside">${fmt.n(u.byProvider.length)}</span></div>
        ${
          providerRows
            ? `<div class="table-wrap"><table><thead><tr><th>Provider</th><th class="num">Tokens</th><th>Share</th><th class="num">Cost</th><th class="num">Calls</th></tr></thead><tbody>${providerRows}</tbody></table></div>`
            : '<div class="empty">No usage in this window.</div>'
        }
      </section>

      <section class="card">
        <div class="card-head"><h2>By model</h2><span class="aside">${fmt.n(u.byModel.length)} provider/model pairs</span></div>
        <p class="metrics-note">TPS counts output + reasoning tokens during streaming. End-to-end rates include the wait for the first token. TTFT is the average time to first token.</p>
        ${
          modelRows
            ? `<div class="table-wrap" tabindex="0" role="region" aria-label="Model metrics for selected range"><table class="metrics-table"><thead><tr><th>Model</th><th>Provider</th>${metricHeaders()}${usageHeaders()}<th>Share</th></tr></thead><tbody>${modelRows}</tbody></table></div>`
            : '<div class="empty">No usage in this window.</div>'
        }
      </section>
    </div>

    <section class="card" style="margin-top:14px">
      <div class="card-head"><h2>Sessions</h2><span class="aside">${fmt.n((u.sessions || []).length)} most recent</span></div>
      ${
        sessionRows
          ? `<div class="table-wrap"><table>
              <thead><tr><th>Session</th><th>Model</th><th>Provider</th><th class="num">Input</th><th class="num">Output</th><th class="num">Total</th><th class="num">Cost</th><th>Updated</th></tr></thead>
              <tbody>${sessionRows}</tbody>
            </table></div>`
          : '<div class="empty">No sessions in this window.</div>'
      }
    </section>`;
}

/* ---------------- actions ---------------- */

function pickLast(result) {
  return {
    status: result.status,
    ok: result.ok,
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    count: result.count,
    error: result.error,
    warning: result.warning || null,
    checkedAt: result.checkedAt,
    url: result.url,
  };
}

function applyProviderResult(id, result) {
  const p = state.providers.find((x) => x.id === id);
  if (!p) return;
  p.last = pickLast(result);
  p.history = result.history || p.history;
}

async function checkOne(id) {
  if (state.checking.has(id) || state.checkRunning) return;
  state.checking.add(id);
  refreshVisible();
  try {
    const result = await api('/api/check', { method: 'POST', body: { id } });
    applyProviderResult(id, result);
    const p = state.providers.find((x) => x.id === id);
    const label = STATUS[result.status]?.label || result.status;
    toast(`${p?.name || id}: ${label}${result.latencyMs != null ? ` · ${fmt.ms(result.latencyMs)}` : ''}${result.error ? ` — ${result.error}` : ''}`, result.ok ? 'ok' : 'bad');
    state.models = null;
  } catch (err) {
    toast(`Check failed: ${err.message}`, 'bad');
  } finally {
    state.checking.delete(id);
    refreshVisible();
  }
}

async function checkAll() {
  if (state.checkRunning) return;
  state.checkRunning = true;
  state.checkProgress = { done: 0, total: state.providers.length };
  state.checking = new Set(state.providers.map((p) => p.id));
  refreshVisible();

  try {
    const res = await fetch('/api/check-all', { method: 'POST' });
    if (!res.ok || !res.body) throw new Error(`Check stream failed (${res.status})`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === 'result') {
          applyProviderResult(event.id, event.result);
          state.checking.delete(event.id);
          state.checkProgress = { done: event.done, total: event.total };
          refreshVisible();
        } else if (event.type === 'done') {
          state.checkProgress = { done: event.total, total: event.total };
        }
      }
    }
  } catch (err) {
    toast(`Check all failed: ${err.message}`, 'bad');
  } finally {
    state.checkRunning = false;
    state.checkProgress = null;
    state.checking.clear();
    state.models = null;
    refreshVisible();
    const live = state.providers.filter((p) => p.last?.status === 'live').length;
    toast(`Checked ${state.providers.length} APIs · ${live} live`, live === state.providers.length ? 'ok' : 'warn');
  }
}

async function probeModelRow(pid, mid) {
  const key = `${pid}::${mid}`;
  if (state.probing.has(key)) return;
  state.probing.add(key);
  renderModelsBody();
  try {
    const result = await api('/api/probe', { method: 'POST', body: { id: pid, model: mid } });
    const row = state.models?.find((m) => m.providerId === pid && m.id === mid);
    if (row) row.probe = result;
    toast(
      result.ok
        ? `${prettyModel(mid)} verified · ${fmt.ms(result.latencyMs)}${result.e2eTps != null ? ` · ${fmt.tps(result.e2eTps)} end-to-end` : ''}`
        : `${prettyModel(mid)} failed: ${result.error || STATUS[result.status]?.label || 'unknown'}`,
      result.ok ? 'ok' : 'bad',
    );
  } catch (err) {
    toast(`Probe failed: ${err.message}`, 'bad');
  } finally {
    state.probing.delete(key);
    renderModelsBody();
  }
}

async function clearKeyOverride(id) {
  try {
    await api(`/api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeModal();
    await loadState();
    toast('Local key override removed', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function closeModal() {
  const modal = $('#modal');
  modal.hidden = true;
  modal.innerHTML = '';
}

function openKeyModal(pid) {
  const p = state.providers.find((x) => x.id === pid);
  if (!p) return;
  const modal = $('#modal');
  modal.innerHTML = `
    <div class="overlay" data-act="close-modal"></div>
    <div class="modal card" role="dialog" aria-modal="true">
      <h2>${esc(p.name)}</h2>
      <p class="sub">${esc(p.baseURL)}</p>
      <form id="keyForm">
        <label class="field-label">
          API key
          <span class="tag ${p.keySource === 'override' ? 'warn' : ''}">${esc(keySourceLabel(p))}</span>
        </label>
        <input type="password" name="key" placeholder="${p.hasKey ? 'Replace stored key…' : 'Paste API key…'}" autocomplete="off" spellcheck="false" />
        <p class="hint">Overrides live only on this machine in <code>data/state.json</code> and are sent only to this provider's endpoint.</p>
        <div class="modal-actions">
          ${p.keySource === 'override' ? `<button type="button" class="btn" data-act="clear-key" data-pid="${esc(p.id)}">Remove override</button>` : ''}
          <span class="spacer"></span>
          <button type="button" class="btn" data-act="close-modal">Cancel</button>
          <button type="submit" class="btn btn-primary">Save key</button>
        </div>
      </form>
    </div>`;
  modal.hidden = false;

  const form = $('#keyForm');
  const input = form.querySelector('input[name="key"]');
  input.focus();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const key = input.value.trim();
    if (!key) {
      toast('Paste a key first', 'warn');
      return;
    }
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      await api('/api/keys', { method: 'POST', body: { id: p.id, key } });
      closeModal();
      await loadState();
      toast(`Key saved for ${p.name}`, 'ok');
      checkOne(p.id);
    } catch (err) {
      toast(err.message, 'bad');
      submit.disabled = false;
    }
  });
}

async function reloadConfig() {
  try {
    const res = await api('/api/reload', { method: 'POST' });
    state.models = null;
    state.usage = null;
    await loadState();
    toast(`Config reloaded · ${res.providerCount} providers`, 'ok');
  } catch (err) {
    toast(`Reload failed: ${err.message}`, 'bad');
  }
}

/* ---------------- auto check ---------------- */

function stopAuto() {
  if (state.autoTimer) clearInterval(state.autoTimer);
  state.autoTimer = null;
}

function startAuto() {
  stopAuto();
  state.autoTimer = setInterval(() => {
    if (!document.hidden) checkAll();
  }, 10 * 60 * 1000);
}

/* ---------------- wiring ---------------- */

function wire() {
  document.addEventListener('click', (event) => {
    const nav = event.target.closest('[data-view]');
    if (nav) {
      event.preventDefault();
      setView(nav.dataset.view);
      return;
    }

    const el = event.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;

    if (act === 'check') checkOne(el.dataset.pid);
    else if (act === 'check-all') checkAll();
    else if (act === 'probe') probeModelRow(el.dataset.pid, el.dataset.mid);
    else if (act === 'refresh-metrics') {
      if (state.view === 'models') loadModels();
      else {
        state.usage = null;
        renderUsageView();
      }
    }
    else if (act === 'models') {
      state.modelProvider = el.dataset.pid;
      state.modelSearch = '';
      state.modelFilter = 'all';
      state.modelLimit = 80;
      setView('models');
    } else if (act === 'go-provider') {
      setView('providers');
      requestAnimationFrame(() => document.getElementById(`prov-${el.dataset.pid}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    } else if (act === 'key') openKeyModal(el.dataset.pid);
    else if (act === 'close-modal') closeModal();
    else if (act === 'clear-key') clearKeyOverride(el.dataset.pid);
    else if (act === 'range') {
      state.usageRange = el.dataset.range;
      state.usage = null;
      renderUsageView();
    } else if (act === 'more-models') {
      state.modelLimit += 80;
      renderModelsBody();
    }
  });

  document.addEventListener('input', (event) => {
    const field = event.target.dataset?.field;
    if (!field) return;
    state[field] = event.target.value;
    if (field === 'providerSearch') renderProvidersGrid();
    if (field === 'modelSearch') {
      state.modelLimit = 80;
      renderModelsBody();
    }
  });

  document.addEventListener('change', (event) => {
    const field = event.target.dataset?.field;
    if (!field) return;
    state[field] = event.target.value;
    if (field === 'providerFilter' || field === 'providerSort') renderProvidersGrid();
    if (field === 'modelProvider' || field === 'modelFilter' || field === 'modelSort') {
      state.modelLimit = 80;
      renderModelsBody();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeModal();
  });

  $('#checkAllBtn').addEventListener('click', checkAll);
  $('#reloadBtn').addEventListener('click', reloadConfig);

  const autoToggle = $('#autoToggle');
  autoToggle.checked = state.auto;
  autoToggle.addEventListener('change', () => {
    state.auto = autoToggle.checked;
    localStorage.setItem('tokendeck:auto', state.auto ? '1' : '0');
    if (state.auto) {
      startAuto();
      toast('Auto-check every 10 minutes enabled', 'ok');
    } else {
      stopAuto();
      toast('Auto-check disabled');
    }
  });

  window.addEventListener('hashchange', () => {
    const view = location.hash.replace('#', '');
    if (view && view !== state.view) setView(view);
  });
}

async function init() {
  wire();

  const initial = location.hash.replace('#', '');
  state.view = ['overview', 'providers', 'models', 'usage'].includes(initial) ? initial : 'overview';
  $$('.nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));

  try {
    await loadState();
  } catch (err) {
    $('#view-overview').innerHTML = `<div class="card loading" style="color:var(--bad)">Could not load TokenDeck: ${esc(err.message)}<br /><span class="cell-muted">Is the server running? Check the terminal output.</span></div>`;
    return;
  }

  const last = lastCheckAt();
  const stale = !last || Date.now() - new Date(last).getTime() > 5 * 60 * 1000;
  if (state.auto) {
    startAuto();
    if (stale) setTimeout(checkAll, 600);
  }

  setInterval(() => {
    if (document.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
    if (state.view === 'providers') renderProvidersGrid();
    if (state.view === 'overview') renderOverview();
    if (state.view === 'models') loadModels();
    if (state.view === 'usage' && !state.usageLoading) {
      state.usage = null;
      renderUsageView();
    }
  }, 60_000);
}

init();
