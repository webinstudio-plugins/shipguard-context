import {
  connect, escapeHtml as h, icon, badge, tone, number, clock, modeLabel, refreshButton,
  actionLabel, dependencies, gates, documents, actionForm, notice, writeDecision, showPreviewDocument,
} from '../../panel/src/main.js';

// Both resources ship their own self-contained bundle. The inspector uses the
// same gate, document, and write-action renderers as the embedded issue panel.
async function loadConsoleBridge() {
  const { invoke, router } = await import('@forge/bridge');
  return { invoke, router };
}
const { request, openExternal } = connect(loadConsoleBridge);
const root = document.getElementById('project-console');
const verdicts = ['All', 'Block', 'Hold', 'Ship'];
let project;
let selectedKey = '';
let filter = 'All';
let query = '';
let sort = 'risk';
let busy = false;
let message;
let readError = '';
const notes = new Map();

function commandBar() {
  return `<header><div class="command"><div class="product"><span class="brand-mark">${icon('shield')}</span>
    <h1>ShipGuard Context</h1><span class="project-pill">${h(project.projectKey)}</span></div>
    <div class="command-tools"><span class="capabilities">Rovo Reviewer <i>·</i> Forge MCP</span>
    ${refreshButton('Refresh Audit', busy)}</div></div>
    <div class="page-title"><div><h2>Release readiness</h2>${badge(project.projectVerdict)}</div>
    ${modeLabel(project.evaluatedAt)}</div></header>`;
}

function metrics() {
  const { averageScore, counts, totalOpenBlockers, totalIssues, missingRunbooks } = project;
  const backed = totalIssues - missingRunbooks;
  let offset = 0;
  const segments = ['SHIP', 'HOLD', 'BLOCK'].map(verdict => {
    const width = totalIssues ? 100 * counts[verdict] / totalIssues : 0;
    const x = offset;
    offset += width;
    return `<rect class="${tone(verdict)}" x="${x}" width="${width}" height="4"/>`;
  }).join('');
  return `<section class="metrics" aria-label="Project metrics">
    <div class="metric"><h3>Release Score</h3><div class="metric-value">${number(averageScore)}<small>/100</small></div>
    <progress class="wide-progress" max="100" value="${number(averageScore)}" aria-label="Release score"></progress></div>
    <div class="metric breakdown"><h3>Queue Breakdown</h3><div class="counts">${['SHIP','HOLD','BLOCK'].map(verdict =>
      `<div><b>${number(counts[verdict])}</b><small class="${tone(verdict)}">${verdict}</small></div>`).join('')}</div>
    <svg class="segments" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">${segments}</svg></div>
    <div class="metric"><h3>Open Blockers</h3><div class="metric-value">${number(totalOpenBlockers)}</div><small>Unresolved dependency links</small></div>
    <div class="metric"><h3>Runbook Coverage</h3><div class="metric-value">${number(backed)}<small>/${number(totalIssues)}</small></div><small>Issues backed by runbooks</small></div></section>`;
}

function toolbar() {
  return `<div class="toolbar"><div class="segments-control" role="group" aria-label="Filter by verdict">${verdicts.map(value => {
    const count = value === 'All' ? project.totalIssues : project.counts[value.toUpperCase()];
    return `<button class="filter" data-filter="${value}" aria-pressed="${value === filter}">${value} <span class="mono">${number(count)}</span></button>`;
  }).join('')}</div><div class="search-sort"><label class="search">${icon('search')}
    <input id="search" type="search" placeholder="Search issues…" aria-label="Search by key, summary, assignee or label" value="${h(query)}"></label>
    <select id="sort" aria-label="Sort issues">${[['risk','Risk priority'],['score','Lowest score'],['key','Issue key']].map(([value, label]) =>
      `<option value="${value}" ${sort === value ? 'selected' : ''}>${label}</option>`).join('')}</select></div></div>`;
}

