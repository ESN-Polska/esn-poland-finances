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
npm test                  # Bundles and runs all backend unit/domain/security regression test suites via esbuild + node --test
npm run validate:swagger  # Validates back-end/swagger.yaml OpenAPI schema
npm run typecheck         # TypeScript --noEmit check (including test/**/*.ts)
npm run lint              # Runs typecheck, validate:swagger, and static lint checks
```

Current test suites in `back-end/test/` include:

- `ksef.test.ts` — KSeF XML parsing, XAdES, sync logic
- `fxBudgetExecution.test.ts` — NBP FX & budget execution math
- `financesSync.test.ts` — Document/transaction reconciliation & cascade sync
- `sesRenderedTemplateParser.test.ts` & `requestEmailLanguage.test.ts` — Email rendering & bilingual threading
- `documentOcr.test.ts` — Textract OCR token caching, field parsing, and S3 attachment cleanup / orphan sweep invariants
- `securityAudit.test.ts`, `auditRegressions.test.ts`, `roleSecurityHardening.test.ts` — Auth/RBAC, guest tokens, portal isolation, and state-machine security regression invariants
- `portalTabAccess.test.ts`, `notificationEmailVerification.test.ts`, `userBankAccounts.test.ts`, `autoMatchAndFilters.test.ts`, `draftRemovedPrevYearLines.test.ts`, `cashflowXlsxExport.test.ts`, `budgetSameCodeRevExp.test.ts`, `codeLinks.test.ts`, `sectionOverdueDocs.test.ts`, `documentScanner.test.ts` — Domain, portal, and export suites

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

- Scheduled sweep runs weekly on Sunday at **02:00 UTC** (~`03:00 CET`) via EventBridge (`esn-poland-finances-<stage>-cleanupOrphanMedia`).
- Only removes private stage objects (`documents/<stage>/`, `receipts/<stage>/`, `ocr-cache/`) older than **24 hours** that are unreferenced across all DynamoDB tables and `configurations`. Public CDN prefixes (`public-documents/`, `images/`, `avatars/`, `assets/`) are left untouched.
- To run an on-demand sweep or inspect its summary logs:
  ```bash
  aws lambda invoke --function-name esn-poland-finances-prod-api-Fn_cleanupOrphanMedia --profile national-assembly /dev/stdout
  ```

### Emergency Application Lock & Session Revocation

- Administrators can enable `appLocked` in `Configurations` (via the Admin UI).
- `Fn_auth` runs with `resultsCacheTtl = 0s` (no authorizer cache), so `appLocked`, `blockedUserIds` (matched strictly by immutable OIDC `sub` / `userId`), revoked guest invitations, and role changes take effect immediately.
- Active JWTs expire after **24 hours** and can be revoked immediately for any user — including Administrators — via `PATCH /users/{userId}` with `{ "action": "REVOKE_SESSIONS" }`, which updates `tokensValidAfter` in DynamoDB.

---

## 6. Handover Checklist

For Board, Treasurer, Audit Commission, and IT Coordinator transitions, use the dedicated [Handover Checklist](handover-checklist.md).
