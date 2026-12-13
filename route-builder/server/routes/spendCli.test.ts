import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createEmptyUserSpendLedger } from '../services/spendLedger.js';
import { LocalSpendLedgerService } from '../services/spendLedgerService.js';
import { sanitizeEmailForObjectKey } from '../services/userJsonStore.js';
import type { UserSpendLedger } from '../types/spend.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CHECK_SPEND_SCRIPT = path.join(REPO_ROOT, 'scripts/check_spend.sh');
const ROUTE_BUILDER_PACKAGE_JSON = path.join(REPO_ROOT, 'route-builder/package.json');

interface IsolatedRepoOptions {
  includeDistServer?: boolean;
  dotenvContent?: string;
}

async function createIsolatedRepo(
  baseDir: string,
  opts: IsolatedRepoOptions = {}
): Promise<string> {
  const { includeDistServer = true, dotenvContent } = opts;
  const repoDir = await fs.mkdtemp(path.join(baseDir, 'isolated-repo-'));
  const scriptsDir = path.join(repoDir, 'scripts');
  const rbDir = path.join(repoDir, 'route-builder');
  await fs.mkdir(scriptsDir, { recursive: true });
  await fs.mkdir(rbDir, { recursive: true });

  const isolatedScript = path.join(scriptsDir, 'check_spend.sh');
  await fs.copyFile(CHECK_SPEND_SCRIPT, isolatedScript);
  await fs.chmod(isolatedScript, 0o755);

  await fs.symlink(path.join(REPO_ROOT, 'route-builder/server'), path.join(rbDir, 'server'));
  await fs.symlink(
    path.join(REPO_ROOT, 'route-builder/node_modules'),
    path.join(rbDir, 'node_modules')
  );
  await fs.symlink(
    path.join(REPO_ROOT, 'route-builder/package.json'),
    path.join(rbDir, 'package.json')
  );
  if (includeDistServer) {
    await fs.symlink(
      path.join(REPO_ROOT, 'route-builder/dist-server'),
      path.join(rbDir, 'dist-server')
    );
  }
  if (dotenvContent !== undefined) {
    await fs.writeFile(path.join(rbDir, '.env'), dotenvContent, 'utf-8');
  }
  return isolatedScript;
}

