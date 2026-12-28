# Operations & Developer Runbook

This runbook covers local development, testing, deployment, required AWS secrets, and recurring operational procedures for **ESN Poland Finances**.

---

## 1. Prerequisites & Tooling

- **Node.js**: `22.x` (matches the `NODEJS_22_X` AWS Lambda runtime in `ApiStack`).
- **AWS CLI** configured with access to the target AWS account (default region: `eu-central-1`, profile `national-assembly` used across [`back-end/deploy.sh`](../back-end/deploy.sh), [`front-end/release.sh`](../front-end/release.sh), and the `logs` script in [`back-end/package.json`](../back-end/package.json)).
- **AWS CDK v2** (`npx cdk` from `back-end/`).
- **Ionic / Angular CLI** (`front-end/` uses Angular 16 + Ionic 7 + Capacitor 5).

---

## 2. Local Development & Verification

### Back-End (`back-end/`)

```bash
cd back-end
npm ci
npm run compile           # TypeScript build check
npm test                  # Bundles and runs all backend test suites via esbuild + node --test
npm run validate:swagger  # Validates back-end/swagger.yaml OpenAPI schema
npm run typecheck         # TypeScript --noEmit check (including test/**/*.ts)
npm run lint              # Runs typecheck, validate:swagger, and static lint checks
```

Test suites live in [`back-end/test/`](../back-end/test/) and are wired in [`back-end/package.json`](../back-end/package.json) across five areas:

- **KSeF, FX & Budget Execution**: `ksef.test.ts`, `fxBudgetExecution.test.ts`, `budgetSameCodeRevExp.test.ts`, `draftRemovedPrevYearLines.test.ts`, `multiYearSectionsAndRollover.test.ts`
- **Reconciliation, Cash Desk, Grants & Sub-Ledgers**: `financesSync.test.ts`, `cashDeskAndBalance.test.ts`, `grants.test.ts`, `advanceSettlement.test.ts`, `delegationAdvanceLink.test.ts`, `delegationOwnerAccess.test.ts`, `codeLinks.test.ts`, `sectionOverdueDocs.test.ts`, `autoMatchAndFilters.test.ts`
- **Documents, OCR & Exports**: `documentOcr.test.ts`, `documentScanner.test.ts`, `cashflowXlsxExport.test.ts`, `documentsZipExport.test.ts`, `advanceSummaryPdf.test.ts`
- **Security, RBAC, Auth & Handlers**: `securityAudit.test.ts`, `auditRegressions.test.ts`, `roleSecurityHardening.test.ts`, `portalTabAccess.test.ts`, `userBankAccounts.test.ts`, `auditLogs.test.ts`, and `handlers.*.test.ts`
- **Email & Templates**: `sesRenderedTemplateParser.test.ts`, `requestEmailLanguage.test.ts`, `notificationEmailVerification.test.ts`, `sesEmailLogger.test.ts`

### Front-End (`front-end/`)

1. Check [`front-end/src/environments/environment.idea.ts`](../front-end/src/environments/environment.idea.ts):
   - Set `const STAGE = 'dev';` (or `'prod'`) to point local traffic at the desired API stage (`https://api.finances.esn-poland.link/<stage>`).
2. Run locally:

```bash
cd front-end
npm ci
npm start                 # Runs `ionic serve --no-open --external` (default port 8100)
npm run typecheck         # TypeScript --noEmit check
npm run lint              # Runs typecheck, ngc --noEmit, and static lint checks
npm run build             # Production build (`ionic build --prod`)
```

> Note: In `dev` (`STAGE === 'dev'`), `login.ts` accepts `localhost` / loopback / RFC 1918 LAN redirect bases (`?localhost=...`), and the SPA OAuth callback accepts loopback `state=local:...` bounces (`localhost` / `127.0.0.1`) strictly in `dev` (non-`prod` stage and non-prod hostnames). Production builds reject `localhost` and `state=local:...` bounces.

---

## 3. Required AWS SSM Parameters & Certificates

CDK provisions the infrastructure, but the following secrets must exist in **AWS Systems Manager Parameter Store** (in `eu-central-1`) per stage:

