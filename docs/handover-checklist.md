# Handover Checklist (Board & IT Transition)

Use this checklist when transitioning **ESN Poland Finances** between outgoing and incoming National Boards, Treasurers, Audit Commissions, and IT responsibles.

For technical commands, SSM parameter details, and troubleshooting steps, see the [Operations & Developer Runbook](runbook.md).

---

## 1. AWS & Repository Access (IT Handover)

- [ ] Confirm AWS IAM / SSO access to the target AWS account (`eu-central-1` for back-end stacks, `us-east-1` for the CloudFront ACM certificate used by `finances.esn.pl`).
- [ ] Configure local `~/.aws/config` with the `national-assembly` profile expected by [`back-end/deploy.sh`](../back-end/deploy.sh), [`front-end/release.sh`](../front-end/release.sh), and `npm run logs` in [`back-end/package.json`](../back-end/package.json).
- [ ] Verify access to the Route53 hosted zone (`esn-poland.link`) and check SES domain identity health (`esn-poland-finances-ses`).
- [ ] Verify SSM Parameter Store secrets exist and are up to date for both `dev` and `prod`:
  - `/esn-poland-finances/<stage>/auth` (JWT signing secret)
  - `/esn-poland-finances/<stage>/oauth/client_id` & `client_secret`
- [ ] Verify automated backups in `esn-poland-finances-prod-ddb-vault` (AWS Backup, `eu-central-1`) are completing cleanly and update email subscription(s) on SNS topic `esn-poland-finances-prod-backup-alerts` for the incoming IT/Treasurer contact.
- [ ] Confirm GitHub repository write/admin access and run local baseline checks:
  - Back-end (`back-end/`): `npm run typecheck`, `npm run lint`, `npm test`, `npm run validate:swagger`
  - Front-end (`front-end/`): `npm run typecheck`, `npm run lint`, `npm run build`

---

## 2. ESN Accounts, RBAC & Security (IT & Board)

- [ ] Confirm ownership/admin access to the ESN Accounts OAuth2 application (`https://accounts.esn.org`).
- [ ] Update administrator, reviewer, and auditor role mappings in **Configurations** (`ROLES` / `oauthRoleOptions` and user role mappings) for the incoming Board and Audit Commission.
- [ ] Review global role patterns for the `My Section` (`SECTION_PORTAL`) and `My Budget` (`BUDGET_PORTAL`) portals, and update per-sub-budget `viewerUsernames` / `viewerRolePatterns` where needed.
- [ ] Audit active guest invitations (`GUESTS` in Configurations) and revoke expired or no-longer-needed external links.
- [ ] Review `blockedUserIds` and verify `appLocked` is disabled unless maintenance is in progress.

---

## 3. KSeF v2 & Banking Continuity (Treasurer Handover)

- [ ] Check the KSeF v2 certificate expiry date and active environment (`PROD` / `DEMO` / `TEST`) in **Configurations**.
- [ ] Verify KSeF scheduled synchronisation (`ksefSync`) is healthy (`GET /ksef/status` reports `lastStatus: 'SUCCESS'` without stale errors).
- [ ] Verify organisation bank details in **Configurations** (`bankAccounts`: `primaryPlnIban`, `primaryEurIban`, `swiftBic`) and payout export settings (`bankExportSettings` for Erste Bank Polska `.txt` batches).
- [ ] Confirm bank statement CSV imports (`ERSTE_BANK_POLSKA`) are up to date through the handover date (`lastImportedBookingDate` in Monthly Reconciliation) and PLN/EUR closing balances match bank statements.

---

## 4. Fiscal Year, Budgets & Sub-Ledgers (Treasurer & Audit Commission)

- [ ] Confirm the previous fiscal year is formally closed in `configurations.finances.closedYears` with attached financial statement and resolution PDFs.
- [ ] Verify the current year's `AnnualBudget`, `OpeningBalances` (PLN/EUR bank starting balances, section trust reserves, term deposits, unspent operating surplus carryover), and budget calculation mode (`NET` vs `GROSS`) are properly set.
- [ ] Review open `AdvanceRecord` and `DelegationRecord` entries pending settlement, as well as active `TermDeposit` records carried forward across years.
- [ ] Verify local section sub-accounts (`SectionSubAccount` / `SectionProfileRecord`) have current `esnAccountsSectionCode` and section/university NIP mappings.
- [ ] Review versioned financial rules in the **Rules** tab and bilingual email templates (`TEMPLATES` in Configurations / `back-end/assets/*.hbs`).
- [ ] Export and store outside AWS the annual archival bundle: `cashflow_<year>.xlsx` and the Documents ZIP archive with **`includeKsefXml`** enabled.
