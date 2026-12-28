# System Architecture

**ESN Poland Finances** is a serverless AWS application built with an Angular/Ionic SPA front-end and an AWS CDK (TypeScript) back-end deployed per stage (`dev`, `prod`).

For API endpoint contracts, see [`back-end/swagger.yaml`](../back-end/swagger.yaml).

---

## 1. High-Level Topology

```mermaid
flowchart LR
  User["Browser / PWA User"] -->|"HTTPS"| CF_FE["CloudFront (FrontEndStack)"]
  CF_FE --> S3_FE["S3 Front-End Bucket"]

  User -->|"HTTPS (Bearer JWT)"| APIGW["API Gateway v2 (ApiDomainStack + ApiStack)"]
  APIGW --> AuthFn["Lambda: auth (Authorizer)"]
  APIGW --> Handlers["Resource Lambdas (Node.js 22 ARM64)"]

  Handlers --> DDB["Amazon DynamoDB (Pay-Per-Request)"]
  Handlers --> S3_Media["S3 Media Bucket (Private + Public Prefixes)"]
  Handlers --> SSM["SSM Parameter Store + KMS (KsefSecretsKey)"]
  Handlers --> SES["Amazon SES (SESStack)"]
  Handlers --> Textract["AWS Textract (OCR)"]
  Handlers --> External["External APIs: ESN Accounts, KSeF v2, NBP"]

  EB_Ksef["EventBridge (30 min)"] --> KsefSync["Lambda: ksefSync"]
  EB_Contrib["EventBridge (1 day)"] --> RefreshContrib["Lambda: refreshContributors"]
  EB_Sweep["EventBridge (Weekly Sun 01:00 UTC)"] --> CleanupOrphans["Lambda: cleanupOrphanMedia"]
  SES -->|"Bounce/Complaint SNS"| SesNotif["Lambda: sesNotifications"]
  S3_Media -->|"Public Prefixes Only"| CF_Media["CloudFront CDN (MediaStack)"]
```

---

## 2. AWS CDK Stacks

All stacks are defined in [`back-end/deploy/main.ts`](../back-end/deploy/main.ts) and parameterised by [`back-end/deploy/environments.ts`](../back-end/deploy/environments.ts) (default region: `eu-central-1`).

### Shared / Global Stacks
| Stack ID | Source | Responsibility |
| :--- | :--- | :--- |
| `esn-poland-finances-ses` | [`ses-stack.ts`](../back-end/deploy/ses-stack.ts) | Verifies the SES domain identity (`esn-poland.link`) and provisions the SNS topic for bounce/complaint notifications. |
| `esn-poland-finances-api-domain` | [`api-domain-stack.ts`](../back-end/deploy/api-domain-stack.ts) | Creates the regional ACM certificate and custom API Gateway v2 domain (`api.finances.esn-poland.link`) with Route53 A-record. |
| `esn-poland-finances-media` | [`media-stack.ts`](../back-end/deploy/media-stack.ts) | Provisions `esn-poland-finances-media` S3 bucket (`BLOCK_ALL` public access, `versioned: true`, `RETAIN` policy, per-prefix lifecycle rules) and CloudFront CDN (`media.finances.esn-poland.link`). |

### Per-Stage Stacks (`--context stage=dev|prod`)
| Stack ID Pattern | Source | Responsibility |
| :--- | :--- | :--- |
| `esn-poland-finances-<stage>-api` | [`api-stack.ts`](../back-end/deploy/api-stack.ts) | DynamoDB tables (`deletionProtection` on `prod`), AWS Backup plan/vault + SNS alerts (`prod` only), HTTP API Gateway v2, Lambda authoriser, per-resource Lambda functions, KMS CMK for KSeF, IAM least-privilege policies, EventBridge schedules, and SES template S3 deployment. |
| `esn-poland-finances-<stage>-front-end` | [`front-end-stack.ts`](../back-end/deploy/front-end-stack.ts) | Private S3 bucket (`esn-poland-finances-<stage>-front-end`), CloudFront distribution with SPA 403/404 -> `/index.html` fallback, security response headers, and Route53 DNS records. |

---

## 3. Compute & API Layer (`ApiStack`)

Each logical resource maps to a dedicated Node.js 22 (`ARM_64`) Lambda bundled with esbuild (`NodejsFunction`). Default configuration is `512 MB` RAM and `30s` timeout, with targeted overrides:

- `auth`: `256 MB`, `30s` — HTTP API simple Lambda authoriser (`$request.header.Authorization`, `resultsCacheTtl: 0s`), fail-closed against `configurations` and `users` DynamoDB tables.
- `ksef`, `ksefSync`: `1024 MB`, `5 min` timeout — KSeF v2 API sync, XAdES XML signing, XML parsing, and PDF generation; granted access to `KsefSecretsKey` (KMS) and `/esn-poland-finances/<stage>/ksef/*` SSM parameters.
- `accountingDocuments`: `512 MB`, `60s` timeout — granted AWS Textract permissions (`DetectDocumentText`, `StartDocumentTextDetection`, `GetDocumentTextDetection`).
- `cleanupOrphanMedia`: `512 MB`, `2 min` timeout — weekly Sunday `01:00 UTC` (~`02:00 CET` / `03:00 CEST`) sweep that removes unreferenced stage objects (`documents/`, `receipts/`, `ocr-cache/`) older than 24h after scanning all DynamoDB reference tables.