| Parameter Path                                              | Type                      | Purpose                                                              | Managed By                         |
| :---------------------------------------------------------- | :------------------------ | :------------------------------------------------------------------- | :--------------------------------- |
| `/esn-poland-finances/<stage>/auth`                         | `SecureString`            | HS256 JWT signing secret (legacy `/esn-poland-finances/auth` fallback applies **only in `prod`**, removed in `dev`) | Admin / AWS Console                |
| `/esn-poland-finances/<stage>/oauth/client_id`              | `String` / `SecureString` | ESN Accounts OAuth2 Client ID                                        | Admin / AWS Console                |
| `/esn-poland-finances/<stage>/oauth/client_secret`          | `SecureString`            | ESN Accounts OAuth2 Client Secret                                    | Admin / AWS Console                |
| `/esn-poland-finances/<stage>/ksef/certificate_pem`         | `SecureString` (KMS)      | KSeF v2 public certificate PEM                                       | App Admin UI (`/ksef/credentials`) |
| `/esn-poland-finances/<stage>/ksef/private_key_pem`         | `SecureString` (KMS)      | KSeF v2 private key PEM                                              | App Admin UI (`/ksef/credentials`) |
| `/esn-poland-finances/<stage>/ksef/private_key_passphrase`  | `SecureString` (KMS)      | Optional private key passphrase                                      | App Admin UI (`/ksef/credentials`) |
| `/esn-poland-finances/<stage>/ksef/subject_identifier_type` | `String` / `SecureString` | KSeF subject identifier type                                         | App Admin UI (`/ksef/credentials`) |

Additional domain prerequisites defined in [`back-end/deploy/environments.ts`](../back-end/deploy/environments.ts):

- Route53 Hosted Zone for `esn-poland.link`.
- ACM certificate in `us-east-1` for `PROD_CUSTOM_DOMAIN` (`finances.esn.pl`), referenced by `frontEndCertificateARN`.

---

## 4. Deployment

### Back-End Deployment (`back-end/deploy.sh`)

```bash
cd back-end
./deploy.sh dev     # Installs deps, cleans, compiles TS, deploys dev stacks (--context stage=dev --all)
./deploy.sh prod    # Same for prod stacks
./deploy.sh quick   # Fast dev API hotswap (`--exclusively --hotswap` on esn-poland-finances-dev-api)
```

> **Safety check**: In `environments.ts`, `prod` sets `destroyDataOnDelete: false` (`RemovalPolicy.RETAIN`), while `dev` sets `destroyDataOnDelete: true` (`RemovalPolicy.DESTROY`). Never run destructive stack deletions against `prod`.

### Front-End Deployment (`front-end/release.sh`)

```bash
cd front-end
./release.sh dev    # Temporarily sets STAGE='dev', builds prod bundle, syncs ./www to dev S3, invalidates CloudFront
./release.sh prod   # Same for prod (finances.esn-poland.link / finances.esn.pl)
```

`release.sh` automatically restores the original `STAGE` line in `environment.idea.ts` on exit via `trap`.

---

## 5. Operational Procedures & Troubleshooting

### Logs & Monitoring

Tail an API Lambda's JSON logs in CloudWatch:

```bash
aws logs tail /aws/lambda/esn-poland-finances-prod-api-Fn_ksefSync --follow --profile national-assembly
```

Replace `Fn_ksefSync` with any handler name from `apiResources` in [`main.ts`](../back-end/deploy/main.ts) (e.g. `Fn_auth`, `Fn_login`, `Fn_requests`, `Fn_accountingDocuments`).

### KSeF v2 Sync Issues

- Scheduled sync runs every **30 minutes** via EventBridge (`esn-poland-finances-<stage>-ksefSync`).
- Sync state, watermarks (`lastWatermarkSubject1..3`), and recent run summaries live in `financial_subledgers` under `id: 'ksef_sync_state'`.
- A distributed lock (`isRunning`, `lockExpiresAt`, 6-minute TTL) prevents overlapping runs. If a sync fails mid-flight, inspect CloudWatch logs for `Fn_ksefSync` or `Fn_ksef`; the lock automatically expires after 6 minutes.
- Remember to rotate/replace the KSeF certificate via the app's KSeF configuration UI before expiry; credentials are encrypted using the stack's `KsefSecretsKey` KMS key.

