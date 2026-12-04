import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateIssueReadiness,
  evaluateProjectReadiness,
  buildGateCommentMarkdown,
} from '../src/engine.js';

test('SHIP verdict for fully verified issue with runbook and PR approval', () => {
  const report = evaluateIssueReadiness({
    issue: {
      key: 'SHIP-1',
      fields: {
        summary: 'Payments settlement v4.2 idempotency migration',
        description:
          'Acceptance Criteria:\n- Integration tests green (PR #482)\n- Canary soak 15m\nRollback Plan: Toggle feature flag false.',
        priority: { name: 'High' },
        status: { name: 'In Review', statusCategory: { key: 'indeterminate' } },
        issuetype: { name: 'Task' },
        labels: ['release-v4.2', 'runbook-verified', 'pr-approved'],
        issuelinks: [],
      },
    },
    remoteLinks: [
      { object: { title: 'Runbook: Payments Settlement v4.2 Rollout & Rollback', url: 'https://example/wiki/1' } },
    ],
  });
  assert.equal(report.verdict, 'SHIP');
  assert.equal(report.score, 100);
  assert.equal(report.openBlockers.length, 0);
});

test('BLOCK verdict for security-sensitive issue with open blocker and missing signoff', () => {
  const report = evaluateIssueReadiness({
    issue: {
      key: 'SHIP-2',
      fields: {
        summary: 'Rotate OAuth2 JWKS signing keys in production auth gateway',
        description: 'Pending security review sign-off.',
        priority: { name: 'Highest' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        issuetype: { name: 'Task' },
        labels: ['security-sensitive', 'auth'],
        issuelinks: [
          {
            type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
            inwardIssue: {
              key: 'SHIP-3',
              fields: {
                summary: 'P1 Blocker: Postgres pool saturation',
                status: { name: 'To Do', statusCategory: { key: 'new' } },
                priority: { name: 'Highest' },
              },
            },
          },
        ],
      },
    },
    discoveredDocs: [
      { title: 'Postmortem INC-402: Checkout Webhook Timeout Storm', url: 'https://example/wiki/3' },
    ],
  });
  assert.equal(report.verdict, 'BLOCK');
  assert.equal(report.openBlockers.length, 1);
  assert.equal(report.postmortemCount, 1);
  assert.ok(report.score < 55);
});

test('HOLD verdict for issue with no blockers but missing runbook and PR approval', () => {
  const report = evaluateIssueReadiness({
    issue: {
      key: 'SHIP-5',
      fields: {
        summary: 'Auto-prorate enterprise seat upgrades in billing worker',
        description: 'Acceptance Criteria:\n- Proration math verified for annual upgrades.',
        priority: { name: 'High' },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        issuetype: { name: 'Task' },
        labels: ['billing'],
        issuelinks: [],
      },
    },
  });
  assert.equal(report.verdict, 'HOLD');
  assert.ok(report.score >= 55 && report.score < 80);
});

test('Project portfolio aggregation ranks BLOCK ahead of HOLD and SHIP', () => {
  const ship = evaluateIssueReadiness({
    issue: {
      key: 'SHIP-1',
      fields: {
        summary: 'Ready task',
        description: 'Acceptance Criteria:\n- Tested\nRollback: revert flag',
        labels: ['pr-approved', 'runbook-verified'],
        issuelinks: [],
      },
    },
    remoteLinks: [{ object: { title: 'Runbook: Ready', url: 'https://example/r' } }],
  });
  const blocked = evaluateIssueReadiness({
    issue: {
      key: 'SHIP-2',
      fields: {
        summary: 'Blocked task',
        description: 'OAuth JWKS rotation',
        labels: ['security-sensitive'],
        issuelinks: [],
      },
    },
  });
  const summary = evaluateProjectReadiness('SHIP', [ship, blocked]);
  assert.equal(summary.projectVerdict, 'BLOCK');
  assert.equal(summary.issues[0].issueKey, 'SHIP-2');
  assert.equal(summary.counts.SHIP, 1);
  assert.equal(summary.counts.BLOCK, 1);

  const md = buildGateCommentMarkdown(ship, 'LGTM');
  assert.match(md, /Verdict: SHIP/);
  assert.match(md, /LGTM/);
});
