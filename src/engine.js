/**
 * Pure deterministic ShipGuard release-readiness scoring and context synthesis engine.
 * Zero external dependencies — runs identically inside Forge nodejs24.x runtime and unit tests.
 */

export function extractPlainTextFromAdf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractPlainTextFromAdf).join(' ');
  if (node.type === 'text') return node.text || '';
  if (node.content) return node.content.map(extractPlainTextFromAdf).join('\n');
  return '';
}

export function extractDomainKeywords(summary = '', description = '', labels = []) {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'under', 'over', 'before',
    'after', 'must', 'needs', 'should', 'using', 'when', 'more', 'than', 'only', 'work',
    'jira', 'issue', 'task', 'deploy', 'release', 'update', 'add', 'fix', 'new', 'plan',
  ]);
  const raw = `${summary} ${description} ${(labels || []).join(' ')}`
    .toLowerCase()
    .replace(/[^a-z0-9\-_ ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stop.has(w) && !/^v?\d/.test(w));

  const freq = new Map();
  for (const w of raw) freq.set(w, (freq.get(w) || 0) + 1);
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([w]) => w);
}

export function classifyConfluenceDoc(title = '') {
  const t = title.toLowerCase();
  if (/postmortem|incident|inc-|outage|rca/.test(t)) return 'postmortem';
  if (/runbook|rollback|rollout|playbook|ops/.test(t)) return 'runbook';
  if (/adr[- ]?\d+|architecture|rfc|design/.test(t)) return 'adr';
  return 'doc';
}