All other Lambdas are explicitly denied access to KSeF SSM parameters via an inline `DenyKsefSsmAccess` IAM policy. API and background Lambdas that mutate state or handle system events hold append-only `dynamodb:PutItem` access to `audit_logs`, while SES email-sending permissions are scoped to `requests`, `configurations`, `users`, and `financialSubledgers` (covering request notifications, verification emails, and section overdue reminders).

### Public vs. Authenticated Routes & CORS
- **Unauthenticated**: `GET /configurations` (startup theme/app settings; restricted presets redacted), `GET/POST /login` (OAuth2/OIDC + guest token exchange, throttled at 10 req/s with burst 20 for `GET`, and 5 req/s with burst 15 for `POST`), `GET /contributors`.
- **Authenticated (`HttpAuthorizer`)**: `PUT/PATCH /configurations` and all endpoints for `/requests`, `/users`, `/media`, `/budgets`, `/accounting-documents`, `/document-inbox`, `/cashflow-transactions`, `/fiscal-reports`, `/financial-subledgers`, `/ksef/*`, and `/logs` (`/logs`, `/logs/export`).
- **Stage-Scoped CORS**: `prod` restricts API Gateway CORS origins strictly to production domains (`finances.esn-poland.link`, `finances.esn.pl`); `dev` additionally permits `dev.finances.esn-poland.link`, `http://localhost:8100`, and `http://localhost:4200`.

---

## 4. Storage Layer

### Amazon DynamoDB (`PAY_PER_REQUEST`, Point-in-Time Recovery enabled)
| Table Suffix | PK | GSIs / TTL | Purpose |
| :--- | :--- | :--- | :--- |
| `configurations` | `PK` (S) | — | Global app config, RBAC roles, email templates, guest invitations, KSeF config, closed years |
| `users` | `userId` (S) | — | User profiles synced from ESN Accounts OAuth2 |
| `contributors` | `PK` (S) | — | Cached GitHub contributors list |
| `idea_emailsBlocklist` | `email` (S) | TTL: `expiresAt` | SES bounce/complaint suppression list |
| `financial_requests` | `requestId` (S) | `byUser`, `byStatus` | Reimbursements, invoices to pay, advances, delegation settlements |
| `annual_budgets` | `year` (N) | — | Annual budgets, opening balances, amendment history, active draft |
| `accounting_documents` | `id` (S) | `byYear`, `byKsefNumber` | Cost/revenue/commission documents, KSeF metadata, code allocations, relations |
| `document_inbox` | `id` (S) | — | Global Document Inbox staging queue for PDF/image uploads, OCR draft fields, confidence metadata, and review status |
| `cashflow_transactions` | `id` (S) | `byYear` | Imported PLN/EUR bank transactions (`BANK`) and Cash Desk petty cash entries (`CASH`: `KP`/`KW`), settlements, direct budget coding |
| `fiscal_reports` | `id` (S) | `byYear` | Monthly/daily fiscal cash register reports |
| `financial_subledgers` | `id` (S) | `byYearType`, `bySubledgerType` | Sub-budgets/meetings, grants, advances, delegations, section sub-accounts, section profiles, internal transfers, term deposits, compensations, KSeF sync state, and execution caches |
| `audit_logs` | `PK` (S), `SK` (S) | `byCategory`, `byEntity`, TTL: `expiresAt` | Append-only audit (default 730d TTL), security (90d TTL), and system (90d TTL) logs |

*(Full table names follow `<project>-<stage>-<table>`.)*

On `prod`, all DynamoDB tables enforce `deletionProtection: true`, `RemovalPolicy.RETAIN`, and automated AWS Backup snapshots stored in `esn-poland-finances-prod-ddb-vault` (without Vault Lock; schedules run in UTC):
- **Weekly**: Sundays `02:00 UTC`, retained for 35 days.
- **Monthly**: 1st of each month `03:00 UTC`, retained for 365 days.
- **Yearly**: 1 January `04:00 UTC`, transitioned to cold storage after 90 days and retained for 1825 days (5 years).
- **Alerts**: Backup/restore job failures and expiries publish to SNS topic `esn-poland-finances-prod-backup-alerts` (`BackupAlertsTopic`).