function matchingIssues() {
  const term = query.trim().toLowerCase();
  const issues = project.issues.filter(issue =>
    (filter === 'All' || issue.verdict === filter.toUpperCase()) &&
    [issue.issueKey, issue.summary, issue.assignee, ...issue.labels].some(value => String(value).toLowerCase().includes(term))
  );
  // The engine already orders risk priority by hard verdict, then ascending score.
  const byKey = (a, b) => a.issueKey.localeCompare(b.issueKey, undefined, { numeric: true });
  if (sort === 'score') issues.sort((a, b) => a.score - b.score || byKey(a, b));
  if (sort === 'key') issues.sort(byKey);
  return issues;
}
function queue(issues) {
  const rows = issues.map(issue => {
    const selected = issue.issueKey === selectedKey;
    return `<tr class="${selected ? 'selected' : ''}" data-issue="${h(issue.issueKey)}">
      <td class="verdict-cell">${badge(issue.verdict)}</td>
      <td class="issue-cell"><button type="button" class="issue-key" data-select="${h(issue.issueKey)}" aria-current="${selected}" aria-label="Inspect ${h(issue.issueKey)}">${h(issue.issueKey)}</button>
      <div class="row-summary">${h(issue.summary)}</div><div class="row-meta">${h([issue.status, issue.priority, issue.assignee].join(' · '))}</div></td>
      <td class="score-cell"><span class="mono">${number(issue.score)}<small>/100</small></span>
      <progress class="${tone(issue.verdict)}" value="${number(issue.score)}" max="100" aria-label="Issue score"></progress></td>
      <td class="numeric-cell" data-label="Blockers"><span class="${issue.openBlockers.length ? 'block-count' : 'zero'}">${issue.openBlockers.length}</span></td>
      <td class="numeric-cell" data-label="Runbooks">${number(issue.runbookCount)}</td></tr>`;
  }).join('');
  return `<section class="queue" aria-label="Release queue"><div class="workspace-heading"><h2>${icon('list')}Release queue</h2><span class="meta"><span class="mono">${issues.length}</span> issues</span></div>
    ${rows ? `<table class="queue-table"><thead><tr><th>Verdict</th><th>Issue</th><th>Score</th><th>Blockers</th><th>Runbooks</th></tr></thead><tbody>${rows}</tbody></table>` :
      `<div class="empty"><h3>${project.totalIssues ? 'No matching issues' : 'Release queue is empty'}</h3>
      ${query || filter !== 'All' ? '<button class="text-button" data-action="clear">Clear filters</button>' : ''}</div>`}</section>`;
}
function inspector(issue) {
  if (!issue) return '<aside class="inspector empty"><h2>Issue inspector</h2><p>Select an issue to inspect its release gates.</p></aside>';
  return `<aside class="inspector" aria-label="Issue inspector"><div class="workspace-heading"><h2>${icon('shield')}Issue inspector</h2>
    <span class="meta mono">${h(issue.issueKey)}</span></div><div class="inspector-body">
    <header class="issue-head"><div class="inspector-verdict">${badge(issue.verdict)}<span class="risk">${h(issue.riskTier)} RISK</span>
    <span class="inspector-score">${number(issue.score)}<small>/100</small></span></div>
    <h3>${h(issue.summary)}</h3><p>${h([issue.status, issue.priority, issue.assignee].join(' · '))}</p></header>
    ${dependencies(issue, true)}${gates(issue, busy, true)}${documents(issue)}
    <section class="detail-section"><div class="section-title"><h2>Required remediations</h2></div>
    ${issue.remediations.length ? `<ol class="steps">${issue.remediations.map(item => `<li>${h(item.step)}</li>`).join('')}</ol>` : '<p class="quiet">All release gates satisfied.</p>'}</section>
    ${actionForm(notes.get(issue.issueKey) || '', busy)}${message?.issueKey === issue.issueKey ? notice(message) : ''}</div></aside>`;
}
function history() {
  const audits = project.recentAudits || [];
  return `<section class="history"><div class="workspace-heading"><h2>${icon('audit')}Audit trail</h2><span class="meta"><span class="mono">${audits.length}</span> recent</span></div>
    ${audits.length ? `<table class="history-table"><thead><tr>${['Recorded at','Issue','Action','Verdict','Score','Note'].map(label => `<th>${label}</th>`).join('')}</tr></thead>
    <tbody>${audits.map(record => `<tr><td data-label="Recorded at"><time>${h(clock(record.recordedAt, true))}</time></td><td data-label="Issue" class="mono">${h(record.issueKey)}</td>
    <td data-label="Action">${h(actionLabel(record.action))}</td><td data-label="Verdict">${record.verdict ? badge(record.verdict) : '—'}</td>
    <td data-label="Score" class="mono">${record.score == null ? '—' : number(record.score) + '/100'}</td><td data-label="Note">${h(record.note || '—')}</td></tr>`).join('')}</tbody></table>` :
      '<p class="history-empty">No actions recorded yet.</p>'}</section>`;
}

