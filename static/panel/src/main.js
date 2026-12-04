import { evaluateIssueReadiness, evaluateProjectReadiness } from '../../../src/engine.js';

export const inForge = typeof window !== 'undefined' && window.parent !== window;

// Bridge 7 reads the host handshake during module initialization. A lazy, bundled
// import lets a standalone preview run without installing a fake bridge on window.
async function loadPanelBridge() {
  const { invoke, router } = await import('@forge/bridge');
  return { invoke, router };
}

const previewStore = 'shipguard-context:preview:v1';
const fixtures = [
  { key: 'SHIP-1', summary: 'Payments settlement v4.2 idempotency migration',
    status: 'In Review', priority: 'High', assignee: 'Maya Chen', labels: ['release-v4.2', 'pr-approved'],
    description: 'Acceptance criteria: integration tests green. Canary soak 15m. Rollback via feature flag.',
    linked: ['settlement'] },
  { key: 'SHIP-2', summary: 'Rotate OAuth2 JWKS signing keys in production auth gateway',
    status: 'In Progress', priority: 'Highest', assignee: 'Alex Park', labels: ['security-sensitive', 'auth'],
    description: 'Pending security review sign-off.', blockedBy: 'SHIP-3', discovered: ['checkout', 'keys'] },
  { key: 'SHIP-3', summary: 'P1 blocker: Postgres pool saturation',
    status: 'To Do', priority: 'Highest', assignee: 'Sam Rivera', labels: ['blocker', 'database'],
    type: 'Bug', description: 'Load test the connection pool under peak checkout traffic.',
    blocks: 'SHIP-2', discovered: ['checkout'] },
  { key: 'SHIP-4', summary: 'Roll out adaptive rate limits at the edge gateway',
    status: 'In Review', priority: 'Medium', assignee: 'Iris Lin', labels: ['edge', 'rate-limiter'],
    description: 'Canary rollout for the edge gateway.', discovered: ['gateway'] },
  { key: 'SHIP-5', summary: 'Auto-prorate enterprise seat upgrades in billing worker',
    status: 'In Progress', priority: 'High', assignee: 'Noah Patel', labels: ['billing'],
    description: 'Acceptance criteria: proration math verified for annual upgrades.' },
  { key: 'SHIP-6', summary: 'Move event replay workers to the regional queue',
    status: 'Ready for Release', priority: 'Medium', assignee: 'Leah Kim', labels: ['events', 'pr-approved'],
    description: 'Acceptance criteria: verify ordered delivery in staging.', linked: ['replay'] },
];

const previewDocs = {
  settlement: ['Runbook: Payments settlement rollout & rollback', 'Disable the migration flag, drain in-flight settlements, then reconcile duplicate payment IDs before resuming the worker.'],
  checkout: ['Postmortem INC-402: Checkout webhook timeout storm', 'Webhook retries exhausted the database pool. Verify connection limits and retry backoff under production-equivalent load.'],
  keys: ['ADR-018: Signing key overlap at the auth gateway', 'Publish the new public key before changing the active signer. Keep the previous key available through the token expiry window.'],
  gateway: ['Runbook: Edge gateway rate limiter rollout', 'Canary the new limits in one region. Watch rejected requests and restore the previous limit if valid traffic is throttled.'],
  replay: ['Runbook: Regional event replay', 'Pause consumers, record the last acknowledged offset and restore the original queue binding before replaying the backlog.'],
};

function documentUrl(id) {
  const url = new URL(window.location.href);
  url.searchParams.set('document', id);
  url.hash = '';
  return url.href;
}

let memory = { records: {}, history: [], briefs: {}, sequence: 10041 };
function readPreview() {
  try {
    const saved = localStorage.getItem(previewStore);
    if (saved) memory = JSON.parse(saved);
  } catch { /* Browser storage can be unavailable for a local file. */ }
  return memory;
}

