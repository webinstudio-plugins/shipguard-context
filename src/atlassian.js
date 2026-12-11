import * as ForgeApiPkg from '@forge/api';
import * as ForgeKvsPkg from '@forge/kvs';

const api =
  ForgeApiPkg?.default?.asApp
    ? ForgeApiPkg.default
    : ForgeApiPkg?.default?.default?.asApp
      ? ForgeApiPkg.default.default
      : ForgeApiPkg;
const route = ForgeApiPkg?.route || ForgeApiPkg?.default?.route;
const kvs = ForgeKvsPkg?.kvs || ForgeKvsPkg?.default?.kvs || ForgeKvsPkg?.default;
import {
  evaluateIssueReadiness,
  evaluateProjectReadiness,
  extractDomainKeywords,
  extractPlainTextFromAdf,
  buildGateCommentMarkdown,
} from './engine.js';

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textToAdf(text) {
  const paragraphs = String(text || '')
    .split('\n')
    .map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    }));
  return { type: 'doc', version: 1, content: paragraphs };
}

export async function fetchIssueFull(issueKey) {
  const res = await api
    .asApp()
    .requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,description,status,priority,issuetype,assignee,labels,issuelinks,updated,project`,
      { headers: { Accept: 'application/json' } }
    );
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira issue fetch failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  return res.json();
}

export async function fetchIssueRemoteLinks(issueKey) {
  try {
    const res = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`, {
        headers: { Accept: 'application/json' },
      });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export async function searchConfluenceDocs(terms = []) {
  const cleanTerms = (Array.isArray(terms) ? terms : [terms])
    .map((t) => String(t || '').replace(/[^a-zA-Z0-9\-_ ]/g, '').trim())
    .filter((t) => t.length >= 3)
    .slice(0, 4);

  if (!cleanTerms.length) return [];

  try {
    const clause = cleanTerms.map((t) => `text ~ "${t}"`).join(' OR ');
    const cql = `type = page AND (${clause})`;
    const res = await api
      .asApp()
      .requestConfluence(route`/wiki/rest/api/content/search?cql=${cql}&limit=6`, {
        headers: { Accept: 'application/json' },
      });
    if (res.ok) {
      const data = await res.json();
      const base = data._links?.base || '';
      const mapped = (data.results || []).map((p) => ({
        id: p.id,
        title: p.title,
        url: base && p._links?.webui ? `${base}${p._links.webui}` : p._links?.webui || '',
        excerpt: (p.excerpt || '').replace(/<[^>]+>/g, '').slice(0, 180),
      }));
      if (mapped.length > 0) return mapped;
    }

    // Fallback to live v1 content listing so freshly created pages are matched immediately
    const listRes = await api
      .asApp()
      .requestConfluence(route`/wiki/rest/api/content?type=page&limit=25`, {
        headers: { Accept: 'application/json' },
      });
    if (!listRes.ok) return [];
    const listData = await listRes.json();
    const listBase = listData._links?.base || '';
    const termsLower = cleanTerms.map((t) => t.toLowerCase());
    return (listData.results || [])
      .filter((p) => {
        const titleLower = String(p.title || '').toLowerCase();
        return termsLower.some((t) => titleLower.includes(t));
      })
      .slice(0, 6)
      .map((p) => ({
        id: p.id,
        title: p.title,
        url: listBase && p._links?.webui ? `${listBase}${p._links.webui}` : p._links?.webui || '',
        excerpt: '',
      }));
  } catch {
    return [];
  }
}

export async function getAuditRecord(issueKey) {
  try {
    return (await kvs.get(`shipguard:audit:${issueKey}`)) || null;
  } catch {
    return null;
  }
}

export async function saveAuditRecord(issueKey, record) {
  await kvs.set(`shipguard:audit:${issueKey}`, record);
  const history = (await kvs.get('shipguard:history')) || [];
  const next = [record, ...history.filter((h) => h.issueKey !== issueKey || h.recordedAt !== record.recordedAt)].slice(0, 25);
  await kvs.set('shipguard:history', next);
  return record;
}

export async function getAuditHistory() {
  try {
    return (await kvs.get('shipguard:history')) || [];
  } catch {
    return [];
  }
}

export async function runLiveIssueAudit(issueKey) {
  const [issue, remoteLinks, auditRecord] = await Promise.all([
    fetchIssueFull(issueKey),
    fetchIssueRemoteLinks(issueKey),
    getAuditRecord(issueKey),
  ]);
  const desc = extractPlainTextFromAdf(issue.fields?.description);
  const kws = extractDomainKeywords(issue.fields?.summary, desc, issue.fields?.labels);
  const discoveredDocs = await searchConfluenceDocs(kws);

  return evaluateIssueReadiness({
    issue,
    remoteLinks,
    discoveredDocs,
    auditRecord,
  });
}