### Email Deliverability (SES)

- Default Handlebars templates live in `back-end/assets/*.hbs` and are deployed to `s3://esn-poland-finances-media/assets/<stage>` during CDK deploy.
- Bounced/complained addresses are pushed via SNS to `sesNotifications` and recorded in `idea_emailsBlocklist` (with TTL) so subsequent sends skip them.

### S3 Attachment Cleanup (`cleanupOrphanMedia`)

- Scheduled sweep runs weekly on Sunday at **01:00 UTC** (~`02:00 CET` / `03:00 CEST`) via EventBridge (`esn-poland-finances-<stage>-cleanupOrphanMedia`).
- Only removes private stage objects (`documents/<stage>/`, `receipts/<stage>/`, `ocr-cache/`) older than **24 hours** that are unreferenced across all DynamoDB tables and `configurations`. Public CDN prefixes (`public-documents/`, `images/`, `avatars/`, `assets/`) are left untouched.
- Because `esn-poland-finances-media` has S3 versioning enabled, `DeleteObject` creates a delete marker and keeps the previous version recoverable per lifecycle retention (`180d` for `prod` `documents/` & `receipts/`, `30d` for `dev`, `7d` for `ocr-cache/`, `1d` for `downloads/`, `90d` for public prefixes).
- To run an on-demand sweep or inspect its summary logs:
  ```bash
  aws lambda invoke --function-name esn-poland-finances-prod-api-Fn_cleanupOrphanMedia --profile national-assembly /dev/stdout
  ```

### Backups & Disaster Recovery (`prod`)

1. **Verify DynamoDB Advanced Features opt-in (required for cold storage transition)**:
   Transitioning yearly DynamoDB recovery points to cold storage after 90 days requires `DynamoDB: true` in `ResourceTypeManagementPreference` for `eu-central-1`:
   ```bash
   aws backup describe-region-settings --region eu-central-1 --profile national-assembly
   # If DynamoDB is false in ResourceTypeManagementPreference:
   aws backup update-region-settings \
     --resource-type-opt-in-preference DynamoDB=true \
     --resource-type-management-preference DynamoDB=true \
     --region eu-central-1 --profile national-assembly
   ```

2. **Manage alert email subscriptions on SNS (`BackupAlertsTopicArn`)**:
   `ApiStack` (`prod`) creates the SNS topic `esn-poland-finances-prod-backup-alerts` without hardcoding an email address in the repository. It receives `BACKUP_JOB_FAILED`, `BACKUP_JOB_EXPIRED`, and `RESTORE_JOB_FAILED` events from `esn-poland-finances-prod-ddb-vault`. After deploying, subscribe the IT/Board email address and confirm the link sent by AWS:
   ```bash
   # Subscribe an email address:
   aws sns subscribe \
     --topic-arn <BackupAlertsTopicArn-from-stack-output> \
     --protocol email \
     --notification-endpoint <alerts-email> \
     --region eu-central-1 --profile national-assembly

   # List current subscriptions (to find SubscriptionArn):
   aws sns list-subscriptions-by-topic \
     --topic-arn <BackupAlertsTopicArn-from-stack-output> \
     --region eu-central-1 --profile national-assembly

   # Unsubscribe a confirmed email address (PendingConfirmation entries expire automatically after 3 days):
   aws sns unsubscribe \
     --subscription-arn <SubscriptionArn> \
     --region eu-central-1 --profile national-assembly
   ```

3. **Check recovery points & trigger an ad-hoc backup**:
   ```bash
   aws backup list-recovery-points-by-backup-vault \
     --backup-vault-name esn-poland-finances-prod-ddb-vault \
     --region eu-central-1 --profile national-assembly

   # Example on-demand backup of a single table (e.g. configurations):
   aws backup start-backup-job \
     --backup-vault-name esn-poland-finances-prod-ddb-vault \
     --resource-arn arn:aws:dynamodb:eu-central-1:<account-id>:table/esn-poland-finances-prod-configurations \
     --iam-role-arn arn:aws:iam::<account-id>:role/service-role/AWSBackupDefaultServiceRole \
     --region eu-central-1 --profile national-assembly
   ```