function previewIssue(key, state) {
  const seed = fixtures.find(item => item.key === key);
  if (!seed) throw new Error('Issue unavailable in the SHIP preview.');
  const fields = item => ({
    summary: item.summary, status: { name: item.status, statusCategory: { key: 'indeterminate' } },
    priority: { name: item.priority },
  });
  const links = [];
  for (const [relation, targetKey] of [['inwardIssue', seed.blockedBy], ['outwardIssue', seed.blocks]]) {
    if (!targetKey) continue;
    const target = fixtures.find(item => item.key === targetKey);
    links.push({ type: { name: 'Blocks' }, [relation]: { key: target.key, fields: fields(target) } });
  }
  const doc = id => ({ title: previewDocs[id][0], url: documentUrl(id) });
  const linked = (seed.linked || []).map(doc);
  for (const brief of Object.values(state.briefs)) {
    if (brief.issueKey === key) linked.push({ title: brief.title, url: documentUrl(brief.id) });
  }
  return evaluateIssueReadiness({
    issue: { key, fields: { ...fields(seed), description: seed.description, labels: seed.labels,
      assignee: { displayName: seed.assignee }, issuetype: { name: seed.type || 'Task' }, issuelinks: links } },
    remoteLinks: linked.map(object => ({ object })),
    discoveredDocs: (seed.discovered || []).map(doc),
    auditRecord: state.records[key],
  });
}

// Only standalone pages use this adapter. The preview stores action history and
// brief snapshots on this origin so a reload can reopen the same decision.
function previewInvoke(name, payload = {}) {
  const state = readPreview();
  if (name === 'getProjectAudit') {
    const reports = fixtures.map(item => previewIssue(item.key, state));
    return { ...evaluateProjectReadiness('SHIP', reports), recentAudits: state.history.slice(0, 8) };
  }
  const issueKey = payload.issueKey || new URLSearchParams(location.search).get('issue') || 'SHIP-2';
  const report = previewIssue(issueKey, state);
  if (name === 'getIssueAudit') return report;
  const record = { issueKey, verdict: report.verdict, score: report.score,
    securityApproved: Boolean(report.auditRecord?.securityApproved), recordedAt: new Date().toISOString() };
  const id = String(++state.sequence);
  let result;
  if (name === 'recordSecuritySignoff') {
    record.securityApproved = payload.approved;
    record.action = payload.approved ? 'security_signoff_granted' : 'security_signoff_revoked';
    record.note = payload.note || 'Security review updated.';
    state.records[issueKey] = record;
    result = previewIssue(issueKey, state);
    record.score = result.score;
    record.verdict = result.verdict;
  } else if (name === 'publishBriefComment') {
    Object.assign(record, { action: 'comment_published', commentId: id, note: payload.note || 'Posted gate comment.' });
    result = { report, commentId: id, record };
  } else if (name === 'createConfluenceBrief') {
    const title = `Release gate brief · ${issueKey} · ${id}`;
    const pageUrl = documentUrl(id);
    state.briefs[id] = { id, title, issueKey, summary: report.summary, verdict: report.verdict,
      score: report.score, checks: report.checks, recordedAt: record.recordedAt };
    Object.assign(record, { action: 'confluence_brief_created', pageId: id, pageUrl, note: title });
    result = { pageId: id, title, pageUrl, record };
  } else {
    throw new Error('Unknown preview action.');
  }
  state.records[issueKey] = record;
  state.history = [record, ...state.history].slice(0, 25);
  try { localStorage.setItem(previewStore, JSON.stringify(state)); } catch { /* Retain in memory for this session. */ }
  return result;
}