export async function runLiveProjectAudit(projectKey) {
  const jql = `project = "${projectKey}" ORDER BY priority DESC, updated DESC`;
  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults: 20,
      fields: [
        'summary',
        'description',
        'status',
        'priority',
        'issuetype',
        'assignee',
        'labels',
        'issuelinks',
        'updated',
      ],
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira project search failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const issues = data.issues || [];

  // Pull recent Confluence pages once for fast cross-matching across the project
  const allDocs = await searchConfluenceDocs(['runbook', 'postmortem', 'adr', 'rollback']);

  const evaluated = await Promise.all(
    issues.map(async (issue) => {
      const [remoteLinks, auditRecord] = await Promise.all([
        fetchIssueRemoteLinks(issue.key),
        getAuditRecord(issue.key),
      ]);
      const desc = extractPlainTextFromAdf(issue.fields?.description);
      const kws = extractDomainKeywords(issue.fields?.summary, desc, issue.fields?.labels);
      const matched = allDocs.filter((d) => {
        const hay = `${d.title} ${d.excerpt}`.toLowerCase();
        return kws.some((kw) => hay.includes(kw));
      });
      return evaluateIssueReadiness({
        issue,
        remoteLinks,
        discoveredDocs: matched,
        auditRecord,
      });
    })
  );

  const summary = evaluateProjectReadiness(projectKey, evaluated);
  const history = await getAuditHistory();
  return { ...summary, recentAudits: history.slice(0, 8) };
}

export async function postGateBriefComment(issueKey, reviewerNote = '') {
  const report = await runLiveIssueAudit(issueKey);
  const bodyText = buildGateCommentMarkdown(report, reviewerNote);

  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: textToAdf(bodyText) }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira comment post failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const comment = await res.json();
  const existing = (await getAuditRecord(issueKey)) || {};
  const record = await saveAuditRecord(issueKey, {
    ...existing,
    issueKey,
    verdict: report.verdict,
    score: report.score,
    action: 'comment_published',
    commentId: comment.id,
    note: reviewerNote || 'Published live ShipGuard readiness brief to Jira.',
    recordedAt: new Date().toISOString(),
  });
  return { report, commentId: comment.id, record };
}

export async function createConfluenceBriefPage(issueKey) {
  const report = await runLiveIssueAudit(issueKey);
  const spacesRes = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=5`, {
    headers: { Accept: 'application/json' },
  });
  if (!spacesRes.ok) {
    throw new Error(`Confluence spaces lookup failed (${spacesRes.status})`);
  }
  const spaces = await spacesRes.json();
  const space = (spaces.results || [])[0];
  if (!space) throw new Error('No Confluence space available on site.');

  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const title = `Release Gate Brief — ${report.issueKey} (${report.verdict} ${report.score}/100) [${stamp}Z]`;
  const rowsHtml = report.checks
    .map(
      (c) =>
        `<tr><td><strong>${escapeXml(c.label)}</strong></td><td>${escapeXml(c.status)}</td><td>${c.score}/${c.weight}</td><td>${escapeXml(c.detail)}</td></tr>`
    )
    .join('');
  const remHtml = report.remediations.length
    ? `<h2>Required Remediations</h2><ol>${report.remediations.map((r) => `<li>${escapeXml(r.step)}</li>`).join('')}</ol>`
    : '<h2>Required Remediations</h2><p>All release gates satisfied. Ready to deploy.</p>';
  const html = `
    <h1>ShipGuard Context — ${escapeXml(report.issueKey)}: ${escapeXml(report.summary)}</h1>
    <p><strong>Verdict:</strong> ${escapeXml(report.verdict)} | <strong>Score:</strong> ${report.score}/100 | <strong>Risk Tier:</strong> ${escapeXml(report.riskTier)}</p>
    <h2>Automated Readiness Checks</h2>
    <table><thead><tr><th>Gate</th><th>Status</th><th>Points</th><th>Evidence</th></tr></thead><tbody>${rowsHtml}</tbody></table>
    ${remHtml}
  `.trim();

  const createRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spaceId: space.id,
      status: 'current',
      title,
      body: { representation: 'storage', value: html },
    }),
  });
  if (!createRes.ok) {
    const t = await createRes.text();
    throw new Error(`Confluence page create failed (${createRes.status}): ${t.slice(0, 200)}`);
  }
  const page = await createRes.json();
  const siteBase = page._links?.base || spaces._links?.base || '';
  const rawWebUi = page._links?.webui || '';
  const pageUrl =
    rawWebUi.startsWith('http')
      ? rawWebUi
      : siteBase && rawWebUi
        ? `${siteBase.replace(/\/$/, '')}${rawWebUi.startsWith('/') ? '' : '/'}${rawWebUi}`
        : rawWebUi;

  if (pageUrl && pageUrl.startsWith('http')) {
    try {
      await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ object: { url: pageUrl, title } }),
      });
    } catch {
      // Non-fatal: Confluence page already created cleanly
    }
  }

  const existing = (await getAuditRecord(issueKey)) || {};
  const record = await saveAuditRecord(issueKey, {
    ...existing,
    issueKey,
    verdict: report.verdict,
    score: report.score,
    action: 'confluence_brief_created',
    pageId: page.id,
    pageUrl,
    note: `Created & linked Confluence brief: ${title}`,
    recordedAt: new Date().toISOString(),
  });

  return { pageId: page.id, title, pageUrl, record };
}
