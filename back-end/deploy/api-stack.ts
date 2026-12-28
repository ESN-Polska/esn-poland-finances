import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as Lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as IAM from 'aws-cdk-lib/aws-iam';
import * as KMS from 'aws-cdk-lib/aws-kms';
import * as ApiGw from 'aws-cdk-lib/aws-apigatewayv2';
import * as ApiGwAlpha from '@aws-cdk/aws-apigatewayv2-alpha';
import * as ApiGwAlphaIntegrations from '@aws-cdk/aws-apigatewayv2-integrations-alpha';
import * as ApiGwAlphaAuthorizers from '@aws-cdk/aws-apigatewayv2-authorizers-alpha';
import * as DDB from 'aws-cdk-lib/aws-dynamodb';
import * as S3 from 'aws-cdk-lib/aws-s3';
import * as S3Deployment from 'aws-cdk-lib/aws-s3-deployment';
import * as Backup from 'aws-cdk-lib/aws-backup';
import * as SNS from 'aws-cdk-lib/aws-sns';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { SnsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { Rule, Schedule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction as LambdaFunctionTarget } from 'aws-cdk-lib/aws-events-targets';

export interface ApiProps extends cdk.StackProps {
  project: string;
  stage: string;
  apiDomain: string;
  mediaDomain?: string;
  resourceControllers: ResourceController[];
  tables: { [tableName: string]: DDBTable };
  mediaBucketArn: string;
  ses: { identityArn: string; notificationTopicArn: string };
  removalPolicy: RemovalPolicy;
  deletionProtection?: boolean;
  enableBackups?: boolean;
  lambdaLogLevel: 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
  appDomain: string;
}

export interface ResourceController {
  name: string;
  paths?: string[];
  isAuthFunction?: boolean;
}

export interface DDBTable {
  PK: DDB.Attribute;
  SK?: DDB.Attribute;
  indexes?: DDB.GlobalSecondaryIndexProps[];
  stream?: DDB.StreamViewType;
  expiresAtField?: string;
}

const defaultLambdaFnProps: NodejsFunctionProps = {
  runtime: Lambda.Runtime.NODEJS_22_X,
  architecture: Lambda.Architecture.ARM_64,
  timeout: Duration.seconds(30),
  memorySize: 512,
  bundling: { minify: true, sourceMap: true },
  environment: { NODE_OPTIONS: '--enable-source-maps' },
  loggingFormat: Lambda.LoggingFormat.JSON
};

const defaultDDBTableProps = {
  billingMode: DDB.BillingMode.PAY_PER_REQUEST,
  pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true }
};

export class ApiStack extends cdk.Stack {
  public readonly httpApi: ApiGwAlpha.HttpApi;
  public readonly ddbTables: { [name: string]: DDB.Table } = {};
  public readonly functions: { [name: string]: NodejsFunction } = {};