export function connect(loadBridge) {
  async function request(name, payload) {
    if (!inForge) {
      // Serialize preview writes from two open tabs on browsers with Web Locks.
      if (navigator.locks && !['getIssueAudit', 'getProjectAudit'].includes(name)) {
        return navigator.locks.request(previewStore, () => previewInvoke(name, payload));
      }
      return previewInvoke(name, payload);
    }
    const { invoke } = await loadBridge();
    return invoke(name, payload);
  }
  async function openExternal(value) {
    const url = safeUrl(value);
    if (!url) return;
    if (inForge) {
      try {
        const { router } = await loadBridge();
        await router.open(url);
        return;
      } catch { /* A host without router support can still open absolute web links. */ }
    }
    // Relative Confluence links need the host site's origin, never the resource CDN.
    const fallback = url.startsWith('/') ? new URL(url, document.referrer || window.location.href).href : url;
    window.open(fallback, '_blank', 'noopener,noreferrer');
  }
  return { request, openExternal };
}

function safeUrl(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\u0000-\u001f\\]/.test(value)) return '';
  if (/^\/(?!\/)/.test(value) && inForge) return value;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    if (!inForge && url.protocol === 'file:' && location.protocol === 'file:' &&
      url.pathname === location.pathname && url.host === location.host && url.searchParams.has('document')) return url.href;
  } catch { /* Render a plain title for an invalid or unavailable URL. */ }
  return '';
}

export function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
}
const h = escapeHtml;
export const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
export const tone = status => ({ SHIP: 'pass', PASS: 'pass', HOLD: 'warn', WARN: 'warn', BLOCK: 'fail', FAIL: 'fail' })[status] || 'neutral';