export function evaluateIssueReadiness({
  issue,
  remoteLinks = [],
  discoveredDocs = [],
  auditRecord = null,
}) {
  const key = issue?.key || 'UNKNOWN';
  const fields = issue?.fields || {};
  const summary = fields.summary || 'Untitled issue';
  const description = extractPlainTextFromAdf(fields.description);
  const priority = fields.priority?.name || 'Medium';
  const statusName = fields.status?.name || 'To Do';
  const statusCategory = fields.status?.statusCategory?.key || 'new';
  const issueType = fields.issuetype?.name || 'Task';
  const assignee = fields.assignee?.displayName || 'Unassigned';
  const labels = (fields.labels || []).map((l) => String(l));
  const labelsLower = labels.map((l) => l.toLowerCase());
  const combinedText = `${summary}\n${description}`.toLowerCase();

  // 1. Parse issue links for unresolved blockers ("is blocked by")
  const links = fields.issuelinks || [];
  const openBlockers = [];
  const resolvedBlockers = [];
  const blockingOthers = [];

  for (const link of links) {
    const typeName = (link.type?.name || '').toLowerCase();
    const inwardLabel = (link.type?.inward || '').toLowerCase();
    const outwardLabel = (link.type?.outward || '').toLowerCase();

    if (link.inwardIssue && (typeName.includes('block') || inwardLabel.includes('blocked by'))) {
      const target = link.inwardIssue;
      const done = target.fields?.status?.statusCategory?.key === 'done';
      const entry = {
        key: target.key,
        summary: target.fields?.summary || '',
        status: target.fields?.status?.name || 'Open',
        priority: target.fields?.priority?.name || 'Medium',
        done,
      };
      if (done) resolvedBlockers.push(entry);
      else openBlockers.push(entry);
    }

    if (link.outwardIssue && (typeName.includes('block') || outwardLabel.includes('blocks'))) {
      const target = link.outwardIssue;
      blockingOthers.push({
        key: target.key,
        summary: target.fields?.summary || '',
        status: target.fields?.status?.name || 'Open',
      });
    }
  }

  // 2. Classify linked + discovered Confluence documents
  const linkedDocs = (remoteLinks || []).map((rl) => ({
    title: rl.object?.title || rl.object?.url || 'Linked resource',
    url: rl.object?.url || '',
    kind: classifyConfluenceDoc(rl.object?.title || ''),
    linked: true,
  }));

  const seenUrls = new Set(linkedDocs.map((d) => d.url));
  const suggestedDocs = (discoveredDocs || [])
    .filter((d) => !seenUrls.has(d.url))
    .map((d) => ({
      title: d.title,
      url: d.url,
      kind: classifyConfluenceDoc(d.title),
      excerpt: d.excerpt || '',
      linked: false,
    }));

  const allDocs = [...linkedDocs, ...suggestedDocs];
  const hasLinkedRunbook = linkedDocs.some((d) => d.kind === 'runbook') || labelsLower.includes('runbook-verified');
  const hasAnyRunbook = allDocs.some((d) => d.kind === 'runbook') || labelsLower.includes('runbook-verified');
  const relatedPostmortems = allDocs.filter((d) => d.kind === 'postmortem');

  // 3. Domain & verification checks
  const hasAcceptanceCriteria =
    /acceptance criteria|criteria:|tests? green|verified|validated|slo|load test/i.test(description) ||
    /-\s+\S+/.test(description);
  const hasRollbackPlan =
    /rollback|revert|feature flag|toggle|canary|dual[- ]write|backout/i.test(description) || hasLinkedRunbook;
  const isSecuritySensitive =
    labelsLower.some((l) => /security|auth|crypto|jwks|pii|payment/.test(l)) ||
    /oauth|jwks|signing key|token rotation|permission|credential/.test(combinedText);
  const hasSecuritySignoff =
    /security (review|sign-?off) (approved|complete|passed)|sec-approved/i.test(description) ||
    labelsLower.includes('security-approved') ||
    Boolean(auditRecord?.securityApproved);
  const hasPrReview =
    labelsLower.includes('pr-approved') ||
    /pr\s*#\d+|pull request|code review approved/i.test(description);
  const isBlockerBug =
    labelsLower.includes('blocker') ||
    (/bug|버그/i.test(issueType) && /highest|high/i.test(priority));

  // 4. Score 6 weighted engineering checks (100 points total)
  const checks = [];

  // Check 1: Dependency Blockers (25 pts) — HARD GATE
  if (openBlockers.length > 0) {
    checks.push({
      id: 'blockers',
      label: 'Dependency Blockers',
      weight: 25,
      score: 0,
      status: 'FAIL',
      hardBlock: true,
      detail: `${openBlockers.length} unresolved blocker(s): ${openBlockers.map((b) => `${b.key} (${b.priority})`).join(', ')}.`,
      action: `Resolve ${openBlockers.map((b) => b.key).join(', ')} before deploying ${key}.`,
    });
  } else if (isBlockerBug && statusCategory !== 'done') {
    checks.push({
      id: 'blockers',
      label: 'Dependency Blockers',
      weight: 25,
      score: 0,
      status: 'FAIL',
      hardBlock: true,
      detail: `${key} is itself an active high-severity blocker bug impacting ${blockingOthers.length} downstream issue(s).`,
      action: 'Ship fix & verify under load before unblocking dependent releases.',
    });
  } else {
    checks.push({
      id: 'blockers',
      label: 'Dependency Blockers',
      weight: 25,
      score: 25,
      status: 'PASS',
      hardBlock: false,
      detail: resolvedBlockers.length
        ? `All ${resolvedBlockers.length} linked blocker(s) resolved.`
        : 'Zero open blocking dependencies detected.',
      action: null,
    });
  }

  // Check 2: Rollback & Recovery Plan (20 pts)
  if (hasRollbackPlan && hasLinkedRunbook) {
    checks.push({
      id: 'rollback',
      label: 'Rollback & Runbook',
      weight: 20,
      score: 20,
      status: 'PASS',
      hardBlock: false,
      detail: 'Explicit rollback instructions and linked Confluence runbook verified.',
      action: null,
    });
  } else if (hasRollbackPlan || hasAnyRunbook) {
    checks.push({
      id: 'rollback',
      label: 'Rollback & Runbook',
      weight: 20,
      score: 12,
      status: 'WARN',
      hardBlock: false,
      detail: hasRollbackPlan
        ? 'Rollback steps noted in issue description, but no Confluence runbook is formally linked.'
        : 'Related Confluence runbook discovered, but issue lacks explicit rollback steps.',
      action: 'Link the matching Confluence runbook and verify rollback commands.',
    });
  } else {
    checks.push({
      id: 'rollback',
      label: 'Rollback & Runbook',
      weight: 20,
      score: 0,
      status: 'FAIL',
      hardBlock: false,
      detail: 'No rollback procedure or linked Confluence runbook found.',
      action: 'Document rollback trigger & link an operational runbook before release.',
    });
  }

  // Check 3: Acceptance Criteria & Verification (20 pts)
  if (hasAcceptanceCriteria) {
    checks.push({
      id: 'verification',
      label: 'Acceptance & Verification',
      weight: 20,
      score: 20,
      status: 'PASS',
      hardBlock: false,
      detail: 'Structured acceptance criteria and verification signals present in issue spec.',
      action: null,
    });
  } else {
    checks.push({
      id: 'verification',
      label: 'Acceptance & Verification',
      weight: 20,
      score: 6,
      status: 'WARN',
      hardBlock: false,
      detail: 'Missing explicit acceptance criteria or staging verification checklist.',
      action: 'Add testable acceptance criteria and QA/load-test evidence.',
    });
  }

  // Check 4: Code Review / PR Readiness (15 pts)
  if (hasPrReview) {
    checks.push({
      id: 'review',
      label: 'PR & Code Review',
      weight: 15,
      score: 15,
      status: 'PASS',
      hardBlock: false,
      detail: 'PR approval / code review verification present.',
      action: null,
    });
  } else {
    checks.push({
      id: 'review',
      label: 'PR & Code Review',
      weight: 15,
      score: 5,
      status: 'WARN',
      hardBlock: false,
      detail: 'No approved PR reference or pr-approved label found on issue.',
      action: 'Link approved pull request or apply pr-approved label after review.',
    });
  }

  // Check 5: Security & Blast Radius Guard (10 pts)
  if (isSecuritySensitive && !hasSecuritySignoff) {
    checks.push({
      id: 'security',
      label: 'Security & Blast Radius',
      weight: 10,
      score: 0,
      status: 'FAIL',
      hardBlock: true,
      detail: 'Touches high-blast-radius auth/security surface without recorded security sign-off.',
      action: 'Obtain security review sign-off before production rollout.',
    });
  } else {
    checks.push({
      id: 'security',
      label: 'Security & Blast Radius',
      weight: 10,
      score: 10,
      status: 'PASS',
      hardBlock: false,
      detail: isSecuritySensitive
        ? 'Security-sensitive change has verified review sign-off.'
        : 'Standard blast radius; no elevated security gate required.',
      action: null,
    });
  }

  // Check 6: Historical Incident Context (10 pts)
  if (relatedPostmortems.length > 0 && openBlockers.length > 0) {
    checks.push({
      id: 'incidents',
      label: 'Incident & Postmortem Context',
      weight: 10,
      score: 2,
      status: 'WARN',
      hardBlock: false,
      detail: `Matched ${relatedPostmortems.length} historical postmortem(s) (${relatedPostmortems[0].title}) while blockers remain open.`,
      action: `Verify all action items from "${relatedPostmortems[0].title}" are closed.`,
    });
  } else if (relatedPostmortems.length > 0) {
    checks.push({
      id: 'incidents',
      label: 'Incident & Postmortem Context',
      weight: 10,
      score: 8,
      status: 'PASS',
      hardBlock: false,
      detail: `Surfaced ${relatedPostmortems.length} relevant postmortem(s) for pre-deploy awareness.`,
      action: null,
    });
  } else {
    checks.push({
      id: 'incidents',
      label: 'Incident & Postmortem Context',
      weight: 10,
      score: 10,
      status: 'PASS',
      hardBlock: false,
      detail: 'No unresolved recurring incident patterns detected for this domain.',
      action: null,
    });
  }

  const totalScore = checks.reduce((acc, c) => acc + c.score, 0);
  const hasHardBlock = checks.some((c) => c.hardBlock);

  let verdict = 'SHIP';
  if (hasHardBlock || totalScore < 55) verdict = 'BLOCK';
  else if (totalScore < 80) verdict = 'HOLD';

  const riskTier =
    verdict === 'BLOCK' ? 'CRITICAL' : verdict === 'HOLD' ? 'ELEVATED' : 'LOW';

  const remediations = checks
    .filter((c) => c.action)
    .map((c) => ({ checkId: c.id, severity: c.status, step: c.action }));

  const keywords = extractDomainKeywords(summary, description, labels);

  return {
    issueKey: key,
    summary,
    status: statusName,
    statusCategory,
    priority,
    issueType,
    assignee,
    labels,
    score: totalScore,
    verdict,
    riskTier,
    openBlockers,
    resolvedBlockers,
    blockingOthers,
    linkedDocs,
    suggestedDocs,
    runbookCount: allDocs.filter((d) => d.kind === 'runbook').length,
    postmortemCount: relatedPostmortems.length,
    checks,
    remediations,
    keywords,
    auditRecord: auditRecord || null,
    evaluatedAt: new Date().toISOString(),
  };
}