async function createStubAws(binDir: string): Promise<string> {
  await fs.mkdir(binDir, { recursive: true });
  const fakeAwsPath = path.join(binDir, 'aws');
  await fs.writeFile(
    fakeAwsPath,
    `#!/usr/bin/env bash
cmd="\${1:-} \${2:-}"
case "$cmd" in
  "cloudformation describe-stacks")
    if [ "\${MOCK_CFN_FORBID:-}" = "true" ]; then
      echo "cloudformation describe-stacks should not have been called when S3_STORAGE_BUCKET is set" >&2
      exit 98
    fi
    echo "resolved-cfn-bucket"
    exit 0
    ;;
  "cloudformation list-stack-resources")
    echo "RoadtripCopilotCloudStack-FastifyApiFunction123"
    exit 0
    ;;
  "s3api get-object")
    out_file=""
    for arg in "$@"; do
      out_file="$arg"
    done
    if [ "\${MOCK_S3_OUTCOME:-}" = "populated" ]; then
      cp "$MOCK_LEDGER_FILE" "$out_file"
      exit 0
    fi
    if [ "\${MOCK_S3_OUTCOME:-}" = "nosuchkey" ]; then
      echo "An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist." >&2
      exit 254
    fi
    if [ "\${MOCK_S3_OUTCOME:-}" = "nosuchbucket" ]; then
      echo "An error occurred (NoSuchBucket) when calling the GetObject operation: The specified bucket does not exist." >&2
      exit 254
    fi
    if [ "\${MOCK_S3_OUTCOME:-}" = "nosuchbucket-404" ]; then
      echo "An error occurred (NoSuchBucket) (404) when calling the GetObject operation: The specified bucket was Not Found." >&2
      exit 254
    fi
    echo "An error occurred (AccessDenied) when calling the GetObject operation: Access Denied" >&2
    exit 254
    ;;
  "ce get-cost-and-usage")
    if [ "\${MOCK_CE_OUTCOME:-}" = "fail" ]; then
      echo "An error occurred (AccessDeniedException) when calling GetCostAndUsage" >&2
      exit 255
    fi
    if [ "\${MOCK_CE_OUTCOME:-}" = "bad-json" ]; then
      echo "{not-valid-json"
      exit 0
    fi
    ce_region=""
    tp=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--time-period" ]; then
        tp="$arg"
      elif [ "$prev" = "--region" ]; then
        ce_region="$arg"
      fi
      prev="$arg"
    done
    if [ "$ce_region" != "us-east-1" ]; then
      echo "Cost Explorer must use --region us-east-1, got '$ce_region'" >&2
      exit 97
    fi
    start_date="\${tp#Start=}"
    start_date="\${start_date%%,End=*}"
    end_date="\${tp#*,End=}"
    printf '{"ResultsByTime":[{"TimePeriod":{"Start":"%s","End":"%s"},"Total":{"UnblendedCost":{"Amount":"1.23","Unit":"USD"},"NetUnblendedCost":{"Amount":"0.00","Unit":"USD"}}}]}\n' "$start_date" "$end_date"
    exit 0
    ;;
  "cloudwatch get-metric-statistics")
    if echo "$*" | grep -q "Invocations"; then
      echo '{"Datapoints":[{"Sum":42}]}'
    else
      echo '{"Datapoints":[{"Sum":1850}]}'
    fi
    exit 0
    ;;
  "s3 ls")
    case "\${MOCK_S3_LS_MODE:-populated}" in
      empty-exit1)
        printf 'Total Objects: 0\n   Total Size: 0\n'
        exit 1
        ;;
      fail-empty-stderr)
        exit 1
        ;;
      fail-stderr)
        echo "fatal error: An error occurred (AccessDenied) when calling the ListObjectsV2 operation" >&2
        exit 254
        ;;
      *)
        printf '2026-11-12 10:00:00       1234 users/driver+cloud@example.com/spend.json\nTotal Objects: 3\n   Total Size: 9876\n'
        exit 0
        ;;
    esac
    ;;
  "ecr describe-repositories")
    if [ "\${MOCK_ECR_MODE:-empty}" = "fail" ]; then
      echo "An error occurred (AccessDeniedException) when calling DescribeRepositories" >&2
      exit 254
    fi
    if [ "\${MOCK_ECR_MODE:-empty}" = "with-repo" ]; then
      echo '{"repositories":[{"repositoryName":"roadtrip-copilot-repo"}]}'
    else
      echo '{"repositories":[]}'
    fi
    exit 0
    ;;
  "ecr describe-images")
    echo '{"imageDetails":[{"imageSizeInBytes":1048576},{"imageSizeInBytes":2097152}]}'
    exit 0
    ;;
  *)
    echo "Unexpected stub aws command: $cmd" >&2
    exit 99
    ;;
esac
`,
    { mode: 0o755 }
  );
  return `${binDir}:${process.env.PATH ?? ''}`;
}

async function runCheckSpend(
  scriptPath: string,
  args: string[],
  extraEnv: Record<string, string | undefined> = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync('bash', [scriptPath, ...args], { env });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const execErr = err as { code?: number; stdout?: string; stderr?: string };
    return {
      stdout: execErr.stdout ?? '',
      stderr: execErr.stderr ?? (err instanceof Error ? err.message : String(err)),
      exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
    };
  }
}