const paths = {
  shield: '<path d="M12 2.8 20 6v6c0 4.8-4.1 7.6-8 9.2C8.1 19.6 4 16.8 4 12V6z"/><path d="m8.6 11.8 2.2 2.2 4.7-5"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.5 8a7 7 0 0 1 11.7-3l2.8 3M4 16l2.8 3A7 7 0 0 0 18.5 16"/>',
  arrow: '<path d="M6 18 18 6M7 6h11v11"/>',
  comment: '<path d="M4 4.5h16v12H10l-5 4v-4H4z"/>',
  doc: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6"/>',
  link: '<path d="m10 13 4-4M8.5 15.5 7 17a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0m2 8a3.5 3.5 0 0 0 5 0l4-4a3.5 3.5 0 0 0-5-5l-1.5 1.5"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M3 6h1M3 12h1M3 18h1"/>',
  audit: '<path d="M4 11a8 8 0 1 1 2 6M4 5v6h6m2-5v6l4 2"/>',
  next: '<path d="m9 6 6 6-6 6"/>',
};
export function icon(name) {
  return `<svg aria-hidden="true" class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
}
export function badge(status) {
  return `<span class="badge ${tone(status)}"><i></i>${h(status)}</span>`;
}
export function clock(value, withDate = false) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const options = { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' };
  if (withDate) Object.assign(options, { month: 'short', day: 'numeric' });
  return date.toLocaleString(undefined, options);
}
export function actionLabel(action) {
  return ({ security_signoff_granted: 'Security sign-off approved', security_signoff_revoked: 'Security sign-off revoked',
    comment_published: 'Gate comment posted', confluence_brief_created: 'Confluence brief created' })[action] || action || 'Audit recorded';
}
export function modeLabel(stamp) {
  return inForge ? `<span class="mode">Live · <time>${h(clock(stamp))}</time></span>` : '<span class="mode">Preview</span>';
}
export function refreshButton(label, busy) {
  return `<button type="button" class="button refresh" data-action="refresh" ${busy ? 'disabled' : ''}>${icon('refresh')}${h(label)}</button>`;
}
export function externalLink(title, url) {
  const safe = safeUrl(url);
  if (!safe) return h(title);
  return `<a data-external href="${h(safe)}" target="_blank" rel="noopener noreferrer">${h(title)} ${icon('arrow')}</a>`;
}

export function dependencies(report, always = false) {
  const groups = [['Blocked by', report.openBlockers], ['Blocking downstream', report.blockingOthers]];
  if (!always && groups.every(([, items]) => !items.length)) return '';
  return `<section class="dependencies" aria-label="Dependency chain">${groups.map(([label, items]) => {
    if (!items.length) return '';
    return `<div class="dependency"><h3>${icon('link')}${label}</h3>${items.map(item =>
      `<p><b class="mono">${h(item.key)}</b> ${h(item.summary)} <span class="meta">· ${h([item.priority, item.status].filter(Boolean).join(' · '))}</span></p>`).join('')}</div>`;
  }).join('')}${groups.every(([, items]) => !items.length) ? '<p class="quiet">No open dependencies.</p>' : ''}</section>`;
}

export function gates(report, busy, compact = false, readOnly = false) {
  return `<section class="detail-section"><div class="section-title"><h2>Engineering gates</h2>
    <span class="meta mono">${report.checks.filter(check => check.status === 'PASS').length}/${report.checks.length} pass</span></div>
    <ul class="gates">${report.checks.map(check => {
      const granted = report.auditRecord?.securityApproved;
      const signoff = !readOnly && check.id === 'security' && (check.status === 'FAIL' || granted)
        ? `<button type="button" class="text-button" data-action="signoff" ${busy ? 'disabled' : ''}>${granted ? 'Revoke Sign-off' : 'Approve Security Sign-off'}</button>` : '';
      const line = `<span class="gate-name">${h(check.label)}</span>${badge(check.status)}<span class="points">${number(check.score)}/${number(check.weight)}</span>`;
      const evidence = `<p class="evidence">${h(check.detail)}</p>${check.action ? `<p class="remedy">${h(check.action)}</p>` : ''}`;
      return compact ? `<li><details data-check="${h(check.id)}"><summary class="gate-line">${line}</summary>${evidence}</details>${signoff}</li>`
        : `<li><div class="gate-line">${line}</div>${evidence}${signoff}</li>`;
    }).join('')}</ul></section>`;
}

export function documents(report) {
  const docs = [...report.linkedDocs.map(doc => [doc, 'Linked']), ...report.suggestedDocs.map(doc => [doc, 'Discovered'])];
  return `<section class="detail-section"><div class="section-title"><h2>Confluence context</h2>
    <span class="meta mono">${docs.length}</span></div>${docs.length ? `<ul class="docs">${docs.map(([doc, source]) =>
      `<li><span class="kind">${h(String(doc.kind || 'doc').toUpperCase())}</span><span>${externalLink(doc.title, doc.url)}</span><small>${source}</small></li>`).join('')}</ul>` :
    '<p class="quiet">No linked or discovered documents.</p>'}</section>`;
}

export function actionForm(note, busy) {
  return `<div class="actions"><label for="review-note">Reviewer note <span class="meta">(optional)</span></label>
    <input id="review-note" placeholder="Add release reviewer note (optional)..." value="${h(note)}" ${busy ? 'disabled' : ''}>
    <div class="buttons"><button class="button primary" data-action="comment" ${busy ? 'disabled' : ''}>${icon('comment')}Post Gate Comment</button>
    <button class="button" data-action="brief" ${busy ? 'disabled' : ''}>${icon('doc')}Create Confluence Brief</button></div></div>`;
}

export function notice(message) {
  if (!message) return '';
  return `<p class="notice ${message.error ? 'error' : ''}" role="${message.error ? 'alert' : 'status'}">${h(message.text)}
    ${message.url ? externalLink('Open Confluence Brief', message.url) : ''}</p>`;
}
export async function writeDecision(request, action, report, note) {
  const issueKey = report.issueKey;
  if (action === 'brief') {
    const result = await request('createConfluenceBrief', { issueKey });
    return { text: `Created Confluence brief for ${issueKey}.`, url: result.pageUrl };
  }
  if (action === 'comment') {
    const result = await request('publishBriefComment', { issueKey, note });
    return { text: `Posted comment #${result.commentId} to ${issueKey}.` };
  }
  const approved = !report.auditRecord?.securityApproved;
  await request('recordSecuritySignoff', { issueKey, approved, note });
  return { text: `Security sign-off ${approved ? 'approved' : 'revoked'} for ${issueKey}.` };
}