export function evaluateProjectReadiness(projectKey, evaluatedIssues = []) {
  const counts = { SHIP: 0, HOLD: 0, BLOCK: 0 };
  let scoreSum = 0;
  let totalOpenBlockers = 0;
  let missingRunbooks = 0;

  for (const item of evaluatedIssues) {
    counts[item.verdict] = (counts[item.verdict] || 0) + 1;
    scoreSum += item.score;
    totalOpenBlockers += item.openBlockers.length;
    if (item.runbookCount === 0) missingRunbooks += 1;
  }

  const avgScore = evaluatedIssues.length
    ? Math.round(scoreSum / evaluatedIssues.length)
    : 0;

  const projectVerdict =
    counts.BLOCK > 0 ? 'BLOCK' : counts.HOLD > 0 ? 'HOLD' : 'SHIP';

  // Sort: BLOCK first, then HOLD, then SHIP, ascending score within tier
  const rank = { BLOCK: 0, HOLD: 1, SHIP: 2 };
  const sorted = [...evaluatedIssues].sort(
    (a, b) => rank[a.verdict] - rank[b.verdict] || a.score - b.score
  );

  return {
    projectKey,
    totalIssues: evaluatedIssues.length,
    averageScore: avgScore,
    projectVerdict,
    counts,
    totalOpenBlockers,
    missingRunbooks,
    issues: sorted,
    evaluatedAt: new Date().toISOString(),
  };
}

export function buildGateCommentMarkdown(report, reviewerNote = '') {
  const lines = [
    `ShipGuard Release Readiness Audit — ${report.issueKey}`,
    `Verdict: ${report.verdict} | Score: ${report.score}/100 | Risk: ${report.riskTier}`,
    `Evaluated: ${report.evaluatedAt}`,
    '',
    'Checks:',
    ...report.checks.map(
      (c) => `- [${c.status}] ${c.label} (${c.score}/${c.weight}): ${c.detail}`
    ),
  ];
  if (report.openBlockers.length) {
    lines.push(
      '',
      'Blocking Dependencies:',
      ...report.openBlockers.map((b) => `- ${b.key}: ${b.summary} (${b.status}, ${b.priority})`)
    );
  }
  if (report.remediations.length) {
    lines.push(
      '',
      'Required Next Steps:',
      ...report.remediations.map((r, i) => `${i + 1}. ${r.step}`)
    );
  }
  if (reviewerNote) {
    lines.push('', `Reviewer Note: ${reviewerNote}`);
  }
  return lines.join('\n');
}
