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
import { Subscription, SubscriptionProtocol, Topic } from 'aws-cdk-lib/aws-sns';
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
          identitySource: ['$request.header.Authorization']
        }
      );
    }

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
        allowOrigins: ['*']
      }
    });

    // 5. Create Controller Lambda Functions and Register Routes
    for (const controller of props.resourceControllers) {
      if (controller.isAuthFunction) continue;

      const isHeavyKsefFn = controller.name === 'ksef' || controller.name === 'ksefSync';
      const isOcrDocsFn = controller.name === 'accountingDocuments';
      const fn = new NodejsFunction(this, `Fn_${controller.name}`, {
        ...defaultLambdaFnProps,
        ...(isHeavyKsefFn ? { timeout: Duration.minutes(5), memorySize: 1024 } : {}),
        ...(isOcrDocsFn ? { timeout: Duration.seconds(60) } : {}),
        entry: `src/handlers/${controller.name}.ts`,
        environment: {
          ...lambdaEnv,
          ...(isHeavyKsefFn ? { KSEF_KMS_KEY_ID: ksefSecretsKey.keyArn } : {})
        }
      });
      this.functions[controller.name] = fn;

      // Grant permissions to all DynamoDB tables
      for (const table of Object.values(this.ddbTables)) {
        table.grantReadWriteData(fn);
      }

      // Grant permissions to S3 media bucket
      fn.addToRolePolicy(
        new IAM.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:ListBucket'],
          resources: [`${props.mediaBucketArn}/*`, props.mediaBucketArn]
        })
      );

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

    // 6. Common IAM Policies (Systems Manager & SES access)
    const accessSystemsManagerPolicy = new IAM.Policy(this, 'AccessSystemsManager', {
      statements: [
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: ['ssm:GetParameter', 'ssm:GetParameters'],
          resources: ['*']
        })
      ]
    });

    const accessSESPolicy = new IAM.Policy(this, 'ManageSES', {
      statements: [
        new IAM.PolicyStatement({
          effect: IAM.Effect.ALLOW,
          actions: ['ses:*'],
          resources: ['*']
        })
      ]
    });

    const ksefSsmArnPattern = `arn:aws:ssm:${region}:${cdk.Stack.of(this).account}:parameter/${props.project}/${props.stage}/ksef/*`;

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

    // Grant SSM & DDB to auth function if present (explicitly denying KSeF SSM paths)
    if (authController && this.functions[authController.name]) {
      const authFn = this.functions[authController.name];
      if (authFn.role) {
        authFn.role.attachInlinePolicy(accessSystemsManagerPolicy);
        authFn.role.attachInlinePolicy(denyKsefSsmPolicy);
      }
      for (const table of Object.values(this.ddbTables)) {
        table.grantReadData(authFn);
      }
    }

    // Attach SSM & SES policy to all functions; deny KSeF SSM paths for non-KSeF functions
    for (const [fnName, fn] of Object.entries(this.functions)) {
      if (fn.role) {
        fn.role.attachInlinePolicy(accessSystemsManagerPolicy);
        fn.role.attachInlinePolicy(accessSESPolicy);
        if (fnName !== 'ksef' && fnName !== 'ksefSync') {
          fn.role.attachInlinePolicy(denyKsefSsmPolicy);
        }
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
      new Subscription(this, 'SESSubscriptionToHandleSESBounces', {
        topic,
        protocol: SubscriptionProtocol.LAMBDA,
        endpoint: this.functions['sesNotifications'].functionArn
      });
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

    // 10. Custom Domain API Mapping
    new ApiGw.CfnApiMapping(this, 'HttpApiMapping', {
      domainName: props.apiDomain,
      apiId: this.httpApi.httpApiId,
      apiMappingKey: props.stage,
      stage: '$default'
    });

    new cdk.CfnOutput(this, 'HttpApiUrl', { value: this.httpApi.apiEndpoint });
  }
}