  constructor(scope: Construct, id: string, props: ApiProps) {
    super(scope, id, props);

    const region = cdk.Stack.of(this).region;
    const domainName = props.apiDomain.split('.').slice(-2).join('.');

    // 1. Create DynamoDB Tables
    for (const [tableName, tableDef] of Object.entries(props.tables)) {
      const fullTableName = `${props.project}-${props.stage}-${tableName}`;
      const table = new DDB.Table(this, `Table_${tableName}`, {
        tableName: fullTableName,
        partitionKey: tableDef.PK,
        sortKey: tableDef.SK,
        billingMode: defaultDDBTableProps.billingMode,
        pointInTimeRecoverySpecification: defaultDDBTableProps.pointInTimeRecoverySpecification,
        removalPolicy: props.removalPolicy,
        deletionProtection: props.deletionProtection ?? false,
        timeToLiveAttribute: tableDef.expiresAtField,
        stream: tableDef.stream
      });

      if (tableDef.indexes) {
        for (const idx of tableDef.indexes) {
          table.addGlobalSecondaryIndex(idx);
        }
      }

      this.ddbTables[tableName] = table;
    }

    // 2. Dedicated KMS key for KSeF secrets in SSM Parameter Store
    const ksefSecretsKey = new KMS.Key(this, 'KsefSecretsKey', {
      description: `CMK for ${props.project} ${props.stage} KSeF certificate and private key`,
      enableKeyRotation: true,
      removalPolicy: props.removalPolicy
    });

    // 3. Base Environment Variables for Lambda Functions
    const lambdaEnv: { [key: string]: string } = {
      STAGE: props.stage,
      PROJECT: props.project,
      APP_DOMAIN: props.appDomain,
      SES_IDENTITY_ARN: props.ses.identityArn,
      SES_NOTIFICATION_TOPIC_ARN: props.ses.notificationTopicArn,
      SES_SOURCE_ADDRESS: `no-reply@${domainName}`,
      SES_REGION: region,
      LOG_LEVEL: props.lambdaLogLevel,
      S3_BUCKET_MEDIA: `${props.project}-media`,
      S3_IMAGES_FOLDER: `images/${props.stage}`,
      S3_ASSETS_FOLDER: `assets/${props.stage}`,
      MEDIA_DOMAIN: props.mediaDomain || `media.${domainName}`
    };
    for (const [tableName, table] of Object.entries(this.ddbTables)) {
      lambdaEnv[`DDB_TABLE_${tableName}`] = table.tableName;
    }

    // 3. Create Lambda Authorizer if present
    let httpAuthorizer: ApiGwAlphaAuthorizers.HttpLambdaAuthorizer | undefined;
    const authController = props.resourceControllers.find(c => c.isAuthFunction);
    if (authController) {
      const authFn = new NodejsFunction(this, `Fn_${authController.name}`, {
        ...defaultLambdaFnProps,
        entry: `src/handlers/${authController.name}.ts`,
        environment: lambdaEnv,
        memorySize: 256
      });
      this.functions[authController.name] = authFn;

      httpAuthorizer = new ApiGwAlphaAuthorizers.HttpLambdaAuthorizer(
        'HttpAuthorizer',
        authFn,
        {
          responseTypes: [ApiGwAlphaAuthorizers.HttpLambdaResponseType.SIMPLE],
          identitySource: ['$request.header.Authorization'],
          resultsCacheTtl: Duration.seconds(0)
        }
      );
    }

    const stageCorsOrigins =
      props.stage === 'prod'
        ? [`https://${props.appDomain}`, 'https://finances.esn-poland.link', 'https://finances.esn.pl']
        : [
            `https://${props.appDomain}`,
            'https://finances.esn-poland.link',
            'https://dev.finances.esn-poland.link',
            'https://finances.esn.pl',
            'http://localhost:8100',
            'http://localhost:4200'
          ];

    // 4. Create HTTP API Gateway v2
    this.httpApi = new ApiGwAlpha.HttpApi(this, 'HttpApi', {
      apiName: `${props.project}-${props.stage}-api`,
      corsPreflight: {
        allowHeaders: ['Authorization', 'Content-Type', 'X-Requested-With'],
        allowMethods: [
          ApiGwAlpha.CorsHttpMethod.GET,
          ApiGwAlpha.CorsHttpMethod.POST,
          ApiGwAlpha.CorsHttpMethod.PUT,
          ApiGwAlpha.CorsHttpMethod.PATCH,
          ApiGwAlpha.CorsHttpMethod.DELETE,
          ApiGwAlpha.CorsHttpMethod.OPTIONS
        ],
        allowOrigins: Array.from(new Set(stageCorsOrigins))
      }
    });

    // Apply per-route throttling on public /login endpoints to mitigate brute-force / token guessing
    const defaultCfnStage = this.httpApi.defaultStage?.node.defaultChild as ApiGw.CfnStage | undefined;
    if (defaultCfnStage) {
      defaultCfnStage.addPropertyOverride('RouteSettings', {
        'GET /login': { ThrottlingBurstLimit: 20, ThrottlingRateLimit: 10 },
        'POST /login': { ThrottlingBurstLimit: 15, ThrottlingRateLimit: 5 }
      });
    }

    // 5. Create Controller Lambda Functions and Register Routes
    for (const controller of props.resourceControllers) {
      if (controller.isAuthFunction) continue;

      const isHeavyKsefFn = controller.name === 'ksef' || controller.name === 'ksefSync';
      const isOcrDocsFn = controller.name === 'accountingDocuments';
      const isCleanupFn = controller.name === 'cleanupOrphanMedia';
      const fn = new NodejsFunction(this, `Fn_${controller.name}`, {
        ...defaultLambdaFnProps,
        ...(isHeavyKsefFn ? { timeout: Duration.minutes(5), memorySize: 1024 } : {}),
        ...(isOcrDocsFn ? { timeout: Duration.seconds(60) } : {}),
        ...(isCleanupFn ? { timeout: Duration.minutes(2) } : {}),
        entry: `src/handlers/${controller.name}.ts`,
        environment: {
          ...lambdaEnv,
          ...(isHeavyKsefFn ? { KSEF_KMS_KEY_ID: ksefSecretsKey.keyArn } : {})
        }
      });
      this.functions[controller.name] = fn;

      // Register routes if controller specifies paths
      if (controller.paths && controller.paths.length > 0) {
        const integration = new ApiGwAlphaIntegrations.HttpLambdaIntegration(
          `Integration_${controller.name}`,
          fn
        );

        for (const path of controller.paths) {
          if (controller.name === 'configurations' && path === '/configurations') {
            // GET /configurations is public (loaded on app startup before auth)
            this.httpApi.addRoutes({
              path,
              methods: [ApiGwAlpha.HttpMethod.GET],
              integration,
              authorizer: undefined
            });
            // PUT /configurations is protected
            this.httpApi.addRoutes({
              path,
              methods: [ApiGwAlpha.HttpMethod.PUT, ApiGwAlpha.HttpMethod.PATCH],
              integration,
              authorizer: httpAuthorizer
            });
          } else if (path === '/login' || path === '/contributors') {
            this.httpApi.addRoutes({
              path,
              methods: [ApiGwAlpha.HttpMethod.GET],
              integration,
              authorizer: undefined
            });
            if (path === '/login') {
              this.httpApi.addRoutes({
                path,
                methods: [ApiGwAlpha.HttpMethod.POST],
                integration,
                authorizer: undefined
              });
            }
          } else {
            const isPublic = path === '/public-info';
            this.httpApi.addRoutes({
              path,
              methods: [
                ApiGwAlpha.HttpMethod.GET,
                ApiGwAlpha.HttpMethod.POST,
                ApiGwAlpha.HttpMethod.PUT,
                ApiGwAlpha.HttpMethod.PATCH,
                ApiGwAlpha.HttpMethod.DELETE
              ],
              integration,
              authorizer: isPublic ? undefined : httpAuthorizer
            });
          }
        }
      }
    }

    // 6. Least-Privilege IAM Policies (DynamoDB, S3, SSM, SES)
    const account = cdk.Stack.of(this).account;
    const ssmParamArn = (suffix: string) =>
      `arn:aws:ssm:${region}:${account}:parameter/${props.project}/${suffix}`;
    const ksefSsmArnPattern = ssmParamArn(`${props.stage}/ksef/*`);

    const grantTables = (fnName: string, readTables: string[], writeTables: string[] = []) => {
      const fn = this.functions[fnName];
      if (!fn) return;
      for (const tbl of readTables) {
        this.ddbTables[tbl]?.grantReadData(fn);
      }
      for (const tbl of writeTables) {
        this.ddbTables[tbl]?.grantReadWriteData(fn);
      }
    };

    const grantS3Prefixes = (fnName: string, actions: string[], prefixes: string[]) => {
      const fn = this.functions[fnName];
      if (!fn) return;
      fn.addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions,
          resources: prefixes.map(p => `${props.mediaBucketArn}/${p}`)
        })
      );
    };

    const grantSsmRead = (fnName: string, paramPatterns: string[]) => {
      const fn = this.functions[fnName];
      if (!fn) return;
      fn.addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: ['ssm:GetParameter', 'ssm:GetParameters'],
          resources: paramPatterns.map(ssmParamArn)
        })
      );
    };

    const grantSesSendAndTemplates = (fnName: string) => {
      const fn = this.functions[fnName];
      if (!fn) return;
      fn.addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: [
            'ses:SendEmail',
            'ses:SendRawEmail',
            'ses:SendTemplatedEmail',
            'ses:GetTemplate',
            'ses:CreateTemplate',
            'ses:UpdateTemplate',
            'ses:DeleteTemplate',
            'ses:GetEmailTemplate',
            'ses:CreateEmailTemplate',
            'ses:UpdateEmailTemplate',
            'ses:DeleteEmailTemplate',
            'ses:TestRenderEmailTemplate'
          ],
          resources: ['*']
        })
      );
    };

    // Per-function DynamoDB permissions
    grantTables('auth', ['configurations', 'users']);
    grantTables('login', [], ['configurations', 'users', 'financial_subledgers']);
    grantTables('requests', ['users', 'idea_emailsBlocklist', 'accounting_documents', 'document_inbox', 'financial_subledgers', 'fiscal_reports', 'cashflow_transactions'], ['financial_requests', 'configurations']);
    grantTables('configurations', ['users', 'idea_emailsBlocklist', 'document_inbox', 'financial_requests', 'fiscal_reports'], ['configurations', 'accounting_documents', 'cashflow_transactions', 'financial_subledgers']);
    // Configurations Lambda revokes active guest sessions (SET tokensValidAfter) on token rotation/resend
    if (this.functions['configurations'] && this.ddbTables['users']) {
      this.functions['configurations'].addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: ['dynamodb:UpdateItem'],
          resources: [this.ddbTables['users'].tableArn]
        })
      );
    }
    grantTables('users', [], ['users', 'configurations', 'idea_emailsBlocklist']);
    grantTables('contributors', ['contributors']);
    grantTables('refreshContributors', [], ['contributors']);
    grantTables('media', ['configurations', 'financial_requests', 'accounting_documents', 'document_inbox', 'financial_subledgers', 'fiscal_reports', 'cashflow_transactions', 'users']);
    grantTables('sesNotifications', [], ['idea_emailsBlocklist']);
    grantTables('budgets', ['configurations'], ['annual_budgets', 'accounting_documents', 'cashflow_transactions', 'financial_subledgers', 'fiscal_reports']);
    grantTables('accountingDocuments', ['annual_budgets', 'configurations', 'document_inbox', 'financial_requests', 'fiscal_reports'], ['accounting_documents', 'cashflow_transactions', 'financial_subledgers']);
    grantTables('documentInbox', ['configurations', 'accounting_documents', 'financial_requests', 'financial_subledgers', 'fiscal_reports', 'cashflow_transactions'], ['document_inbox']);
    grantTables('cashflowTransactions', ['configurations', 'annual_budgets', 'document_inbox', 'financial_requests'], ['cashflow_transactions', 'accounting_documents', 'financial_subledgers', 'fiscal_reports']);
    grantTables('fiscalReports', ['accounting_documents', 'document_inbox', 'financial_requests', 'configurations'], ['fiscal_reports', 'cashflow_transactions', 'financial_subledgers']);
    grantTables('financialSubledgers', ['annual_budgets', 'configurations', 'document_inbox', 'financial_requests', 'idea_emailsBlocklist', 'users'], ['financial_subledgers', 'accounting_documents', 'cashflow_transactions', 'fiscal_reports']);
    grantTables('ksef', ['cashflow_transactions'], ['configurations', 'accounting_documents', 'financial_subledgers']);
    grantTables('ksefSync', ['cashflow_transactions'], ['configurations', 'accounting_documents', 'financial_subledgers']);
    grantTables('cleanupOrphanMedia', ['configurations', 'accounting_documents', 'document_inbox', 'financial_requests', 'financial_subledgers', 'fiscal_reports', 'cashflow_transactions']);
    grantTables('auditLogs', ['audit_logs', 'configurations', 'users']);

    // Least-privilege append-only write access (`dynamodb:PutItem`) to `audit_logs`
    const auditLogWriters = [
      'login',
      'users',
      'configurations',
      'requests',
      'budgets',
      'accountingDocuments',
      'documentInbox',
      'cashflowTransactions',
      'fiscalReports',
      'financialSubledgers',
      'ksef',
      'ksefSync',
      'cleanupOrphanMedia',
      'sesNotifications',
      'refreshContributors',
      'auditLogs'
    ];
    if (this.ddbTables['audit_logs']) {
      for (const fnName of auditLogWriters) {
        const fn = this.functions[fnName];
        if (!fn) continue;
        fn.addToRolePolicy(
          new IAM.PolicyStatement({
            effect: IAM.Effect.ALLOW,
            actions: ['dynamodb:PutItem'],
            resources: [this.ddbTables['audit_logs'].tableArn]
          })
        );
        // Allow writers to refresh cached `logsConfig` when not already granted read access
        if (
          this.ddbTables['configurations'] &&
          ['sesNotifications', 'refreshContributors'].includes(fnName)
        ) {
          fn.addToRolePolicy(
            new IAM.PolicyStatement({
              effect: IAM.Effect.ALLOW,
              actions: ['dynamodb:GetItem'],
              resources: [this.ddbTables['configurations'].tableArn]
            })
          );
        }
      }
    }

    // Per-function S3 permissions
    grantS3Prefixes('login', ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], [`avatars/${props.stage}/*`]);
    grantS3Prefixes('media', ['s3:PutObject'], [
      `documents/${props.stage}/*`,
      `public-documents/${props.stage}/*`,
      `images/${props.stage}/*`
    ]);
    grantS3Prefixes('media', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('requests', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('requests', ['s3:GetObject'], [`assets/${props.stage}/*`]);
    grantS3Prefixes('configurations', ['s3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`,
      `public-documents/${props.stage}/*`,
      `images/${props.stage}/*`
    ]);
    grantS3Prefixes('configurations', ['s3:GetObject'], [`assets/${props.stage}/*`]);
    grantS3Prefixes('users', ['s3:GetObject'], [`assets/${props.stage}/*`]);
    grantS3Prefixes('accountingDocuments', ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('accountingDocuments', ['s3:GetObject', 's3:DeleteObject'], [`receipts/${props.stage}/*`]);
    grantS3Prefixes('documentInbox', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('cashflowTransactions', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('fiscalReports', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('financialSubledgers', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    grantS3Prefixes('financialSubledgers', ['s3:GetObject'], [`assets/${props.stage}/*`]);
    grantS3Prefixes('ksef', ['s3:GetObject', 's3:PutObject'], [`documents/${props.stage}/*`]);
    grantS3Prefixes('ksefSync', ['s3:GetObject', 's3:PutObject'], [`documents/${props.stage}/*`]);
    grantS3Prefixes('cleanupOrphanMedia', ['s3:GetObject', 's3:DeleteObject'], [
      `documents/${props.stage}/*`,
      `receipts/${props.stage}/*`,
      `ocr-cache/documents/${props.stage}/*`,
      `ocr-cache/receipts/${props.stage}/*`
    ]);
    if (this.functions['cleanupOrphanMedia']) {
      this.functions['cleanupOrphanMedia'].addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: ['s3:ListBucket'],
          resources: [props.mediaBucketArn]
        })
      );
    }

    // Per-function SSM & SES permissions (legacy unscoped 'auth' fallback kept only for prod)
    const authSsmPaths = props.stage === 'prod' ? [`${props.stage}/auth`, 'auth'] : [`${props.stage}/auth`];
    grantSsmRead('auth', authSsmPaths);
    grantSsmRead('configurations', authSsmPaths);
    grantSsmRead('login', [...authSsmPaths, `${props.stage}/oauth/*`]);
    grantSsmRead('accountingDocuments', authSsmPaths);
    grantSsmRead('ksef', [`${props.stage}/ksef/*`]);
    grantSsmRead('ksefSync', [`${props.stage}/ksef/*`]);

    grantSesSendAndTemplates('requests');
    grantSesSendAndTemplates('configurations');
    grantSesSendAndTemplates('users');
    grantSesSendAndTemplates('financialSubledgers');

    const denyKsefSsmPolicy = new IAM.Policy(this, 'DenyKsefSsmAccess', {
      statements: [
        new IAM.PolicyStatement({
          effect: IAM.Effect.DENY,
          actions: [
            'ssm:GetParameter',
            'ssm:GetParameters',
            'ssm:GetParametersByPath',
            'ssm:PutParameter',
            'ssm:DeleteParameter'
          ],
          resources: [ksefSsmArnPattern]
        })
      ]
    });

    for (const [fnName, fn] of Object.entries(this.functions)) {
      if (fn.role && fnName !== 'ksef' && fnName !== 'ksefSync') {
        fn.role.attachInlinePolicy(denyKsefSsmPolicy);
      }
    }

    // Grant accountingDocuments access to AWS Textract for attachment OCR
    if (this.functions['accountingDocuments']?.role) {
      this.functions['accountingDocuments'].addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: [
            'textract:DetectDocumentText',
            'textract:StartDocumentTextDetection',
            'textract:GetDocumentTextDetection'
          ],
          resources: ['*']
        })
      );
    }

    // Grant KSeF handler write/delete access to KSeF SSM parameters and KMS encrypt/decrypt
    if (this.functions['ksef']?.role) {
      this.functions['ksef'].addToRolePolicy(
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: ['ssm:PutParameter', 'ssm:DeleteParameter'],
          resources: [ksefSsmArnPattern]
        })
      );
      ksefSecretsKey.grantEncryptDecrypt(this.functions['ksef']);
    }

    // Grant scheduled ksefSync handler decrypt-only access to the KSeF KMS key,
    // and allow ksef API handler to invoke ksefSync asynchronously
    if (this.functions['ksefSync']?.role) {
      ksefSecretsKey.grantDecrypt(this.functions['ksefSync']);
      if (this.functions['ksef']) {
        this.functions['ksefSync'].grantInvoke(this.functions['ksef']);
        this.functions['ksef'].addEnvironment(
          'KSEF_SYNC_FUNCTION_NAME',
          this.functions['ksefSync'].functionName
        );
      }
    }

    // 7. Deploy default email templates to S3 media bucket
    const mediaBucket = S3.Bucket.fromBucketName(this, 'MediaBucketAssetsRef', `${props.project}-media`);
    new S3Deployment.BucketDeployment(this, 'SESAssetsDeployment', {
      sources: [S3Deployment.Source.asset('assets')],
      destinationBucket: mediaBucket,
      destinationKeyPrefix: `assets/${props.stage}`
    });

    // 8. Hook SES bounce topic to sesNotifications handler
    if (this.functions['sesNotifications']) {
      const topic = Topic.fromTopicArn(this, 'SESTopicToHandleSESBounces', props.ses.notificationTopicArn);
      this.functions['sesNotifications'].addEventSource(new SnsEventSource(topic));
    }

    // 9. Scheduled rule to refresh GitHub contributors daily
    if (this.functions['refreshContributors']) {
      const rule = new Rule(this, 'EventRuleRefreshContributors', {
        ruleName: `${props.project}-${props.stage}-refreshContributors`,
        schedule: Schedule.rate(Duration.days(1))
      });
      rule.addTarget(new LambdaFunctionTarget(this.functions['refreshContributors']));
    }

    // 9b. Scheduled rule to sync KSeF documents periodically
    if (this.functions['ksefSync']) {
      const ksefRule = new Rule(this, 'EventRuleKsefSync', {
        ruleName: `${props.project}-${props.stage}-ksefSync`,
        schedule: Schedule.rate(Duration.minutes(30))
      });
      ksefRule.addTarget(new LambdaFunctionTarget(this.functions['ksefSync']));
    }

    // 9c. Weekly rule to clean up orphaned S3 attachments (Sunday 01:00 UTC ~= 02:00 CET / 03:00 CEST)
    if (this.functions['cleanupOrphanMedia']) {
      const cleanupRule = new Rule(this, 'EventRuleCleanupOrphanMedia', {
        ruleName: `${props.project}-${props.stage}-cleanupOrphanMedia`,
        schedule: Schedule.cron({ minute: '0', hour: '1', weekDay: 'SUN' })
      });
      cleanupRule.addTarget(new LambdaFunctionTarget(this.functions['cleanupOrphanMedia']));
    }

    // 10. Custom Domain API Mapping
    new ApiGw.CfnApiMapping(this, 'HttpApiMapping', {
      domainName: props.apiDomain,
      apiId: this.httpApi.httpApiId,
      apiMappingKey: props.stage,
      stage: '$default'
    });

    // 11. Automated DynamoDB Backups & Alerts (prod only)
    if (props.enableBackups) {
      const backupAlertsTopic = new SNS.Topic(this, 'BackupAlertsTopic', {
        topicName: `${props.project}-${props.stage}-backup-alerts`,
        displayName: `ESN Poland Finances (${props.stage}) Backup Alerts`
      });

      const backupVault = new Backup.BackupVault(this, 'DynamoDbBackupVault', {
        backupVaultName: `${props.project}-${props.stage}-ddb-vault`,
        removalPolicy: props.removalPolicy,
        notificationTopic: backupAlertsTopic,
        notificationEvents: [
          Backup.BackupVaultEvents.BACKUP_JOB_FAILED,
          Backup.BackupVaultEvents.BACKUP_JOB_EXPIRED,
          Backup.BackupVaultEvents.RESTORE_JOB_FAILED
        ]
      });

      const backupPlan = new Backup.BackupPlan(this, 'DynamoDbBackupPlan', {
        backupPlanName: `${props.project}-${props.stage}-ddb-plan`,
        backupVault
      });

      // All backup schedules run in UTC (AWS Backup default) to avoid DST transitions
      backupPlan.addRule(
        new Backup.BackupPlanRule({
          ruleName: 'WeeklyRetention35d',
          scheduleExpression: Schedule.cron({ minute: '0', hour: '2', weekDay: 'SUN' }),
          startWindow: Duration.hours(1),
          completionWindow: Duration.hours(4),
          deleteAfter: Duration.days(35)
        })
      );

      backupPlan.addRule(
        new Backup.BackupPlanRule({
          ruleName: 'MonthlyRetention12m',
          scheduleExpression: Schedule.cron({ minute: '0', hour: '3', day: '1' }),
          startWindow: Duration.hours(1),
          completionWindow: Duration.hours(4),
          deleteAfter: Duration.days(365)
        })
      );

      backupPlan.addRule(
        new Backup.BackupPlanRule({
          ruleName: 'YearlyRetention5y',
          scheduleExpression: Schedule.cron({ minute: '0', hour: '4', day: '1', month: '1' }),
          startWindow: Duration.hours(1),
          completionWindow: Duration.hours(8),
          moveToColdStorageAfter: Duration.days(90),
          deleteAfter: Duration.days(1825)
        })
      );

      backupPlan.addSelection('AllDynamoDbTables', {
        resources: Object.values(this.ddbTables).map((table) =>
          Backup.BackupResource.fromDynamoDbTable(table)
        )
      });

      new cdk.CfnOutput(this, 'BackupVaultName', { value: backupVault.backupVaultName });
      new cdk.CfnOutput(this, 'BackupPlanId', { value: backupPlan.backupPlanId });
      new cdk.CfnOutput(this, 'BackupAlertsTopicArn', { value: backupAlertsTopic.topicArn });
    }

    new cdk.CfnOutput(this, 'HttpApiUrl', { value: this.httpApi.apiEndpoint });
  }
}
