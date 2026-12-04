# ShipGuard Context — Privacy & Data Handling Policy

**Effective Date:** December 4, 2026  
**Publisher:** WebinStudio (`webinstudio-plugins`)

## 1. Runs Completely on Atlassian Infrastructure
ShipGuard Context is built 100% on Atlassian Forge (`Runs on Atlassian` eligible) with **zero external egress**. No Jira issues, Confluence pages, user identifiers, or audit records ever leave your Atlassian Cloud site or Atlassian-managed Forge storage.

## 2. Data Accessed & Purpose
ShipGuard Context requests strictly scoped Jira and Confluence permissions to:
- Read issue fields, blocking links, and remote links to compute deterministic release-readiness scores (`0–100`) and `SHIP` / `HOLD` / `BLOCK` verdicts.
- Discover related Confluence runbooks, Architecture Decision Records (ADRs), and incident postmortems.
- Post structured release-gate comments to Jira and create/link Confluence Release Gate Brief pages ONLY when explicitly triggered by a user or Rovo/MCP action.

## 3. Data Storage & Retention
- Audit trail metadata (issue key, verdict, readiness score, security sign-off flag, action type, timestamp, and optional reviewer note) is stored exclusively inside Atlassian Forge Key-Value Storage (`@forge/kvs`) scoped to your site installation.
- No personal data (`accountId`, emails, or credentials) is exported, sold, or retained outside Atlassian Forge. Uninstalling the app removes Forge storage access automatically per Atlassian's Forge data lifecycle.

## 4. Contact & Support
Questions or security reports: https://github.com/webinstudio-plugins/shipguard-context/issues