### Amazon S3 (`esn-poland-finances-media`)
- **Public via CloudFront OAI (`media.finances.esn-poland.link`)**: `images/*`, `assets/*` (SES `.hbs` templates deployed from `back-end/assets/`), `avatars/*`, `public-documents/*`.
- **Private (blocked from CloudFront, served only via short-lived presigned URLs from `media` / domain handlers)**: `documents/<stage>/*`, `receipts/<stage>/*`, `ocr-cache/documents/<stage>/*`, `ocr-cache/receipts/<stage>/*`.
- **Versioning & Lifecycle rules**: `versioned: true` with `abortIncompleteMultipartUploadAfter` set to 7 days and `expiredObjectDeleteMarker: true` per managed prefix:
  - `downloads/`: current and noncurrent versions expire after 1 day.
  - `ocr-cache/`: noncurrent versions expire after 7 days.
  - `documents/prod/` and `receipts/prod/`: transition to `INFREQUENT_ACCESS` after 180 days; noncurrent versions expire after 180 days.
  - `documents/dev/` and `receipts/dev/`: noncurrent versions expire after 30 days.
  - `assets/`, `images/`, `avatars/`, `public-documents/`: noncurrent versions expire after 90 days.
- **CORS (`MediaStack`)**: Because the media bucket is shared across `dev` and `prod`, `allowedOrigins` always includes `https://finances.esn-poland.link`, `https://dev.finances.esn-poland.link`, `https://finances.esn.pl`, `http://localhost:8100`, and `http://localhost:4200`.

---

## 5. Key Cross-Service Flows

### Authentication & Authorisation Flow
```mermaid
sequenceDiagram
  participant FE as Front-End SPA
  participant Login as Lambda: login
  participant ESN as ESN Accounts OAuth2
  participant Auth as Lambda: auth
  participant DDB as DynamoDB (configurations/users)

  FE->>Login: GET /login (or guest invite code)
  Login-->>FE: Authorisation URL / Guest session
  FE->>ESN: User authorises
  ESN-->>FE: Authorisation code
  FE->>Login: POST /login (code)
  Login->>ESN: Exchange code + fetch /oauth/v2/userinfo
  Login->>DDB: Upsert user + read RBAC role mappings
  Login-->>FE: Signed HS256 App JWT (24h, minimal claims)

  FE->>Auth: API request with Bearer JWT
  Auth->>Auth: Verify HS256 JWT (SSM secret)
  Auth->>DDB: Check users (tokensValidAfter, live OAuth roles) & configurations (blockedUserIds, appLocked, appLockedAt, guest status)
  Auth-->>FE: Authorised context (principalId + slim user permissions)
```

### Private Attachment & OCR Flow
1. Front-end requests an upload/view presigned URL from `/media` (`back-end/src/handlers/media.ts`), which verifies ownership/RBAC (`request`, `document`, `document_inbox`, `subledger`, `fiscal`, `closed_year`, `assigned_context`) before issuing a short-lived S3 URL (`s3SignedUrls.ts`).
2. When OCR is triggered (`POST /accounting-documents/ocr`), `documentOcrService.ts` checks `ocr-cache/<s3Key>.ocr.json` first.
3. On cache miss, it invokes AWS Textract (`DetectDocumentText` for images/single-page PDFs, or `StartDocumentTextDetection` + bounded polling with non-blocking `jobId` resumption for multi-page PDFs), extracts normalised `LINE`/`WORD` tokens with bounding boxes, and persists the result to `ocr-cache/` for future instant loads.
4. For files staged in **Document Inbox** (`/document-inbox`), the front-end runs deterministic field extraction (`extractDocumentDraftFromOcrTokens`) on those OCR tokens, saves draft suggestions into `document_inbox`, and lets a reviewer inspect, edit, or discard items before saving them as final `DocumentRecord` entries in `accounting_documents`.

### S3 Attachment Cleanup & Safety Guarantees (`attachmentCleanup.ts`)
1. **Mutation / Deletion Diff Cleanup**: Deleting or editing records with attachments in `accountingDocuments`, `documentInbox` (`DELETE /document-inbox/{id}?deleteAttachment=true`), `financialSubledgers` (delegations, compensations, monthly `reconciliation` statements), `fiscalReports`, `requests`, or `configurations` (`closedYears`) computes removed/replaced S3 keys via `cleanupRemovedAttachmentsFromS3` and deletes unreferenced private files plus their `ocr-cache/` JSON files.
2. **Unsaved Form Session Cleanup (`DELETE /media?s3Key=...`)**: Front-end editors (`SessionUploadTracker`) delete newly uploaded, unpersisted keys when removed before saving, on modal/drawer dismissal, or via `keepalive` fetch on `pagehide` (preserving local request drafts in `localStorage`).
3. **Weekly Scheduled Orphan Sweep (`cleanupOrphanMedia`)**: Runs every Sunday at `01:00 UTC` (~`02:00 CET` / `03:00 CEST`) across `documents/<stage>/`, `receipts/<stage>/`, and `ocr-cache/` for objects older than `24h`.
4. **Reference Guard & Fail-Safe**: Before any `s3:DeleteObject`, `attachmentCleanup.ts` checks all 6 DynamoDB tables (`accounting_documents` including `ksefXmlS3Key`, `document_inbox`, `financial_requests`, `financial_subledgers`, `fiscal_reports`, and all URLs/paths inside `configurations`, including **Configurations > Resources**). If any reference table scan fails, cleanup aborts without deleting objects. Public CDN prefixes (`public-documents/`, `images/`, `avatars/`, `assets/`) are intentionally excluded from the sweep.