function renderWorkspace() {
  const issues = matchingIssues();
  if (!issues.some(issue => issue.issueKey === selectedKey)) selectedKey = issues[0]?.issueKey || '';
  const issue = issues.find(item => item.issueKey === selectedKey);
  root.querySelector('#workspace').innerHTML = queue(issues) + inspector(issue);
  root.querySelector('#feedback').innerHTML = (message && selectedKey !== message.issueKey ? notice(message) : '') +
    (readError ? notice({ text: readError, error: true }) : '');
}
function render() {
  if (!project) {
    root.innerHTML = `<div class="initial" role="status">${readError ? notice({ text: readError, error: true }) + refreshButton('Refresh Audit', busy) : 'Loading release queue…'}</div>`;
    return;
  }
  root.innerHTML = `${commandBar()}<div class="page-body">${metrics()}${toolbar()}<div id="feedback"></div>
    <div id="workspace" class="workspace"></div>${history()}</div>`;
  renderWorkspace();
}

// Refresh after each successful write because links, check scores, portfolio totals
// and KVS history can all change. Keep the receipt if only this second read fails.
async function run(action) {
  if (busy) return;
  const key = selectedKey;
  const issue = project?.issues.find(item => item.issueKey === key);
  busy = true;
  readError = '';
  message = null;
  const scroll = root.querySelector('.inspector-body')?.scrollTop || 0;
  render();
  if (root.querySelector('.inspector-body')) root.querySelector('.inspector-body').scrollTop = scroll;
  try {
    if (action !== 'refresh') {
      const note = (notes.get(key) || '').trim();
      message = { ...await writeDecision(request, action, issue, note), issueKey: key };
      if (action !== 'brief') notes.delete(key);
    }
    project = await request('getProjectAudit');
  } catch (error) {
    readError = message ? `Action saved. Refresh to reload the audit. ${error.message}` : error.message || 'Could not load the project audit.';
  } finally {
    busy = false;
    const currentScroll = root.querySelector('.inspector-body')?.scrollTop || 0;
    render();
    const body = root.querySelector('.inspector-body');
    if (body) {
      body.scrollTop = currentScroll;
      if (message?.issueKey === selectedKey) body.querySelector('.notice')?.scrollIntoView({ block: 'nearest' });
    }
  }
}

function selectIssue(key, keyboard) {
  selectedKey = key;
  renderWorkspace();
  if (window.matchMedia('(max-width: 850px)').matches) {
    root.querySelector('.inspector').scrollIntoView({ block: 'start' });
  } else if (keyboard) {
    root.querySelector('.selected .issue-key')?.focus({ preventScroll: true });
  }
}
root.addEventListener('click', event => {
  const link = event.target.closest('a[data-external]');
  if (link) { event.preventDefault(); void openExternal(link.getAttribute('href')); return; }
  const button = event.target.closest('button');
  if (button?.dataset.filter) {
    filter = button.dataset.filter;
    render();
    root.querySelector('.filter[aria-pressed="true"]').focus({ preventScroll: true });
    return;
  }
  if (button?.dataset.action === 'clear') {
    filter = 'All';
    query = '';
    render();
    root.querySelector('#search').focus();
    return;
  }
  if (button?.dataset.action) { void run(button.dataset.action); return; }
  const row = event.target.closest('tr[data-issue]');
  if (row) selectIssue(row.dataset.issue, event.detail === 0);
});
root.addEventListener('input', event => {
  if (event.target.id === 'review-note') notes.set(selectedKey, event.target.value);
  if (event.target.id === 'search') {
    query = event.target.value;
    renderWorkspace();
  }
});
root.addEventListener('change', event => {
  if (event.target.id === 'sort') { sort = event.target.value; renderWorkspace(); }
});
if (!showPreviewDocument(root)) void run('refresh');