async function seedTwoMonthLocalLedger(
  spendDir: string,
  email: string
): Promise<UserSpendLedger> {
  const ledgerService = new LocalSpendLedgerService({ spendDir });
  await ledgerService.recordTurn(email, {
    turnId: 'turn-oct-1',
    timestamp: '2026-10-15T14:20:00.000Z',
    operation: 'copilot_alert',
    status: 'success',
    providerId: 'openrouter',
    modelId: '~anthropic/claude-haiku-latest',
    aiCalls: 1,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 120,
    outputTokens: 45,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 12,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    infra: {
      lambdaDurationMs: 42,
      lambdaRequests: 0,
      s3GetOrHeadOps: 0,
      s3PutOrListOps: 0,
      s3DeleteOps: 0,
      cloudFrontRequests: 0,
      cloudFrontEgressBytes: 0,
      costNanos: 0,
    },
    aiCostNanos: 420_000,
    toolCostNanos: 0,
    infraCostNanos: 0,
    totalCostNanos: 420_000,
    totalCostUsd: '0.000420000',
  });
  return ledgerService.recordTurn(email, {
    turnId: 'turn-utc-nov-1',
    timestamp: '2026-10-31T22:00:00.000-05:00',
    operation: 'itinerary_storage',
    status: 'success',
    aiCalls: 0,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    infra: {
      lambdaDurationMs: 25,
      lambdaRequests: 1,
      s3GetOrHeadOps: 0,
      s3PutOrListOps: 1,
      s3DeleteOps: 0,
      cloudFrontRequests: 1,
      cloudFrontEgressBytes: 512,
      costNanos: 5_000,
    },
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: 5_000,
    totalCostNanos: 5_000,
    totalCostUsd: '0.000005000',
  });
}

async function seedCloudSampleLedgerFile(spendDir: string, filePath: string): Promise<void> {
  const cloudLedgerService = new LocalSpendLedgerService({ spendDir });
  await cloudLedgerService.recordTurn('Driver+Cloud@Example.COM', {
    turnId: 'cloud-oct-1',
    timestamp: '2026-10-10T10:00:00.000Z',
    operation: 'itinerary_storage',
    status: 'success',
    aiCalls: 0,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    infra: {
      lambdaDurationMs: 100,
      lambdaRequests: 1,
      s3GetOrHeadOps: 1,
      s3PutOrListOps: 0,
      s3DeleteOps: 0,
      cloudFrontRequests: 1,
      cloudFrontEgressBytes: 100,
      costNanos: 10_000,
    },
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: 10_000,
    totalCostNanos: 10_000,
    totalCostUsd: '0.000010000',
  });
  const seeded = await cloudLedgerService.recordTurn('Driver+Cloud@Example.COM', {
    turnId: 'cloud-nov-1',
    timestamp: '2026-11-12T10:00:00.000Z',
    operation: 'itinerary_storage',
    status: 'success',
    aiCalls: 0,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    infra: {
      lambdaDurationMs: 200,
      lambdaRequests: 1,
      s3GetOrHeadOps: 0,
      s3PutOrListOps: 1,
      s3DeleteOps: 0,
      cloudFrontRequests: 1,
      cloudFrontEgressBytes: 200,
      costNanos: 20_000,
    },
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: 20_000,
    totalCostNanos: 20_000,
    totalCostUsd: '0.000020000',
  });
  await fs.writeFile(filePath, JSON.stringify(seeded), 'utf-8');
}

