import * as ResolverPkg from '@forge/resolver';
import {
  runLiveIssueAudit,
  runLiveProjectAudit,
  searchConfluenceDocs,
  postGateBriefComment,
  createConfluenceBriefPage,
  saveAuditRecord,
  getAuditRecord,
} from './atlassian.js';

const ResolverCtor =
  typeof ResolverPkg?.default === 'function'
    ? ResolverPkg.default
    : typeof ResolverPkg?.default?.default === 'function'
      ? ResolverPkg.default.default
      : ResolverPkg;
const resolver = new ResolverCtor();

resolver.define('getIssueAudit', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) throw new Error('Missing issueKey in request context.');
  return runLiveIssueAudit(issueKey);
});

resolver.define('getProjectAudit', async ({ payload, context }) => {
  const projectKey = payload?.projectKey || context?.extension?.project?.key || 'SHIP';
  return runLiveProjectAudit(projectKey);
});

resolver.define('publishBriefComment', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) throw new Error('Missing issueKey.');
  return postGateBriefComment(issueKey, payload?.note || '');
});

resolver.define('createConfluenceBrief', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) throw new Error('Missing issueKey.');
  return createConfluenceBriefPage(issueKey);
});

resolver.define('recordSecuritySignoff', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) throw new Error('Missing issueKey.');
  const existing = (await getAuditRecord(issueKey)) || {};
  await saveAuditRecord(issueKey, {
    ...existing,
    issueKey,
    securityApproved: Boolean(payload?.approved ?? true),
    action: payload?.approved === false ? 'security_signoff_revoked' : 'security_signoff_granted',
    note: payload?.note || 'Security review sign-off recorded in ShipGuard Context.',
    recordedAt: new Date().toISOString(),
  });
  return runLiveIssueAudit(issueKey);
});

export const handler = resolver.getDefinitions();

// Rovo Agent & Forge MCP Server action handlers
export async function evaluateIssueAction(payload) {
  const issueKey = payload?.issueKey || payload?.context?.jira?.issueKey;
  if (!issueKey) return { error: 'Please specify a Jira issue key (for example, SHIP-1).' };
  return runLiveIssueAudit(issueKey);
}

export async function auditProjectAction(payload) {
  const projectKey = payload?.projectKey || payload?.context?.jira?.projectKey || 'SHIP';
  return runLiveProjectAudit(projectKey);
}

export async function findRunbooksAction(payload) {
  const q = String(payload?.query || '').trim();
  if (!q) return { error: 'Please provide a Jira issue key or service keyword.' };
  if (/^[A-Z][A-Z0-9]+-\d+$/i.test(q)) {
    const audit = await runLiveIssueAudit(q.toUpperCase());
    return {
      issueKey: audit.issueKey,
      keywords: audit.keywords,
      linkedDocs: audit.linkedDocs,
      discoveredDocs: audit.suggestedDocs,
    };
  }
  const docs = await searchConfluenceDocs(q.split(/\s+/));
  return { query: q, count: docs.length, documents: docs };
}

export async function publishBriefAction(payload) {
  const issueKey = payload?.issueKey || payload?.context?.jira?.issueKey;
  if (!issueKey) return { error: 'Please specify a Jira issue key to publish the brief to.' };
  return postGateBriefComment(issueKey, payload?.note || '');
}
