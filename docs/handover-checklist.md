# Handover Checklist (Board & IT Transition)

Use this checklist when transitioning **ESN Poland Finances** between outgoing and incoming National Boards, Treasurers, Audit Commissions, and IT responsibles.

For CLI commands, SSM parameter paths, and troubleshooting procedures, see the [Operations & Developer Runbook](runbook.md).

---

## 1. AWS & Repository Access (IT Handover)

- [ ] Confirm AWS IAM / SSO access to the AWS account (`eu-central-1` for back-end stacks, `us-east-1` for the CloudFront ACM certificate used by `finances.esn.pl`).
- [ ] Configure the local `national-assembly` AWS CLI profile expected by [`back-end/deploy.sh`](../back-end/deploy.sh), [`front-end/release.sh`](../front-end/release.sh), and `npm run logs` in [`back-end/package.json`](../back-end/package.json).
- [ ] Verify access to the Route53 hosted zone (`esn-poland.link`) and check SES domain identity health (`esn-poland-finances-ses`).
- [ ] Confirm SSM Parameter Store secrets are present and current for both `dev` and `prod`:
  - `/esn-poland-finances/<stage>/auth` (JWT signing secret)
  - `/esn-poland-finances/<stage>/oauth/client_id` & `client_secret`
- [ ] Verify automated DynamoDB backups in `esn-poland-finances-prod-ddb-vault` (`eu-central-1`) are completing cleanly and update email subscriptions on SNS topic `esn-poland-finances-prod-backup-alerts`.
- [ ] Confirm GitHub repository access and verify local checks pass:
  - Back-end (`back-end/`): `npm run typecheck`, `npm run lint`, `npm test`, `npm run validate:swagger`
  - Front-end (`front-end/`): `npm run typecheck`, `npm run lint`, `npm run build`

---

## 2. ESN Accounts, Roles & Security (IT & Board)

- [ ] Confirm admin access to the ESN Accounts OAuth2 application (`https://accounts.esn.org`).
- [ ] Update administrator, reviewer, and auditor role mappings in **Configurations > Roles** (and user role assignments) for the incoming Board and Audit Commission.
- [ ] Review access rules for **My Section** and **My Budget** portals, per-sub-budget viewer assignments, and restricted request field presets in **Configurations**.
- [ ] Audit active guest invitations in **Configurations > Guests** and revoke any expired or unnecessary links.
- [ ] Review blocked users and confirm the application lock is disabled unless maintenance is underway.

---

## 3. KSeF v2 & Banking Continuity (Treasurer Handover)

- [ ] Check the KSeF v2 certificate expiry date and active environment (`PROD` / `DEMO` / `TEST`) in **Configurations > Finances**.
- [ ] Confirm scheduled KSeF synchronisation is healthy (`GET /ksef/status` reports `SUCCESS` without stale errors).
- [ ] Verify the organisation's PLN/EUR IBANs, SWIFT/BIC, and Erste Bank Polska `.txt` payout export settings in **Configurations**.
- [ ] Confirm bank statement CSV imports (`ERSTE_BANK_POLSKA`) are up to date through the handover date and PLN/EUR closing balances in Monthly Reconciliation match bank statements.

---

## 4. Fiscal Year, Budgets & Sub-Ledgers (Treasurer & Audit Commission)

- [ ] Confirm the previous fiscal year is closed in **Configurations > Finances**, with its financial statement, resolution, and frozen audit archive PDFs attached.
- [ ] Verify the current year's annual budget, budget calculation mode (`NET` vs `GROSS`), and opening balances (PLN/EUR bank accounts, Cash Desk, section trust reserves, term deposits, and prior-year operating surplus carryover).
- [ ] Review the Cash Desk petty cash limit and confirm monthly Cash Reports (`KP`/`KW`) and count protocols match physical cash on hand.
- [ ] Verify document export branding (entity name, NIP, organisation name, and PDF footer style) in **Configurations > Exports / Finances**.
- [ ] Review open advances, delegations, and grants pending settlement, as well as active term deposits carried forward from previous years.
- [ ] Verify local section profiles have up-to-date ESN Accounts section codes and section/university NIP mappings, and review overdue invoice reminder settings.
- [ ] Review versioned financial rules in **Rules** and bilingual email templates in **Configurations > Templates**.
- [ ] Export and store outside AWS the annual archival bundle: `cashflow_<year>.xlsx` and the Documents ZIP archive with **include KSeF XML** enabled.
