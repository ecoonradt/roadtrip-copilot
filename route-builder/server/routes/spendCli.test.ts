import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { LocalSpendLedgerService } from '../services/spendLedgerService.js';
import { sanitizeEmailForObjectKey } from '../services/userJsonStore.js';
import { createEmptyUserSpendLedger } from '../services/spendLedger.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CHECK_SPEND_SCRIPT = path.join(REPO_ROOT, 'scripts/check_spend.sh');
const ROUTE_BUILDER_PACKAGE_JSON = path.join(REPO_ROOT, 'route-builder/package.json');

async function runCheckSpend(
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
  scriptPath: string = CHECK_SPEND_SCRIPT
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

describe('scripts/check_spend.sh CLI', () => {
  const origEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    delete process.env.AUTH_ENABLED;
    delete process.env.OPENROUTER_API_KEY;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-cli-test-'));
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('wires npm run spend to scripts/check_spend.sh in route-builder/package.json', async () => {
    const pkgRaw = await fs.readFile(ROUTE_BUILDER_PACKAGE_JSON, 'utf-8');
    const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.spend).toBe('bash ../scripts/check_spend.sh');
  });

  it('validates and executes --local mode end-to-end (syntax, JSON/text, Unicode key parity, tsx fallback, and full schema validation)', async () => {
    const { stderr: syntaxStderr } = await execFileAsync('bash', ['-n', CHECK_SPEND_SCRIPT]);
    expect(syntaxStderr).toBe('');

    const helpRun = await runCheckSpend(['--help']);
    expect(helpRun.exitCode).toBe(0);
    expect(helpRun.stdout).toContain('--cloud');
    expect(helpRun.stdout).toContain('--local');
    expect(helpRun.stdout).toContain('--aws-bill');
    expect(helpRun.stdout).toContain('--aws-metrics');

    // Missing file for + tagged mixed-case email yields initialized empty v1 ledger JSON
    const emptyJsonRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      'Alice+Roadtrip@Example.COM',
      '--json',
    ]);
    expect(emptyJsonRun.exitCode).toBe(0);
    const emptyParsed = JSON.parse(emptyJsonRun.stdout) as {
      schemaVersion: number;
      userEmail: string;
      totals: { turns: number; totalCostUsd: string };
    };
    expect(emptyParsed.schemaVersion).toBe(1);
    expect(emptyParsed.userEmail).toBe('alice+roadtrip@example.com');
    expect(emptyParsed.totals.turns).toBe(0);
    expect(emptyParsed.totals.totalCostUsd).toBe('0.000000000');

    // Non-ASCII + '+' + mixed-case email written via LocalSpendLedgerService must agree 1:1 with check_spend.sh
    const nonAsciiEmail = 'Éric+Test@Example.COM';
    const localLedger = new LocalSpendLedgerService({ spendDir: tempDir });
    await localLedger.recordTurn(nonAsciiEmail, {
      turnId: 'turn-unicode-1',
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

    const populatedJsonRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      nonAsciiEmail,
      '--json',
    ]);
    expect(populatedJsonRun.exitCode).toBe(0);
    const populatedParsed = JSON.parse(populatedJsonRun.stdout) as {
      userEmail: string;
      totals: { turns: number; cacheWriteInputTokens: number; totalCostNanos: number; totalCostUsd: string };
      byMonth: Record<string, { totalCostUsd: string }>;
    };
    expect(populatedParsed.userEmail).toBe('éric+test@example.com');
    expect(populatedParsed.totals.turns).toBe(1);
    expect(populatedParsed.totals.cacheWriteInputTokens).toBe(12);
    expect(populatedParsed.totals.totalCostNanos).toBe(420_000);
    expect(populatedParsed.totals.totalCostUsd).toBe('0.000420000');
    expect(populatedParsed.byMonth['2026-10']?.totalCostUsd).toBe('0.000420000');

    // Formatted human-readable output with --month filter (including cacheWrite)
    const textRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      nonAsciiEmail,
      '--month',
      '2026-10',
    ]);
    expect(textRun.exitCode).toBe(0);
    expect(textRun.stdout).toContain('Roadtrip Co-Pilot Spend Ledger');
    expect(textRun.stdout).toContain('$0.000420000');
    expect(textRun.stdout).toContain('cacheWrite=12');
    expect(textRun.stdout).toContain('Monthly (2026-10):');
    expect(textRun.stdout).toContain('openrouter:~anthropic/claude-haiku-latest');
    expect(textRun.stdout).toContain('copilot_alert');
    expect(textRun.stdout).toContain(
      '[local] copilot_alert status=success total=$0.000420000 aiCalls=1 model=openrouter:~anthropic/claude-haiku-latest'
    );

    // Leading-hyphen emails must pass safely via env vars and never parse as node/tsx flags
    for (const [inputEmail, expectedNormalized] of [
      ['-v', '-v'],
      ['-bad@Example.COM', '-bad@example.com'],
    ] as const) {
      const hyphenRun = await runCheckSpend([
        '--local',
        '--spend-dir',
        tempDir,
        '--email',
        inputEmail,
        '--json',
      ]);
      expect(hyphenRun.exitCode).toBe(0);
      const parsed = JSON.parse(hyphenRun.stdout) as { userEmail: string; totals: { turns: number } };
      expect(parsed.userEmail).toBe(expectedNormalized);
      expect(parsed.totals.turns).toBe(0);
    }

    const whitespaceEmailRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      '   ',
    ]);
    expect(whitespaceEmailRun.exitCode).toBe(1);
    expect(whitespaceEmailRun.stderr).toContain('--email must not be empty or whitespace');

    // Add second turn using non-UTC offset crossing into 2026-11 UTC (2026-10-31T22:00:00.000-05:00 = 2026-11-01T03:00:00.000Z)
    await localLedger.recordTurn(nonAsciiEmail, {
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

    const octOnlyRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      nonAsciiEmail,
      '--month',
      '2026-10',
    ]);
    expect(octOnlyRun.exitCode).toBe(0);
    expect(octOnlyRun.stdout).toContain('Monthly (2026-10):');
    expect(octOnlyRun.stdout).toContain('2026-10: $0.000420000');
    expect(octOnlyRun.stdout).toContain('copilot_alert');
    expect(octOnlyRun.stdout).not.toContain('2026-10-31T22:00:00.000-05:00');
    expect(octOnlyRun.stdout).not.toContain('2026-11: $0.000005000');

    const novOnlyRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      nonAsciiEmail,
      '--month',
      '2026-11',
    ]);
    expect(novOnlyRun.exitCode).toBe(0);
    expect(novOnlyRun.stdout).toContain('Monthly (2026-11):');
    expect(novOnlyRun.stdout).toContain('2026-11: $0.000005000');
    expect(novOnlyRun.stdout).toContain('2026-10-31T22:00:00.000-05:00 [cloud] itinerary_storage');
    expect(novOnlyRun.stdout).not.toContain('2026-10-15T14:20:00.000Z');
    expect(novOnlyRun.stdout).not.toContain('2026-10: $0.000420000');

    // Invalid flags, missing flag arguments, and invalid month exit non-zero loudly
    const badFlagRun = await runCheckSpend(['--bogus']);
    expect(badFlagRun.exitCode).toBe(1);
    expect(badFlagRun.stderr).toContain('Unknown option');

    const missingEmailValRun = await runCheckSpend(['--email']);
    expect(missingEmailValRun.exitCode).toBe(1);
    expect(missingEmailValRun.stderr).toContain('--email requires a non-empty value');

    const badMonthRun = await runCheckSpend(['--local', '--spend-dir', tempDir, '--month', '2026-13']);
    expect(badMonthRun.exitCode).toBe(1);
    expect(badMonthRun.stderr).toContain('Invalid --month');

    // Malformed JSON fails loudly
    const corruptLocalPath = path.join(tempDir, `${sanitizeEmailForObjectKey('corrupt@example.com')}.json`);
    await fs.writeFile(corruptLocalPath, '{"broken":', 'utf-8');
    const corruptCliRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      'corrupt@example.com',
    ]);
    expect(corruptCliRun.exitCode).toBe(1);
    expect(corruptCliRun.stderr).toContain('Corrupt spend ledger');
    expect(corruptCliRun.stderr).toContain('malformed JSON');

    // Corrupt bucket fields beyond the top-3 fields (pinning parseStoredLedger reuse) fail loudly
    const badBucketLedger = createEmptyUserSpendLedger('corrupt-bucket@example.com');
    badBucketLedger.totals.cloudFrontEgressBytes = -1;
    await fs.writeFile(
      path.join(tempDir, `${sanitizeEmailForObjectKey('corrupt-bucket@example.com')}.json`),
      JSON.stringify(badBucketLedger),
      'utf-8'
    );
    const corruptBucketRun = await runCheckSpend([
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
    const corruptUsdRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      'corrupt-usd@example.com',
    ]);
    expect(corruptUsdRun.exitCode).toBe(1);
    expect(corruptUsdRun.stderr).toContain('totalCostUsd');

    // Stored userEmail ownership mismatch fails loudly
    const wrongOwnerLedger = createEmptyUserSpendLedger('someone-else@example.com');
    await fs.writeFile(
      path.join(tempDir, `${sanitizeEmailForObjectKey('owner-check@example.com')}.json`),
      JSON.stringify(wrongOwnerLedger),
      'utf-8'
    );
    const mismatchRun = await runCheckSpend([
      '--local',
      '--spend-dir',
      tempDir,
      '--email',
      'owner-check@example.com',
    ]);
    expect(mismatchRun.exitCode).toBe(1);
    expect(mismatchRun.stderr).toContain('does not match expected owner');

    // Verify unmodified scripts/check_spend.sh tsx fallback path (temp repo without dist-server/)
    const fakeRepo = path.join(tempDir, 'fake-repo');
    const fakeScriptsDir = path.join(fakeRepo, 'scripts');
    const fakeRbDir = path.join(fakeRepo, 'route-builder');
    await fs.mkdir(fakeScriptsDir, { recursive: true });
    await fs.mkdir(fakeRbDir, { recursive: true });
    const fakeScriptPath = path.join(fakeScriptsDir, 'check_spend.sh');
    await fs.copyFile(CHECK_SPEND_SCRIPT, fakeScriptPath);
    await fs.chmod(fakeScriptPath, 0o755);
    await fs.symlink(path.join(REPO_ROOT, 'route-builder/server'), path.join(fakeRbDir, 'server'));
    await fs.symlink(
      path.join(REPO_ROOT, 'route-builder/node_modules'),
      path.join(fakeRbDir, 'node_modules')
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'route-builder/package.json'),
      path.join(fakeRbDir, 'package.json')
    );

    const tsxFallbackRun = await runCheckSpend(
      ['--local', '--spend-dir', tempDir, '--email', nonAsciiEmail, '--json'],
      {},
      fakeScriptPath
    );
    expect(tsxFallbackRun.exitCode).toBe(0);
    expect(tsxFallbackRun.stderr).toBe('');
    expect(JSON.parse(tsxFallbackRun.stdout)).toMatchObject({
      userEmail: 'éric+test@example.com',
      totals: {
        turns: 2,
        totalCostNanos: 425_000,
        totalCostUsd: '0.000425000',
      },
    });

    // tsx fallback must enforce identical corrupt-ledger and ownership rejection
    const tsxMismatchRun = await runCheckSpend(
      ['--local', '--spend-dir', tempDir, '--email', 'owner-check@example.com'],
      {},
      fakeScriptPath
    );
    expect(tsxMismatchRun.exitCode).toBe(1);
    expect(tsxMismatchRun.stderr).toContain('does not match expected owner');
  }, 20_000);

  it('executes --cloud mode, CFN/env bucket resolution, NoSuchBucket 404 guards, --aws-bill, and --aws-metrics cleanly', async () => {
    const cloudSampleLedgerPath = path.join(tempDir, 'cloud-sample-ledger.json');
    const cloudLedgerService = new LocalSpendLedgerService({ spendDir: path.join(tempDir, 'cloud-seed') });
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
    const seededCloudLedger = await cloudLedgerService.recordTurn('Driver+Cloud@Example.COM', {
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
    await fs.writeFile(cloudSampleLedgerPath, JSON.stringify(seededCloudLedger), 'utf-8');

    const fakeBinDir = path.join(tempDir, 'bin');
    await fs.mkdir(fakeBinDir, { recursive: true });
    const fakeAwsPath = path.join(fakeBinDir, 'aws');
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
    tp=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--time-period" ]; then
        tp="$arg"
      fi
      prev="$arg"
    done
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
    const stubPath = `${fakeBinDir}:${process.env.PATH ?? ''}`;

    const multiAllowRun = await runCheckSpend(['--cloud', '--bucket', 'test-bkt'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'a@example.com, b@example.com',
      MOCK_S3_OUTCOME: 'nosuchkey',
    });
    expect(multiAllowRun.exitCode).toBe(1);
    expect(multiAllowRun.stderr).toContain('--email is required in --cloud mode');

    const noSuchKeyRun = await runCheckSpend(['--cloud', '--bucket', 'test-bkt', '--json'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
      MOCK_S3_OUTCOME: 'nosuchkey',
    });
    expect(noSuchKeyRun.exitCode).toBe(0);
    expect(JSON.parse(noSuchKeyRun.stdout)).toMatchObject({
      schemaVersion: 1,
      userEmail: 'driver+cloud@example.com',
      totals: { turns: 0, totalCostUsd: '0.000000000' },
    });

    const noSuchBucketRun = await runCheckSpend(
      ['--cloud', '--bucket', 'missing-bkt', '--email', 'driver@example.com'],
      {
        PATH: stubPath,
        MOCK_S3_OUTCOME: 'nosuchbucket',
      }
    );
    expect(noSuchBucketRun.exitCode).toBe(254);
    expect(noSuchBucketRun.stderr).toContain('NoSuchBucket');

    // NoSuchBucket paired with (404) / Not Found must still fail loudly (never degrade to empty $0 ledger)
    const noSuchBucket404Run = await runCheckSpend(
      ['--cloud', '--bucket', 'missing-bkt', '--email', 'driver@example.com'],
      {
        PATH: stubPath,
        MOCK_S3_OUTCOME: 'nosuchbucket-404',
      }
    );
    expect(noSuchBucket404Run.exitCode).toBe(254);
    expect(noSuchBucket404Run.stderr).toContain('NoSuchBucket');

    const accessDeniedRun = await runCheckSpend(
      ['--cloud', '--bucket', 'test-bkt', '--email', 'driver@example.com'],
      {
        PATH: stubPath,
        MOCK_S3_OUTCOME: 'denied',
      }
    );
    expect(accessDeniedRun.exitCode).toBe(254);
    expect(accessDeniedRun.stderr).toContain('AccessDenied');

    // S3 ledger with mismatched userEmail must fail loudly in --cloud mode
    const cloudMismatchRun = await runCheckSpend(
      ['--cloud', '--bucket', 'test-bkt', '--email', 'wrong-owner@example.com'],
      {
        PATH: stubPath,
        MOCK_S3_OUTCOME: 'populated',
        MOCK_LEDGER_FILE: cloudSampleLedgerPath,
      }
    );
    expect(cloudMismatchRun.exitCode).toBe(1);
    expect(cloudMismatchRun.stderr).toContain('does not match expected owner');

    // CFN bucket lookup + populated S3 spend.json + --aws-bill + --aws-metrics (0 ECR repos)
    const cloudFullRun = await runCheckSpend(
      ['--cloud', '--month', '2026-11', '--aws-bill', '--aws-metrics'],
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
    expect(cloudFullRun.stdout).toContain('s3://resolved-cfn-bucket/users/driver+cloud@example.com/spend.json');
    expect(cloudFullRun.stdout).toContain('AWS Cost Explorer (2026-11-01 to 2026-12-01):');
    expect(cloudFullRun.stdout).toContain('UnblendedCost (Gross):          1.23 USD');
    expect(cloudFullRun.stdout).toContain('Ledger AWS List (2026-11):      $0.000020000');
    expect(cloudFullRun.stdout).toContain('Ledger AWS List (Lifetime):     $0.000030000');
    expect(cloudFullRun.stdout).toContain('Lambda Function:          RoadtripCopilotCloudStack-FastifyApiFunction123');
    expect(cloudFullRun.stdout).toContain('Lambda 7d Invocations:    42');
    expect(cloudFullRun.stdout).toContain('Lambda 7d Duration (ms):  1850');
    expect(cloudFullRun.stdout).toContain('Total Objects: 3');
    expect(cloudFullRun.stdout).toContain('(none - Lambda uses zip packaging)');

    // --local --aws-metrics uses S3_STORAGE_BUCKET before falling back to cloudformation describe-stacks
    const envBucketMetricsRun = await runCheckSpend(
      ['--local', '--spend-dir', tempDir, '--aws-metrics'],
      {
        PATH: stubPath,
        S3_STORAGE_BUCKET: 'env-configured-bucket',
        MOCK_CFN_FORBID: 'true',
      }
    );
    expect(envBucketMetricsRun.exitCode).toBe(0);
    expect(envBucketMetricsRun.stdout).toContain('S3 AppData Bucket:        env-configured-bucket');

    // --aws-bill Dec->Jan rollover + --json output structure
    const decBillJsonRun = await runCheckSpend(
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

    // --aws-metrics handles empty-bucket s3 ls exit 1 summary cleanly AND reports ECR image size
    const ecrAndEmptyBucketRun = await runCheckSpend(['--cloud', '--aws-metrics'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
      MOCK_S3_OUTCOME: 'populated',
      MOCK_LEDGER_FILE: cloudSampleLedgerPath,
      MOCK_S3_LS_MODE: 'empty-exit1',
      MOCK_ECR_MODE: 'with-repo',
    });
    expect(ecrAndEmptyBucketRun.exitCode).toBe(0);
    expect(ecrAndEmptyBucketRun.stdout).toContain('Total Objects: 0');
    expect(ecrAndEmptyBucketRun.stdout).toContain('roadtrip-copilot-repo (2 images, 3.00 MiB)');

    // --aws-bill and --aws-metrics fail loudly on AWS CLI errors or malformed JSON
    const ceFailRun = await runCheckSpend(['--cloud', '--aws-bill'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
      MOCK_S3_OUTCOME: 'populated',
      MOCK_LEDGER_FILE: cloudSampleLedgerPath,
      MOCK_CE_OUTCOME: 'fail',
    });
    expect(ceFailRun.exitCode).toBe(255);
    expect(ceFailRun.stderr).toContain('GetCostAndUsage');

    const ceBadJsonRun = await runCheckSpend(['--cloud', '--aws-bill'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
      MOCK_S3_OUTCOME: 'populated',
      MOCK_LEDGER_FILE: cloudSampleLedgerPath,
      MOCK_CE_OUTCOME: 'bad-json',
    });
    expect(ceBadJsonRun.exitCode).toBe(1);
    expect(ceBadJsonRun.stderr).toContain('Invalid JSON returned by AWS CLI (ce get-cost-and-usage)');

    const s3LsEmptyErrRun = await runCheckSpend(['--cloud', '--aws-metrics'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
      MOCK_S3_OUTCOME: 'populated',
      MOCK_LEDGER_FILE: cloudSampleLedgerPath,
      MOCK_S3_LS_MODE: 'fail-empty-stderr',
    });
    expect(s3LsEmptyErrRun.exitCode).toBe(1);
    expect(s3LsEmptyErrRun.stderr).toContain('aws s3 ls failed');

    const ecrFailRun = await runCheckSpend(['--cloud', '--aws-metrics'], {
      PATH: stubPath,
      ALLOWED_EMAILS: 'Driver+Cloud@Example.COM',
      MOCK_S3_OUTCOME: 'populated',
      MOCK_LEDGER_FILE: cloudSampleLedgerPath,
      MOCK_ECR_MODE: 'fail',
    });
    expect(ecrFailRun.exitCode).toBe(254);
    expect(ecrFailRun.stderr).toContain('DescribeRepositories');
  }, 20_000);
});