// Preview links open actual local reading views, including a snapshot of the
// checks at publication time. They make no request to Jira or Confluence.
export function showPreviewDocument(root) {
  const id = new URLSearchParams(location.search).get('document');
  if (inForge || !id) return false;
  const doc = Object.hasOwn(previewDocs, id) && previewDocs[id];
  const brief = readPreview().briefs[id];
  const title = doc?.[0] || brief?.title || 'Document unavailable';
  document.title = title;
  root.innerHTML = `<article class="reader"><span class="mode">Preview</span><h1>${h(title)}</h1>
    ${doc ? `<p>${h(doc[1])}</p>` : brief?.checks ? `<p>${h(brief.summary)}</p><p>${badge(brief.verdict)} <b class="mono">${number(brief.score)}/100</b> · <time>${h(clock(brief.recordedAt, true))}</time></p>${gates(brief, false, false, true)}` : '<p>This document is unavailable in this browser.</p>'}</article>`;
  return true;
}

function ring(report) {
  return `<div class="ring ${tone(report.verdict)}" aria-label="Readiness score ${number(report.score)} out of 100">
    <svg viewBox="0 0 80 80" aria-hidden="true"><circle class="track" cx="40" cy="40" r="36"/><circle class="arc" cx="40" cy="40" r="36" pathLength="100" stroke-dasharray="${number(report.score)} 100"/></svg>
    <span><b>${number(report.score)}</b><small>/100</small></span></div>`;
}

async function startPanel(root) {
  if (showPreviewDocument(root)) return;
  const { request, openExternal } = connect(loadPanelBridge);
  let report, message, readError;
  let busy = false;
  let note = '';
  function render() {
    if (!report) {
      root.innerHTML = `<div class="initial" role="status">${readError ? notice({ text: readError, error: true }) : 'Loading issue audit…'}
        ${readError ? refreshButton('Re-evaluate', busy) : ''}</div>`;
      return;
    }
    const record = report.auditRecord;
    root.innerHTML = `<header class="verdict-bar">${ring(report)}<div class="verdict-info"><div class="verdict-line">${badge(report.verdict)}
      <span class="risk">${h(report.riskTier)} RISK</span></div><div class="issue-meta"><b class="mono">${h(report.issueKey)}</b> · ${h(report.status)}</div></div>
      <div class="panel-tools">${modeLabel(report.evaluatedAt)}${refreshButton('Re-evaluate', busy)}</div></header>
      <h1 class="issue-summary">${h(report.summary)}</h1>${dependencies(report)}${gates(report, busy)}${documents(report)}
      ${actionForm(note, busy)}${notice(message)}${readError ? notice({ text: readError, error: true }) : ''}
      ${record ? `<footer class="last-audit">Last Audit Record · ${h(actionLabel(record.action))} · <time>${h(clock(record.recordedAt, true))}</time></footer>` : ''}`;
  }
  async function run(action) {
    if (busy) return;
    const restoreFocus = document.activeElement?.dataset.action === action;
    busy = true;
    readError = '';
    message = null;
    render();
    try {
      if (action !== 'refresh') {
        message = await writeDecision(request, action, report, note.trim());
        if (action !== 'brief') note = '';
      }
      report = await request('getIssueAudit');
    } catch (error) {
      readError = message ? `Action saved. Refresh to reload the audit. ${error.message}` : error.message || 'Could not load the audit.';
    } finally {
      busy = false;
      render();
      if (restoreFocus && document.activeElement === document.body) {
        root.querySelector(`[data-action="${action}"]`)?.focus({ preventScroll: true });
      }
    }
  }
  root.addEventListener('input', event => { if (event.target.id === 'review-note') note = event.target.value; });
  root.addEventListener('click', event => {
    const link = event.target.closest('a[data-external]');
    if (link) { event.preventDefault(); void openExternal(link.getAttribute('href')); return; }
    const button = event.target.closest('button[data-action]');
    if (button) void run(button.dataset.action);
  });
  await run('refresh');
}

const panel = document.getElementById('issue-panel');
if (panel) void startPanel(panel);
