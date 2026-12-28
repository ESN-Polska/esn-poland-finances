# ESN Poland Finances app

**ESN Poland Finances** is an internal financial management and budget control platform created and developed for the [ESN Poland Federation](https://esn.pl) by [Szymon Cichy](https://github.com/szycic).

It streamlines federation and section budgeting, budget control, reimbursement and advance requests, invoice and cost document tracking, bank cashflow matching, internal financial reporting, and Polish National e-Invoicing System (**KSeF**) integration behind a single serverless web application.

## Tech Stack & Repository Structure

- `front-end/` — Angular 16 + Ionic 7 + Capacitor 5 SPA (`@ngx-translate/core`, `@idea-ionic/common`, `exceljs`, `pdf-lib`, `pdfjs-dist`), deployed to Amazon S3 + CloudFront.
- `back-end/` — Serverless AWS CDK (TypeScript) backend running on Node.js 22 AWS Lambda (`idea-aws`, `idea-toolbox`), API Gateway v2 HTTP API, Amazon DynamoDB (with AWS Backup on `prod`), Amazon S3, Amazon SES, Amazon SNS, Amazon Textract, and EventBridge.

## Documentation

- [Key Features](docs/features.md) — Key features overview.
- [System Architecture](docs/architecture.md) — AWS infrastructure and main system flows.
- [Domain Model & Accounting Rules](docs/domain-model.md) — Data model and accounting rules.
- [Operations & Developer Runbook](docs/runbook.md) — Local setup, deployment, backups, and operations.
- [Handover Checklist](docs/handover-checklist.md) — Board and IT handover checklist.
- [OpenAPI Specification](back-end/swagger.yaml) — HTTP API specification.

## Relationship to ESN Assembly

The project's AWS CDK multi-stack deployment pattern (`SESStack`, `ApiDomainStack`, `FrontEndStack` and the single-Lambda-per-resource layout), SES bounce blocklist handler (`sesNotifications`), use of the [Iter-IDEA](https://github.com/iter-idea) open-source packages (`idea-aws`, `idea-toolbox`, `@idea-ionic/common`), and foundational ESN brand theming/UI conventions were adapted from **[ESN Assembly app](https://github.com/uatisdeproblem/esn-assembly)** created by [Matteo Carbone](https://matteocarbone.com) for the [Erasmus Student Network](https://esn.org).

All financial domain modules, KSeF and NBP integrations, OCR document processing, OAuth2/OIDC login flow, private signed media handling, RBAC, and the vast majority of the frontend and backend codebase were built specifically for **ESN Poland Finances**.

## License & Attribution

![CC BY-NC-SA 4.0](https://img.shields.io/badge/License-CC%20BY--NC--SA%204.0-lightgrey.svg)

**[ESN Assembly app](https://github.com/uatisdeproblem/esn-assembly)** was created in 2023 by [Matteo Carbone](https://matteocarbone.com) for [Erasmus Student Network](https://esn.org); the latter is free to use it, develop it and maintain it at free will, forever. The original work is licensed under [CC BY-NC-SA 4.0](https://github.com/uatisdeproblem/esn-assembly/blob/main/LICENSE).

This repository contains an adapted and substantially expanded derivative work for the [ESN Poland Federation](https://esn.pl), developed by [Szymon Cichy](https://github.com/szycic), and is released under [CC BY-NC-SA 4.0](/LICENSE).