4. **Restore a DynamoDB table from AWS Backup (into a new table first)**:
   Restore to a temporary table name (via the AWS Backup Console or `aws dynamodb restore-table-from-backup` / `aws backup start-restore-job`), verify its contents, and only then decide whether to swap/migrate data. Note that for TTL-enabled tables (`audit_logs`, `idea_emailsBlocklist`), items whose `expiresAt` is in the past will be automatically removed by DynamoDB TTL after restore.
   All `prod` tables have `deletionProtection: true` — intentionally deleting a `prod` table requires disabling deletion protection first:
   ```bash
   aws dynamodb update-table \
     --table-name esn-poland-finances-prod-<table> \
     --no-deletion-protection-enabled \
     --region eu-central-1 --profile national-assembly
   ```

5. **Restore a DynamoDB table from PITR (last 35 days)**:
   ```bash
   aws dynamodb restore-table-to-point-in-time \
     --source-table-name esn-poland-finances-prod-<table> \
     --target-table-name esn-poland-finances-prod-<table>-restore \
     --restore-date-time 2026-12-01T10:00:00Z \
     --region eu-central-1 --profile national-assembly
   ```

6. **Recover a deleted or overwritten file from S3 versions**:
   ```bash
   aws s3api list-object-versions \
     --bucket esn-poland-finances-media \
     --prefix documents/prod/<path> \
     --profile national-assembly

   # Option A: remove the delete marker to restore the deleted object immediately:
   aws s3api delete-object \
     --bucket esn-poland-finances-media \
     --key documents/prod/<path> \
     --version-id <delete-marker-version-id> \
     --profile national-assembly

   # Option B: copy a previous noncurrent version back as the latest version:
   aws s3api copy-object \
     --bucket esn-poland-finances-media \
     --copy-source "esn-poland-finances-media/documents/prod/<path>?versionId=<old-version-id>" \
     --key documents/prod/<path> \
     --profile national-assembly
   ```

7. **Annual off-AWS archive & secrets note**:
   - In addition to automated AWS backups, download the yearly `cashflow_<year>.xlsx` and documents ZIP archive with **`includeKsefXml` checked** and store them outside AWS (e.g., Board/Audit archival storage).
   - AWS Backup covers DynamoDB tables only (including `financial_requests` and `configurations`), and S3 versioning protects attachments for 180 days on `prod`. **SSM Parameter Store secrets** (JWT secret, OAuth2 credentials, KSeF certificate and private key) are not covered by AWS Backup — keep an encrypted offline backup of the KSeF certificate/key with IT / Treasurer.

### Audit Logs & Retention (`audit_logs`)

- All critical mutations, auth/session actions, KSeF syncs, OCR jobs, SES sends, and cleanup sweeps record entries in `audit_logs` (`MONTH#YYYY-MM` partitions).
- Retention periods are configurable in **Configurations > Logs** (`logsConfig`): defaults are **730 days** (`auditRetentionDays`), **90 days** (`securityRetentionDays`), and **90 days** (`systemRetentionDays`), enforced automatically via DynamoDB TTL (`expiresAt`).
- Users with `configurations.logs` (`AppPermission.CONFIGURATIONS.LOGS`) can query `GET /logs` and export CSV batches via `GET /logs/export`.

### Emergency Application Lock & Session Revocation

- Administrators can enable `appLocked` in `Configurations` (via the Admin UI).
- `Fn_auth` runs with `resultsCacheTtl = 0s` (no authoriser cache), so `appLocked`, `blockedUserIds` (matched strictly by immutable OIDC `sub` / `userId`), revoked guest invitations, and role changes take effect immediately.
- Active JWTs expire after **24 hours** and can be revoked immediately for any user — including Administrators — via `PATCH /users/{userId}` with `{ "action": "REVOKE_SESSIONS" }`, which updates `tokensValidAfter` in DynamoDB.

---

## 6. Handover Checklist

For Board, Treasurer, Audit Commission, and IT responsible transitions, use the dedicated [Handover Checklist](handover-checklist.md).