describe('scripts/check_spend.sh CLI', () => {
  const origEnv = { ...process.env };
  let tempDir: string;
  let isolatedScript: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    delete process.env.ALLOWED_EMAILS;
    delete process.env.AUTH_ENABLED;
    delete process.env.OPENROUTER_API_KEY;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-cli-test-'));
    isolatedScript = await createIsolatedRepo(tempDir, { includeDistServer: true });
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('CLI wiring & help', () => {
    it('wires npm run spend to scripts/check_spend.sh in route-builder/package.json', async () => {
      const pkgRaw = await fs.readFile(ROUTE_BUILDER_PACKAGE_JSON, 'utf-8');
      const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
      expect(pkg.scripts?.spend).toBe('bash ../scripts/check_spend.sh');
    });

    it('passes bash -n syntax check and documents all flags including --month/--json semantics', async () => {
      const { stderr: syntaxStderr } = await execFileAsync('bash', ['-n', CHECK_SPEND_SCRIPT]);
      expect(syntaxStderr).toBe('');

      const helpRun = await runCheckSpend(isolatedScript, ['--help']);
      expect(helpRun.exitCode).toBe(0);
      expect(helpRun.stdout).toContain('--cloud');
      expect(helpRun.stdout).toContain('--local');
      expect(helpRun.stdout).toContain('--aws-bill');
      expect(helpRun.stdout).toContain('--aws-metrics');
      expect(helpRun.stdout).toContain('text output and --aws-bill');
      expect(helpRun.stdout).toContain('ignores --month on ledger');
    });
  });

  describe('--local mode', () => {
    it('returns an initialized empty schema v1 ledger when local spend file does not exist', async () => {
      const run = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        'Alice+Roadtrip@Example.COM',
        '--json',
      ]);
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout)).toMatchObject({
        schemaVersion: 1,
        userEmail: 'alice+roadtrip@example.com',
        totals: { turns: 0, totalCostUsd: '0.000000000' },
      });
    });

    it('resolves non-ASCII, +, and mixed-case emails identically to LocalSpendLedgerService and prints summaries', async () => {
      const nonAsciiEmail = 'Éric+Test@Example.COM';
      await seedTwoMonthLocalLedger(tempDir, nonAsciiEmail);

      const jsonRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        nonAsciiEmail,
        '--json',
      ]);
      expect(jsonRun.exitCode).toBe(0);
      expect(JSON.parse(jsonRun.stdout)).toMatchObject({
        userEmail: 'éric+test@example.com',
        totals: {
          turns: 2,
          cacheWriteInputTokens: 12,
          totalCostNanos: 425_000,
          totalCostUsd: '0.000425000',
        },
        byMonth: {
          '2026-10': { totalCostUsd: '0.000420000' },
          '2026-11': { totalCostUsd: '0.000005000' },
        },
      });

      const textRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        nonAsciiEmail,
      ]);
      expect(textRun.exitCode).toBe(0);
      expect(textRun.stdout).toContain('Roadtrip Co-Pilot Spend Ledger');
      expect(textRun.stdout).toContain('$0.000425000');
      expect(textRun.stdout).toContain('cacheWrite=12');
      expect(textRun.stdout).toContain('openrouter:~anthropic/claude-haiku-latest');
      expect(textRun.stdout).toContain(
        '[local] copilot_alert status=success total=$0.000420000 aiCalls=1 model=openrouter:~anthropic/claude-haiku-latest'
      );
    });

    it('handles leading-hyphen emails safely and rejects empty/whitespace --email', async () => {
      for (const [inputEmail, expectedNormalized] of [
        ['-v', '-v'],
        ['-bad@Example.COM', '-bad@example.com'],
      ] as const) {
        const hyphenRun = await runCheckSpend(isolatedScript, [
          '--local',
          '--spend-dir',
          tempDir,
          '--email',
          inputEmail,
          '--json',
        ]);
        expect(hyphenRun.exitCode).toBe(0);
        expect(JSON.parse(hyphenRun.stdout)).toMatchObject({
          userEmail: expectedNormalized,
          totals: { turns: 0 },
        });
      }

      const whitespaceRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        '   ',
      ]);
      expect(whitespaceRun.exitCode).toBe(1);
      expect(whitespaceRun.stderr).toContain('--email must not be empty or whitespace');
    });

    it('filters text output by UTC --month while returning the full raw ledger in --json mode', async () => {
      const email = 'Éric+Test@Example.COM';
      await seedTwoMonthLocalLedger(tempDir, email);

      const octText = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        email,
        '--month',
        '2026-10',
      ]);
      expect(octText.exitCode).toBe(0);
      expect(octText.stdout).toContain('Monthly (2026-10):');
      expect(octText.stdout).toContain('2026-10: $0.000420000');
      expect(octText.stdout).toContain('copilot_alert');
      expect(octText.stdout).not.toContain('2026-10-31T22:00:00.000-05:00');
      expect(octText.stdout).not.toContain('2026-11: $0.000005000');

      const novText = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        email,
        '--month',
        '2026-11',
      ]);
      expect(novText.exitCode).toBe(0);
      expect(novText.stdout).toContain('Monthly (2026-11):');
      expect(novText.stdout).toContain('2026-11: $0.000005000');
      expect(novText.stdout).toContain('2026-10-31T22:00:00.000-05:00 [cloud] itinerary_storage');
      expect(novText.stdout).not.toContain('2026-10-15T14:20:00.000Z');
      expect(novText.stdout).not.toContain('2026-10: $0.000420000');

      // --json always returns the full raw validated ledger even when --month is passed
      const octJson = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        email,
        '--month',
        '2026-10',
        '--json',
      ]);
      expect(octJson.exitCode).toBe(0);
      expect(JSON.parse(octJson.stdout)).toMatchObject({
        totals: { turns: 2, totalCostUsd: '0.000425000' },
        byMonth: {
          '2026-10': { totalCostUsd: '0.000420000' },
          '2026-11': { totalCostUsd: '0.000005000' },
        },
      });
    });

    it('rejects unknown flags, missing flag arguments, and invalid --month values', async () => {
      const badFlagRun = await runCheckSpend(isolatedScript, ['--bogus']);
      expect(badFlagRun.exitCode).toBe(1);
      expect(badFlagRun.stderr).toContain('Unknown option');

      const missingEmailRun = await runCheckSpend(isolatedScript, ['--email']);
      expect(missingEmailRun.exitCode).toBe(1);
      expect(missingEmailRun.stderr).toContain('--email requires a non-empty value');

      const badMonthRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--month',
        '2026-13',
      ]);
      expect(badMonthRun.exitCode).toBe(1);
      expect(badMonthRun.stderr).toContain('Invalid --month');
    });

    it('fails loudly on malformed JSON, corrupt bucket/USD fields, and userEmail ownership mismatch', async () => {
      const corruptLocalPath = path.join(
        tempDir,
        `${sanitizeEmailForObjectKey('corrupt@example.com')}.json`
      );
      await fs.writeFile(corruptLocalPath, '{"broken":', 'utf-8');
      const corruptRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        'corrupt@example.com',
      ]);
      expect(corruptRun.exitCode).toBe(1);
      expect(corruptRun.stderr).toContain('Corrupt spend ledger');
      expect(corruptRun.stderr).toContain('malformed JSON');

      const badBucketLedger = createEmptyUserSpendLedger('corrupt-bucket@example.com');
      badBucketLedger.totals.cloudFrontEgressBytes = -1;
      await fs.writeFile(
        path.join(tempDir, `${sanitizeEmailForObjectKey('corrupt-bucket@example.com')}.json`),
        JSON.stringify(badBucketLedger),
        'utf-8'
      );
      const corruptBucketRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        'corrupt-bucket@example.com',
      ]);
      expect(corruptBucketRun.exitCode).toBe(1);
      expect(corruptBucketRun.stderr).toContain('cloudFrontEgressBytes');

      const badUsdLedger = createEmptyUserSpendLedger('corrupt-usd@example.com');
      (badUsdLedger.totals as unknown as Record<string, unknown>).totalCostUsd = 123;
      await fs.writeFile(
        path.join(tempDir, `${sanitizeEmailForObjectKey('corrupt-usd@example.com')}.json`),
        JSON.stringify(badUsdLedger),
        'utf-8'
      );
      const corruptUsdRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        'corrupt-usd@example.com',
      ]);
      expect(corruptUsdRun.exitCode).toBe(1);
      expect(corruptUsdRun.stderr).toContain('totalCostUsd');

      const wrongOwnerLedger = createEmptyUserSpendLedger('someone-else@example.com');
      await fs.writeFile(
        path.join(tempDir, `${sanitizeEmailForObjectKey('owner-check@example.com')}.json`),
        JSON.stringify(wrongOwnerLedger),
        'utf-8'
      );
      const mismatchRun = await runCheckSpend(isolatedScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        'owner-check@example.com',
      ]);
      expect(mismatchRun.exitCode).toBe(1);
      expect(mismatchRun.stderr).toContain('does not match expected owner');
    });
  });

  describe('tsx fallback (without dist-server/)', () => {
    it('loads userJsonStore.ts and spendLedger.ts via tsx and enforces identical validation and ownership checks', async () => {
      const email = 'Éric+Test@Example.COM';
      await seedTwoMonthLocalLedger(tempDir, email);

      const wrongOwnerLedger = createEmptyUserSpendLedger('someone-else@example.com');
      await fs.writeFile(
        path.join(tempDir, `${sanitizeEmailForObjectKey('owner-check@example.com')}.json`),
        JSON.stringify(wrongOwnerLedger),
        'utf-8'
      );

      const tsxScript = await createIsolatedRepo(tempDir, { includeDistServer: false });

      const validRun = await runCheckSpend(tsxScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        email,
        '--json',
      ]);
      expect(validRun.exitCode).toBe(0);
      expect(validRun.stderr).toBe('');
      expect(JSON.parse(validRun.stdout)).toMatchObject({
        userEmail: 'éric+test@example.com',
        totals: {
          turns: 2,
          totalCostNanos: 425_000,
          totalCostUsd: '0.000425000',
        },
      });

      const mismatchRun = await runCheckSpend(tsxScript, [
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        'owner-check@example.com',
      ]);
      expect(mismatchRun.exitCode).toBe(1);
      expect(mismatchRun.stderr).toContain('does not match expected owner');
    }, 15_000);
  });

  describe('--cloud mode, .env fallback & AWS diagnostics', () => {
    let stubPath: string;
    let cloudSampleLedgerPath: string;

    beforeEach(async () => {
      stubPath = await createStubAws(path.join(tempDir, 'bin'));
      cloudSampleLedgerPath = path.join(tempDir, 'cloud-sample-ledger.json');
      await seedCloudSampleLedgerFile(path.join(tempDir, 'cloud-seed'), cloudSampleLedgerPath);
    });

    it('resolves single ALLOWED_EMAILS and S3_STORAGE_BUCKET from route-builder/.env when env vars are unset', async () => {
      const dotenvScript = await createIsolatedRepo(tempDir, {
        includeDistServer: true,
        dotenvContent: [
          '# Simulated local cloud-dev .env',
          "ALLOWED_EMAILS='Driver+Cloud@Example.COM'",
          'S3_STORAGE_BUCKET="dotenv-resolved-bucket"',
          '',
        ].join('\n'),
      });

      const run = await runCheckSpend(dotenvScript, ['--cloud'], {
        PATH: stubPath,
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        MOCK_CFN_FORBID: 'true',
      });
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain(
        's3://dotenv-resolved-bucket/users/driver+cloud@example.com/spend.json'
      );
      expect(run.stdout).toContain('$0.000030000');
    });

    it('requires --email when ALLOWED_EMAILS has multiple entries and initializes empty ledger on NoSuchKey', async () => {
      const multiAllowRun = await runCheckSpend(isolatedScript, ['--cloud', '--bucket', 'test-bkt'], {
        PATH: stubPath,
        ALLOWED_EMAILS: 'a@example.com, b@example.com',
        MOCK_S3_OUTCOME: 'nosuchkey',
      });
      expect(multiAllowRun.exitCode).toBe(1);
      expect(multiAllowRun.stderr).toContain('--email is required in --cloud mode');

      const noSuchKeyRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--bucket', 'test-bkt', '--json'],
        {
          PATH: stubPath,
          ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
          MOCK_S3_OUTCOME: 'nosuchkey',
        }
      );
      expect(noSuchKeyRun.exitCode).toBe(0);
      expect(JSON.parse(noSuchKeyRun.stdout)).toMatchObject({
        schemaVersion: 1,
        userEmail: 'driver+cloud@example.com',
        totals: { turns: 0, totalCostUsd: '0.000000000' },
      });
    });

    it('fails loudly on NoSuchBucket, NoSuchBucket paired with (404)/Not Found, AccessDenied, and cloud userEmail mismatch', async () => {
      const noSuchBucketRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--bucket', 'missing-bkt', '--email', 'driver@example.com'],
        {
          PATH: stubPath,
          MOCK_S3_OUTCOME: 'nosuchbucket',
        }
      );
      expect(noSuchBucketRun.exitCode).toBe(254);
      expect(noSuchBucketRun.stderr).toContain('NoSuchBucket');

      const noSuchBucket404Run = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--bucket', 'missing-bkt', '--email', 'driver@example.com'],
        {
          PATH: stubPath,
          MOCK_S3_OUTCOME: 'nosuchbucket-404',
        }
      );
      expect(noSuchBucket404Run.exitCode).toBe(254);
      expect(noSuchBucket404Run.stderr).toContain('NoSuchBucket');

      const accessDeniedRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--bucket', 'test-bkt', '--email', 'driver@example.com'],
        {
          PATH: stubPath,
          MOCK_S3_OUTCOME: 'denied',
        }
      );
      expect(accessDeniedRun.exitCode).toBe(254);
      expect(accessDeniedRun.stderr).toContain('AccessDenied');

      const cloudMismatchRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--bucket', 'test-bkt', '--email', 'wrong-owner@example.com'],
        {
          PATH: stubPath,
          MOCK_S3_OUTCOME: 'populated',
          MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        }
      );
      expect(cloudMismatchRun.exitCode).toBe(1);
      expect(cloudMismatchRun.stderr).toContain('does not match expected owner');
    });

    it('resolves bucket via CloudFormation and renders populated S3 ledger with --aws-bill (pinned to us-east-1) and --aws-metrics', async () => {
      const cloudFullRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--region', 'us-west-2', '--month', '2026-11', '--aws-bill', '--aws-metrics'],
        {
          PATH: stubPath,
          ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
          MOCK_S3_OUTCOME: 'populated',
          MOCK_LEDGER_FILE: cloudSampleLedgerPath,
          MOCK_S3_LS_MODE: 'populated',
          MOCK_ECR_MODE: 'empty',
        }
      );
      expect(cloudFullRun.exitCode).toBe(0);
      expect(cloudFullRun.stdout).toContain(
        's3://resolved-cfn-bucket/users/driver+cloud@example.com/spend.json'
      );
      expect(cloudFullRun.stdout).toContain('AWS Cost Explorer (2026-11-01 to 2026-12-01):');
      expect(cloudFullRun.stdout).toContain('UnblendedCost (Gross):          1.23 USD');
      expect(cloudFullRun.stdout).toContain('Ledger AWS List (2026-11):      $0.000020000');
      expect(cloudFullRun.stdout).toContain('Ledger AWS List (Lifetime):     $0.000030000');
      expect(cloudFullRun.stdout).toContain('AWS Diagnostics (us-west-2):');
      expect(cloudFullRun.stdout).toContain(
        'Lambda Function:          RoadtripCopilotCloudStack-FastifyApiFunction123'
      );
      expect(cloudFullRun.stdout).toContain('Lambda 7d Invocations:    42');
      expect(cloudFullRun.stdout).toContain('Lambda 7d Duration (ms):  1850');
      expect(cloudFullRun.stdout).toContain('Total Objects: 3');
      expect(cloudFullRun.stdout).toContain('(none - Lambda uses zip packaging)');
    });

    it('handles Dec->Jan --aws-bill rollover in --json output and prefers S3_STORAGE_BUCKET in --aws-metrics', async () => {
      const envBucketMetricsRun = await runCheckSpend(
        isolatedScript,
        ['--local', '--spend-dir', tempDir, '--aws-metrics'],
        {
          PATH: stubPath,
          S3_STORAGE_BUCKET: 'env-configured-bucket',
          MOCK_CFN_FORBID: 'true',
        }
      );
      expect(envBucketMetricsRun.exitCode).toBe(0);
      expect(envBucketMetricsRun.stdout).toContain('S3 AppData Bucket:        env-configured-bucket');

      const decBillJsonRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--month', '2026-12', '--aws-bill', '--json'],
        {
          PATH: stubPath,
          ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
          MOCK_S3_OUTCOME: 'populated',
          MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        }
      );
      expect(decBillJsonRun.exitCode).toBe(0);
      expect(JSON.parse(decBillJsonRun.stdout)).toMatchObject({
        billMonth: '2026-12',
        ledger: { totals: { infraCostUsd: '0.000030000' } },
        awsBill: {
          ResultsByTime: [{ TimePeriod: { Start: '2026-12-01', End: '2027-01-01' } }],
        },
      });
    });

    it('handles empty-bucket aws s3 ls exit-1 summary cleanly and reports ECR repository image sizes', async () => {
      const ecrAndEmptyBucketRun = await runCheckSpend(
        isolatedScript,
        ['--cloud', '--aws-metrics'],
        {
          PATH: stubPath,
          ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
          MOCK_S3_OUTCOME: 'populated',
          MOCK_LEDGER_FILE: cloudSampleLedgerPath,
          MOCK_S3_LS_MODE: 'empty-exit1',
          MOCK_ECR_MODE: 'with-repo',
        }
      );
      expect(ecrAndEmptyBucketRun.exitCode).toBe(0);
      expect(ecrAndEmptyBucketRun.stdout).toContain('Total Objects: 0');
      expect(ecrAndEmptyBucketRun.stdout).toContain('roadtrip-copilot-repo (2 images, 3.00 MiB)');
    });

    it('fails loudly on Cost Explorer errors, malformed AWS CLI JSON, s3 ls stderr errors, s3 ls empty-stderr errors, and ECR errors', async () => {
      const ceFailRun = await runCheckSpend(isolatedScript, ['--cloud', '--aws-bill'], {
        PATH: stubPath,
        ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        MOCK_CE_OUTCOME: 'fail',
      });
      expect(ceFailRun.exitCode).toBe(255);
      expect(ceFailRun.stderr).toContain('GetCostAndUsage');

      const ceBadJsonRun = await runCheckSpend(isolatedScript, ['--cloud', '--aws-bill'], {
        PATH: stubPath,
        ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        MOCK_CE_OUTCOME: 'bad-json',
      });
      expect(ceBadJsonRun.exitCode).toBe(1);
      expect(ceBadJsonRun.stderr).toContain('Invalid JSON returned by AWS CLI (ce get-cost-and-usage)');

      const s3LsStderrRun = await runCheckSpend(isolatedScript, ['--cloud', '--aws-metrics'], {
        PATH: stubPath,
        ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        MOCK_S3_LS_MODE: 'fail-stderr',
      });
      expect(s3LsStderrRun.exitCode).toBe(254);
      expect(s3LsStderrRun.stderr).toContain('AccessDenied');

      const s3LsEmptyErrRun = await runCheckSpend(isolatedScript, ['--cloud', '--aws-metrics'], {
        PATH: stubPath,
        ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        MOCK_S3_LS_MODE: 'fail-empty-stderr',
      });
      expect(s3LsEmptyErrRun.exitCode).toBe(1);
      expect(s3LsEmptyErrRun.stderr).toContain('aws s3 ls failed');

      const ecrFailRun = await runCheckSpend(isolatedScript, ['--cloud', '--aws-metrics'], {
        PATH: stubPath,
        ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
        MOCK_ECR_MODE: 'fail',
      });
      expect(ecrFailRun.exitCode).toBe(254);
      expect(ecrFailRun.stderr).toContain('DescribeRepositories');
    });
  });
});
