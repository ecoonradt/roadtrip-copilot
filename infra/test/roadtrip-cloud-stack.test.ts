import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BEDROCK_COPYWRITER_MODEL_ID,
  DEFAULT_BEDROCK_SCOUT_MODEL_ID,
  RoadtripCopilotCloudStack,
  RoadtripCopilotCloudStackProps,
} from '../lib/roadtrip-cloud-stack.js';

describe('RoadtripCopilotCloudStack', () => {
  const createStack = (props?: Partial<RoadtripCopilotCloudStackProps>) => {
    const app = new cdk.App();
    return new RoadtripCopilotCloudStack(app, 'TestStack', {
      env: { account: '123456789012', region: 'us-east-2' },
      ...props,
    });
  };

  it('provisions both S3 buckets with full public access block and SSE enabled', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    // Verify both StaticSiteBucket and AppDataBucket have BLOCK_ALL and AES256 SSE enabled
    template.resourcePropertiesCountIs(
      'AWS::S3::Bucket',
      {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: 'AES256',
              },
            },
          ],
        },
      },
      2,
    );
  });

  it('provisions AppDataBucket with DeletionPolicy Retain', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      },
    });
  });

  it('grants FastifyApiFunction read/write permissions on AppDataBucket', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith([
              's3:GetObject*',
              's3:GetBucket*',
              's3:List*',
              's3:DeleteObject*',
              's3:PutObject',
            ]),
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  it('provisions FastifyApiFunction with correct memory, timeout, architecture, LWA and auth environment', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Handler: 'run.sh',
      MemorySize: 512,
      Timeout: 300,
      Architectures: ['x86_64'],
      Layers: [
        {
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':lambda:us-east-2:753240598075:layer:LambdaAdapterLayerX86:30',
            ],
          ],
        },
      ],
      Environment: {
        Variables: Match.objectLike({
          NODE_ENV: 'production',
          PORT: '3001',
          HOST: '0.0.0.0',
          AWS_LAMBDA_EXEC_WRAPPER: '/opt/bootstrap',
          AWS_LWA_INVOKE_MODE: 'response_stream',
          AWS_LWA_READINESS_CHECK_PATH: '/api/health',
          S3_STORAGE_BUCKET: Match.anyValue(),
          AUTH_ENABLED: 'true',
          ALLOWED_EMAILS: '',
          GOOGLE_CLIENT_ID: '',
          GOOGLE_CLIENT_ID_SSM_PARAM: '/roadtrip-copilot/google-client-id',
          GOOGLE_CLIENT_SECRET_SSM_PARAM: '/roadtrip-copilot/google-client-secret',
          JWT_SECRET_SSM_PARAM: '/roadtrip-copilot/jwt-secret',
          ALLOWED_EMAILS_SSM_PARAM: '/roadtrip-copilot/allowed-emails',
          ORIGIN_VERIFY_SECRET_SSM_PARAM: '/roadtrip-copilot/origin-verify-secret',
          ALLOWED_HOSTS: '',
          GOOGLE_PLACES_API_KEY: '',
          GOOGLE_PLACES_API_KEY_SSM_PARAM: '/roadtrip-copilot/google-places-api-key',
          BRAVE_SEARCH_API_KEY: '',
          BRAVE_SEARCH_API_KEY_SSM_PARAM: '/roadtrip-copilot/brave-search-api-key',
          BEDROCK_SCOUT_MODEL_ID: 'us.moonshotai.kimi-k3',
          BEDROCK_COPYWRITER_MODEL_ID: 'us.amazon.nova-2-lite-v1:0',
        }),
      },
    });
  });

  it('allows customizing auth and SSM parameter paths via stack props', () => {
    const stack = createStack({
      authEnabled: 'false',
      allowedEmails: 'driver1@example.com,driver2@example.com',
      googleClientId: 'custom-google-client-id',
      googleClientIdSsmParam: '/roadtrip-copilot/custom-client-id',
      googleClientSecretSsmParam: '/roadtrip-copilot/custom-client-secret',
      jwtSecretSsmParam: '/roadtrip-copilot/custom-jwt-secret',
      allowedEmailsSsmParam: '/roadtrip-copilot/custom-allowed-emails',
      publicBaseUrlSsmParam: '/roadtrip-copilot/custom-public-base-url',
      originVerifySecretSsmParam: '/roadtrip-copilot/custom-origin-verify-secret',
      allowedHosts: 'custom.roadtrip.com',
      originVerifySecret: 'custom-secret-key',
      googlePlacesApiKey: 'custom-google-places-key',
      googlePlacesApiKeySsmParam: '/roadtrip-copilot/custom-google-places-key',
      braveSearchApiKey: 'custom-brave-search-key',
      braveSearchApiKeySsmParam: '/roadtrip-copilot/custom-brave-search-key',
      bedrockScoutModelId: 'custom.scout-model',
      bedrockCopywriterModelId: 'custom.copywriter-model',
    });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          AUTH_ENABLED: 'false',
          ALLOWED_EMAILS: 'driver1@example.com,driver2@example.com',
          GOOGLE_CLIENT_ID: 'custom-google-client-id',
          GOOGLE_CLIENT_ID_SSM_PARAM: '/roadtrip-copilot/custom-client-id',
          GOOGLE_CLIENT_SECRET_SSM_PARAM: '/roadtrip-copilot/custom-client-secret',
          JWT_SECRET_SSM_PARAM: '/roadtrip-copilot/custom-jwt-secret',
          ALLOWED_EMAILS_SSM_PARAM: '/roadtrip-copilot/custom-allowed-emails',
          PUBLIC_BASE_URL_SSM_PARAM: '/roadtrip-copilot/custom-public-base-url',
          ORIGIN_VERIFY_SECRET_SSM_PARAM: '/roadtrip-copilot/custom-origin-verify-secret',
          ALLOWED_HOSTS: 'custom.roadtrip.com',
          ORIGIN_VERIFY_SECRET: 'custom-secret-key',
          GOOGLE_PLACES_API_KEY: 'custom-google-places-key',
          GOOGLE_PLACES_API_KEY_SSM_PARAM: '/roadtrip-copilot/custom-google-places-key',
          BRAVE_SEARCH_API_KEY: 'custom-brave-search-key',
          BRAVE_SEARCH_API_KEY_SSM_PARAM: '/roadtrip-copilot/custom-brave-search-key',
          BEDROCK_SCOUT_MODEL_ID: 'custom.scout-model',
          BEDROCK_COPYWRITER_MODEL_ID: 'custom.copywriter-model',
        }),
      },
    });
  });

  it('rejects SSM parameter paths that do not start with /roadtrip-copilot/ or contain path traversal', () => {
    expect(() =>
      createStack({
        jwtSecretSsmParam: '/custom/jwt-secret',
      }),
    ).toThrow('Invalid SSM parameter path "/custom/jwt-secret" for jwtSecretSsmParam. All SSM parameter paths must start with "/roadtrip-copilot/" and contain only valid parameter characters without path traversal.');

    expect(() =>
      createStack({
        googlePlacesApiKeySsmParam: '/custom/google-places-key',
      }),
    ).toThrow('Invalid SSM parameter path "/custom/google-places-key" for googlePlacesApiKeySsmParam. All SSM parameter paths must start with "/roadtrip-copilot/" and contain only valid parameter characters without path traversal.');

    expect(() =>
      createStack({
        braveSearchApiKeySsmParam: '/custom/brave-search-key',
      }),
    ).toThrow('Invalid SSM parameter path "/custom/brave-search-key" for braveSearchApiKeySsmParam. All SSM parameter paths must start with "/roadtrip-copilot/" and contain only valid parameter characters without path traversal.');

    expect(() =>
      createStack({
        googlePlacesApiKeySsmParam: '/roadtrip-copilot/../other-app/secret',
      }),
    ).toThrow('Invalid SSM parameter path "/roadtrip-copilot/../other-app/secret" for googlePlacesApiKeySsmParam.');

    expect(() =>
      createStack({
        braveSearchApiKeySsmParam: '/roadtrip-copilot/',
      }),
    ).toThrow('Invalid SSM parameter path "/roadtrip-copilot/" for braveSearchApiKeySsmParam.');
  });

  it('grants FastifyApiFunction IAM execution role permissions for SSM parameters and KMS decryption', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['ssm:GetParameter', 'ssm:GetParameters'],
            Effect: 'Allow',
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':ssm:us-east-2:123456789012:parameter/roadtrip-copilot/*',
                ],
              ],
            },
          }),
          Match.objectLike({
            Action: 'kms:Decrypt',
            Effect: 'Allow',
            Resource: '*',
            Condition: {
              StringEquals: {
                'kms:ViaService': 'ssm.us-east-2.amazonaws.com',
              },
            },
          }),
        ]),
      },
    });
  });

  it('exports default Bedrock model ID constants', () => {
    expect(DEFAULT_BEDROCK_SCOUT_MODEL_ID).toBe('us.moonshotai.kimi-k3');
    expect(DEFAULT_BEDROCK_COPYWRITER_MODEL_ID).toBe('us.amazon.nova-2-lite-v1:0');
  });

  it('grants FastifyApiFunction IAM execution role permissions for Bedrock models and inference profiles', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
            Effect: 'Allow',
            Resource: [
              {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':bedrock:*::foundation-model/*',
                  ],
                ],
              },
              {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':bedrock:*:123456789012:inference-profile/*',
                  ],
                ],
              },
            ],
          }),
        ]),
      },
    });
  });

  it('grants FastifyApiFunction read-only Bedrock availability permissions without widening invoke scope', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: [
              'bedrock:GetFoundationModelAvailability',
              'bedrock:ListInferenceProfiles',
              'bedrock:ListFoundationModels',
            ],
            Effect: 'Allow',
            Resource: '*',
          }),
        ]),
      },
    });
  });

  it('configures Lambda Function URL with auth NONE and RESPONSE_STREAM invoke mode', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::Lambda::Url', {
      AuthType: 'NONE',
      InvokeMode: 'RESPONSE_STREAM',
    });
  });

  it('configures CloudFront distribution with /api/* route, cache/origin request policies and 60s timeout', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({
            PathPattern: '/api/*',
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
            OriginRequestPolicyId: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
            ViewerProtocolPolicy: 'redirect-to-https',
          }),
        ]),
        Origins: Match.arrayWith([
          Match.objectLike({
            CustomOriginConfig: Match.objectLike({
              OriginReadTimeout: 60,
              OriginProtocolPolicy: 'https-only',
            }),
            OriginCustomHeaders: Match.arrayWith([
              Match.objectLike({
                HeaderName: 'x-copilot-origin-verify',
                HeaderValue: '{{resolve:ssm:/roadtrip-copilot/origin-verify-secret}}',
              }),
            ]),
          }),
        ]),
      }),
    });
  });

  it('configures CloudFront Function for SPA routing on static behavior and does not intercept API errors', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    // Verify CloudFront Function is provisioned for SPA URL rewrite
    template.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionConfig: Match.objectLike({
        Runtime: 'cloudfront-js-2.0',
      }),
    });

    // Verify distribution associates the function with defaultBehavior on viewer-request
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({
          FunctionAssociations: Match.arrayWith([
            Match.objectLike({
              EventType: 'viewer-request',
            }),
          ]),
        }),
      }),
    });

    // Ensure CustomErrorResponses is NOT present on the distribution so /api/* errors are preserved
    const distributions = template.findResources('AWS::CloudFront::Distribution');
    const distKeys = Object.keys(distributions);
    expect(distKeys.length).toBeGreaterThan(0);
    for (const key of distKeys) {
      expect(distributions[key].Properties.DistributionConfig.CustomErrorResponses).toBeUndefined();
    }
  });

  it('CloudFront Function correctly rewrites both /route and /route/ to /index.html and preserves assets', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    const functions = template.findResources('AWS::CloudFront::Function');
    const fnKey =
      Object.keys(functions).find((key) => key.startsWith('SpaRewriteFunction')) ??
      Object.keys(functions)[0];
    const functionCode = functions[fnKey].Properties.FunctionCode;

    // Evaluate the handler code
    const handler = new Function(
      'event',
      `${functionCode}\nreturn handler(event);`,
    ) as (event: { request: { uri: string } }) => { uri: string };

    const run = (uri: string) => handler({ request: { uri } }).uri;

    // Non-asset SPA routes (with or without trailing slash) rewrite to root /index.html
    expect(run('/')).toBe('/index.html');
    expect(run('/route')).toBe('/index.html');
    expect(run('/route/')).toBe('/index.html');
    expect(run('/nested/route/')).toBe('/index.html');
    expect(run('/itineraries/new')).toBe('/index.html');

    // Static assets with file extensions remain untouched
    expect(run('/index.html')).toBe('/index.html');
    expect(run('/assets/index-DiYxdhPO.js')).toBe('/assets/index-DiYxdhPO.js');
    expect(run('/assets/index-C1bgkAIB.css')).toBe('/assets/index-C1bgkAIB.css');
    expect(run('/favicon.ico')).toBe('/favicon.ico');
  });

  it('associates ApiForwardedHostFunction with /api/* cache behavior on viewer-request', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    // Verify ApiForwardedHostFunction exists with runtime cloudfront-js-2.0
    template.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionConfig: Match.objectLike({
        Runtime: 'cloudfront-js-2.0',
      }),
    });

    // Verify /api/* behavior associates ApiForwardedHostFunction
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({
            PathPattern: '/api/*',
            FunctionAssociations: Match.arrayWith([
              Match.objectLike({
                EventType: 'viewer-request',
                FunctionARN: Match.anyValue(),
              }),
            ]),
          }),
        ]),
      }),
    });
  });

  it('ApiForwardedHostFunction copies host to x-forwarded-host and does not set x-forwarded-proto', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    const functions = template.findResources('AWS::CloudFront::Function');
    const apiFnKey = Object.keys(functions).find((key) => key.startsWith('ApiForwardedHostFunction'));
    expect(apiFnKey).toBeDefined();
    const functionCode = functions[apiFnKey!].Properties.FunctionCode;

    const handler = new Function(
      'event',
      `${functionCode}\nreturn handler(event);`,
    ) as (event: {
      request: {
        headers?: Record<string, { value: string }>;
      };
    }) => {
      headers: Record<string, { value: string }>;
    };

    // When request has host header, x-forwarded-host is populated and x-forwarded-proto is NOT set
    const reqWithHost = {
      request: {
        headers: {
          host: { value: 'roadtrip.example.com' },
          accept: { value: 'application/json' },
        },
      },
    };
    const resultWithHost = handler(reqWithHost);
    expect(resultWithHost.headers['x-forwarded-host']).toEqual({ value: 'roadtrip.example.com' });
    expect(resultWithHost.headers['x-forwarded-proto']).toBeUndefined();
    expect(resultWithHost.headers.host).toEqual({ value: 'roadtrip.example.com' });

    // When request has no host header, neither is set
    const reqWithoutHost = {
      request: {
        headers: {},
      },
    };
    const resultWithoutHost = handler(reqWithoutHost);
    expect(resultWithoutHost.headers['x-forwarded-host']).toBeUndefined();
    expect(resultWithoutHost.headers['x-forwarded-proto']).toBeUndefined();
  });

  it('configures CloudFront S3 Origin Access Control (OAC)', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: 's3',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      }),
    });
  });

  it('does not provision CI/CD deployment roles or OIDC providers inside the application stack', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    // No custom OIDC providers or static IAM users
    template.resourceCountIs('Custom::AWSCDKOpenIdConnectProvider', 0);
    template.resourceCountIs('AWS::IAM::User', 0);

    // The stack only provisions application execution roles (Lambda execution role and S3 auto-delete role),
    // and never provisions the CI/CD deployment role (which is managed via scripts/bootstrap_ci_oidc.sh).
    const roles = template.findResources('AWS::IAM::Role');
    for (const roleResource of Object.values(roles)) {
      expect(roleResource.Properties?.RoleName).not.toBe('roadtrip-copilot-github-actions-deploy');
    }
  });

  it('synthesizes all required CfnOutput keys and omits CI deployment credentials', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    const outputs = template.findOutputs('*');
    const outputKeys = Object.keys(outputs);

    expect(outputKeys).toContain('CloudFrontUrl');
    expect(outputKeys).toContain('DistributionId');
    expect(outputKeys).toContain('StaticSiteBucketName');
    expect(outputKeys).toContain('AppDataBucketName');
    expect(outputKeys).toContain('LambdaFunctionUrl');
    expect(outputKeys).toContain('RefreshBedrockPricingFunctionName');
    expect(outputKeys).toContain('PricingRefreshAlertTopicArn');
    expect(outputKeys).not.toContain('GitHubActionsRoleArn');
    expect(outputKeys).not.toContain('GitHubActionsUserName');
  });

  it('provisions RefreshBedrockPricingFunction as a standard Node.js 24 Lambda (512 MB, 60s timeout) with least-privilege IAM', () => {
    const stack = createStack();
    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::SNS::Subscription', 0);

    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Handler: 'index.handler',
      MemorySize: 512,
      Timeout: 60,
      Architectures: ['x86_64'],
      Environment: {
        Variables: Match.objectLike({
          NODE_ENV: 'production',
          S3_STORAGE_BUCKET: Match.anyValue(),
          BEDROCK_SCOUT_MODEL_ID: 'us.moonshotai.kimi-k3',
          BEDROCK_COPYWRITER_MODEL_ID: 'us.amazon.nova-2-lite-v1:0',
        }),
      },
    });

    // Verify RefreshBedrockPricingFunction IAM policy statements
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['s3:GetObject', 's3:PutObject'],
            Effect: 'Allow',
            Resource: {
              'Fn::Join': [
                '',
                [
                  { 'Fn::GetAtt': [Match.stringLikeRegexp('^AppDataBucket'), 'Arn'] },
                  '/pricing/*',
                ],
              ],
            },
          }),
          Match.objectLike({
            Action: ['bedrock:ListFoundationModels', 'bedrock:ListInferenceProfiles'],
            Effect: 'Allow',
            Resource: '*',
          }),
          Match.objectLike({
            Action: ['pricing:GetProducts', 'pricing:DescribeServices'],
            Effect: 'Allow',
            Resource: '*',
          }),
        ]),
      },
    });

    // Verify only RefreshBedrockPricingFunction's policy contains pricing:GetProducts (FastifyApiFunction must not)
    const policies = template.findResources('AWS::IAM::Policy');
    const pricingPolicies = Object.values(policies).filter((policy) =>
      JSON.stringify(policy.Properties?.PolicyDocument).includes('pricing:GetProducts'),
    );
    expect(pricingPolicies).toHaveLength(1);
    const attachedRoles = pricingPolicies[0].Properties?.Roles as Array<{ Ref: string }>;
    expect(attachedRoles).toHaveLength(1);
    expect(attachedRoles[0].Ref).toMatch(/^RefreshBedrockPricingFunctionServiceRole/);
  });

  it('schedules RefreshBedrockPricingFunction weekly via EventBridge Scheduler with LambdaInvoke grant and alerts on failure via CloudWatch + SNS', () => {
    const unconfiguredTemplate = Template.fromStack(createStack());
    unconfiguredTemplate.resourceCountIs('AWS::SNS::Subscription', 0);

    const stack = createStack({ alertEmail: 'alerts@example.com' });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'cron(0 6 ? * MON *)',
      FlexibleTimeWindow: {
        Mode: 'OFF',
      },
      Target: Match.objectLike({
        RetryPolicy: Match.objectLike({
          MaximumRetryAttempts: 2,
        }),
      }),
    });

    // Scheduler execution role receives lambda:InvokeFunction permission
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'lambda:InvokeFunction',
            Effect: 'Allow',
          }),
        ]),
      },
    });

    // SNS Alert Topic and optional email subscription
    template.hasResourceProperties('AWS::SNS::Topic', {
      DisplayName: 'Roadtrip Co-Pilot Bedrock Pricing Refresh Alerts',
    });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
    });

    // CloudWatch Alarm on RefreshBedrockPricingFunction Errors wired to SNS Topic
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'Errors',
      Namespace: 'AWS/Lambda',
      Statistic: 'Sum',
      Period: 300,
      EvaluationPeriods: 1,
      Threshold: 1,
      TreatMissingData: 'notBreaching',
      AlarmActions: Match.arrayWith([
        {
          Ref: Match.stringLikeRegexp('^PricingRefreshAlertTopic'),
        },
      ]),
    });
  });
});
