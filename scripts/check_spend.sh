#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="cloud"
EMAIL=""
EMAIL_EXPLICIT="false"
BUCKET=""
REGION="${AWS_REGION:-${CDK_DEFAULT_REGION:-us-east-2}}"
SPEND_DIR="${SPEND_LEDGER_LOCAL_DIR:-$ROOT_DIR/itineraries/.spend}"
JSON_OUTPUT="false"
MONTH_FILTER=""
SHOW_AWS_BILL="false"
SHOW_AWS_METRICS="false"

usage() {
  cat <<'EOF'
Usage: scripts/check_spend.sh [options]

Inspect per-user spend ledger records and optional AWS billing/resource telemetry.

Options:
  --cloud               Read s3://<AppDataBucket>/users/{safeEmail}/spend.json (default)
  --local               Read <repo-root>/itineraries/.spend/{safeEmail}.json
  --email <email>       User email (defaults to local-dev@localhost for --local, or
                        single entry in ALLOWED_EMAILS for --cloud)
  --bucket <bucket>     Override S3 bucket name for --cloud mode
  --region <region>     AWS region (default: AWS_REGION, CDK_DEFAULT_REGION, or us-east-2)
  --spend-dir <dir>     Override local spend directory for --local mode
  --month <YYYY-MM>     Filter/target month (UTC YYYY-MM) for text output and --aws-bill
  --json                Print full raw validated ledger JSON (ignores --month on ledger;
                        still passes --month to --aws-bill when combined)
  --aws-bill            Query AWS Cost Explorer UnblendedCost / NetUnblendedCost (UTC month)
  --aws-metrics         Print Lambda, S3 bucket, and ECR diagnostic metrics
  -h, --help            Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --cloud)
      MODE="cloud"
      shift
      ;;
    --local)
      MODE="local"
      shift
      ;;
    --email)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --email requires a non-empty value." >&2
        exit 1
      fi
      EMAIL="$2"
      EMAIL_EXPLICIT="true"
      shift 2
      ;;
    --bucket)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --bucket requires a non-empty value." >&2
        exit 1
      fi
      BUCKET="$2"
      shift 2
      ;;
    --region)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --region requires a non-empty value." >&2
        exit 1
      fi
      REGION="$2"
      shift 2
      ;;
    --spend-dir)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --spend-dir requires a non-empty value." >&2
        exit 1
      fi
      SPEND_DIR="$2"
      shift 2
      ;;
    --month)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --month requires a YYYY-MM value." >&2
        exit 1
      fi
      MONTH_FILTER="$2"
      shift 2
      ;;
    --json)
      JSON_OUTPUT="true"
      shift
      ;;
    --aws-bill)
      SHOW_AWS_BILL="true"
      shift
      ;;
    --aws-metrics)
      SHOW_AWS_METRICS="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'. Run with --help for usage." >&2
      exit 1
      ;;
  esac
done

if [ -n "$MONTH_FILTER" ] && ! [[ "$MONTH_FILTER" =~ ^[0-9]{4}-(0[1-9]|1[0-2])$ ]]; then
  echo "Error: Invalid --month '$MONTH_FILTER'. Expected YYYY-MM." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: 'node' is required in PATH." >&2
  exit 1
fi

if [ "$MODE" = "cloud" ] || [ "$SHOW_AWS_BILL" = "true" ] || [ "$SHOW_AWS_METRICS" = "true" ]; then
  if ! command -v aws >/dev/null 2>&1; then
    echo "Error: 'aws' CLI is required for --cloud, --aws-bill, and --aws-metrics." >&2
    exit 1
  fi
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

read_dotenv_var() {
  local key="$1"
  local env_file="$ROOT_DIR/route-builder/.env"
  if [ ! -f "$env_file" ]; then
    return 0
  fi
  CHECK_SPEND_ENV_KEY="$key" CHECK_SPEND_ENV_FILE="$env_file" node -e '
    const fs = require("node:fs");
    const target = process.env.CHECK_SPEND_ENV_KEY || "";
    const text = fs.readFileSync(process.env.CHECK_SPEND_ENV_FILE || "", "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      if (k !== target) continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
        v = v.slice(1, -1);
      }
      process.stdout.write(v);
      break;
    }
  '
}

USER_STORE_COMPILED="$ROOT_DIR/route-builder/dist-server/services/userJsonStore.js"
SPEND_LEDGER_COMPILED="$ROOT_DIR/route-builder/dist-server/services/spendLedger.js"
USER_STORE_TS="$ROOT_DIR/route-builder/server/services/userJsonStore.ts"
SPEND_LEDGER_TS="$ROOT_DIR/route-builder/server/services/spendLedger.ts"
TSX_BIN="$ROOT_DIR/route-builder/node_modules/.bin/tsx"

run_server_js() {
  local script="$1"
  if [ -f "$USER_STORE_COMPILED" ] && [ -f "$SPEND_LEDGER_COMPILED" ]; then
    CHECK_SPEND_USER_STORE_MOD="$USER_STORE_COMPILED" \
    CHECK_SPEND_LEDGER_MOD="$SPEND_LEDGER_COMPILED" \
    node --input-type=module -e "$script"
  elif [ -x "$TSX_BIN" ] && [ -f "$USER_STORE_TS" ] && [ -f "$SPEND_LEDGER_TS" ]; then
    CHECK_SPEND_USER_STORE_MOD="$USER_STORE_TS" \
    CHECK_SPEND_LEDGER_MOD="$SPEND_LEDGER_TS" \
    "$TSX_BIN" -e "$script"
  else
    echo "Error: Neither compiled dist-server nor route-builder tsx runtime found for userJsonStore and spendLedger." >&2
    exit 1
  fi
}

resolve_safe_email() {
  local raw_email="$1"
  local helper='
    (async () => {
      const { pathToFileURL } = await import("node:url");
      const mod = await import(pathToFileURL(process.env.CHECK_SPEND_USER_STORE_MOD).href);
      if (typeof mod.sanitizeEmailForObjectKey !== "function") {
        throw new Error("sanitizeEmailForObjectKey export not found");
      }
      process.stdout.write(mod.sanitizeEmailForObjectKey(process.env.CHECK_SPEND_RAW_EMAIL || ""));
    })().catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  '
  CHECK_SPEND_RAW_EMAIL="$raw_email" run_server_js "$helper"
}

if [ "$EMAIL_EXPLICIT" = "true" ]; then
  NORMALIZED_EMAIL="$(CHECK_SPEND_RAW_EMAIL="$EMAIL" node -e 'process.stdout.write((process.env.CHECK_SPEND_RAW_EMAIL || "").trim().toLowerCase());')"
  if [ -z "$NORMALIZED_EMAIL" ]; then
    echo "Error: --email must not be empty or whitespace." >&2
    exit 1
  fi
  EMAIL="$NORMALIZED_EMAIL"
else
  if [ "$MODE" = "local" ]; then
    EMAIL="local-dev@localhost"
  else
    RAW_ALLOWED="${ALLOWED_EMAILS:-$(read_dotenv_var ALLOWED_EMAILS)}"
    EMAIL="$(CHECK_SPEND_RAW_ALLOWED="$RAW_ALLOWED" node -e '
      const list = (process.env.CHECK_SPEND_RAW_ALLOWED || "")
        .split(/[\s,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (list.length === 1) {
        process.stdout.write(list[0]);
      }
    ')"
    if [ -z "$EMAIL" ]; then
      echo "Error: --email is required in --cloud mode unless ALLOWED_EMAILS contains exactly one email." >&2
      exit 1
    fi
  fi
  NORMALIZED_EMAIL="$EMAIL"
fi

SAFE_EMAIL="$(resolve_safe_email "$NORMALIZED_EMAIL")"
if [ -z "$SAFE_EMAIL" ]; then
  echo "Error: Failed to resolve sanitized key for email '$NORMALIZED_EMAIL'." >&2
  exit 1
fi

LEDGER_EXISTS="true"
LEDGER_FILE=""
SOURCE_LABEL=""

if [ "$MODE" = "local" ]; then
  LEDGER_FILE="$SPEND_DIR/${SAFE_EMAIL}.json"
  SOURCE_LABEL="$LEDGER_FILE"
  if [ ! -f "$LEDGER_FILE" ]; then
    LEDGER_EXISTS="false"
  fi
else
  if [ -z "$BUCKET" ]; then
    BUCKET="${S3_STORAGE_BUCKET:-$(read_dotenv_var S3_STORAGE_BUCKET)}"
  fi
  if [ -z "$BUCKET" ]; then
    CFN_ERR="$TMP_DIR/cfn.err"
    set +e
    BUCKET="$(aws cloudformation describe-stacks \
      --stack-name RoadtripCopilotCloudStack \
      --region "$REGION" \
      --query "Stacks[0].Outputs[?OutputKey=='AppDataBucketName'].OutputValue" \
      --output text 2>"$CFN_ERR")"
    CFN_EXIT=$?
    set -e
    if [ "$CFN_EXIT" -ne 0 ]; then
      cat "$CFN_ERR" >&2
      exit "$CFN_EXIT"
    fi
    if [ "$BUCKET" = "None" ] || [ -z "$BUCKET" ]; then
      echo "Error: Unable to resolve AppDataBucketName from CloudFormation stack RoadtripCopilotCloudStack in region '$REGION'. Pass --bucket explicitly." >&2
      exit 1
    fi
  fi

  OBJECT_KEY="users/${SAFE_EMAIL}/spend.json"
  SOURCE_LABEL="s3://${BUCKET}/${OBJECT_KEY}"
  S3_TARGET="$TMP_DIR/ledger.json"
  S3_ERR="$TMP_DIR/s3.err"

  set +e
  aws s3api get-object \
    --region "$REGION" \
    --bucket "$BUCKET" \
    --key "$OBJECT_KEY" \
    "$S3_TARGET" >/dev/null 2>"$S3_ERR"
  S3_EXIT=$?
  set -e

  if [ "$S3_EXIT" -eq 0 ]; then
    LEDGER_FILE="$S3_TARGET"
  elif ! grep -q "NoSuchBucket" "$S3_ERR" && grep -qE "NoSuchKey|\(404\)|Not Found" "$S3_ERR"; then
    LEDGER_EXISTS="false"
  else
    cat "$S3_ERR" >&2
    exit "$S3_EXIT"
  fi
fi

AWS_BILL_JSON=""
BILL_MONTH=""
if [ "$SHOW_AWS_BILL" = "true" ]; then
  BILL_MONTH="$MONTH_FILTER"
  if [ -z "$BILL_MONTH" ]; then
    BILL_MONTH="$(node -e 'process.stdout.write(new Date().toISOString().slice(0, 7));')"
  fi
  IFS=$'\t' read -r BILL_START BILL_END < <(
    CHECK_SPEND_BILL_MONTH="$BILL_MONTH" node -e '
      const target = process.env.CHECK_SPEND_BILL_MONTH || "";
      const [yStr, mStr] = target.split("-");
      const year = Number(yStr);
      const month = Number(mStr);
      const nextYear = month === 12 ? year + 1 : year;
      const nextMonth = month === 12 ? 1 : month + 1;
      const start = `${yStr}-${mStr}-01`;
      const end = `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`;
      process.stdout.write(`${start}\t${end}\n`);
    '
  )

  CE_OUT="$TMP_DIR/ce.json"
  CE_ERR="$TMP_DIR/ce.err"
  set +e
  # AWS Cost Explorer is a global billing endpoint hosted exclusively in us-east-1; app resources remain in $REGION.
  aws ce get-cost-and-usage \
    --region us-east-1 \
    --time-period "Start=${BILL_START},End=${BILL_END}" \
    --granularity MONTHLY \
    --metrics UnblendedCost NetUnblendedCost \
    --output json >"$CE_OUT" 2>"$CE_ERR"
  CE_EXIT=$?
  set -e
  if [ "$CE_EXIT" -ne 0 ]; then
    cat "$CE_ERR" >&2
    exit "$CE_EXIT"
  fi
  AWS_BILL_JSON="$(cat "$CE_OUT")"
fi

AWS_METRICS_JSON=""
if [ "$SHOW_AWS_METRICS" = "true" ]; then
  METRICS_ERR="$TMP_DIR/metrics.err"
  if [ -z "$BUCKET" ]; then
    BUCKET="${S3_STORAGE_BUCKET:-$(read_dotenv_var S3_STORAGE_BUCKET)}"
  fi
  if [ -z "$BUCKET" ]; then
    set +e
    BUCKET="$(aws cloudformation describe-stacks \
      --stack-name RoadtripCopilotCloudStack \
      --region "$REGION" \
      --query "Stacks[0].Outputs[?OutputKey=='AppDataBucketName'].OutputValue" \
      --output text 2>"$METRICS_ERR")"
    CFN_EXIT=$?
    set -e
    if [ "$CFN_EXIT" -ne 0 ]; then
      cat "$METRICS_ERR" >&2
      exit "$CFN_EXIT"
    fi
    if [ "$BUCKET" = "None" ]; then
      BUCKET=""
    fi
  fi

  set +e
  LAMBDA_NAME="$(aws cloudformation list-stack-resources \
    --stack-name RoadtripCopilotCloudStack \
    --region "$REGION" \
    --query "StackResourceSummaries[?LogicalResourceId=='FastifyApiFunction'].PhysicalResourceId | [0]" \
    --output text 2>"$METRICS_ERR")"
  RES_EXIT=$?
  set -e
  if [ "$RES_EXIT" -ne 0 ]; then
    cat "$METRICS_ERR" >&2
    exit "$RES_EXIT"
  fi
  if [ "$LAMBDA_NAME" = "None" ]; then
    LAMBDA_NAME=""
  fi

  LAMBDA_INV_JSON="{}"
  LAMBDA_DUR_JSON="{}"
  if [ -n "$LAMBDA_NAME" ]; then
    IFS=$'\t' read -r CW_START CW_END < <(
      node -e '
        const end = new Date();
        const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
        process.stdout.write(`${start.toISOString()}\t${end.toISOString()}\n`);
      '
    )

    set +e
    LAMBDA_INV_JSON="$(aws cloudwatch get-metric-statistics \
      --region "$REGION" \
      --namespace AWS/Lambda \
      --metric-name Invocations \
      --dimensions "Name=FunctionName,Value=${LAMBDA_NAME}" \
      --start-time "$CW_START" \
      --end-time "$CW_END" \
      --period 604800 \
      --statistics Sum \
      --output json 2>"$METRICS_ERR")"
    INV_EXIT=$?
    LAMBDA_DUR_JSON="$(aws cloudwatch get-metric-statistics \
      --region "$REGION" \
      --namespace AWS/Lambda \
      --metric-name Duration \
      --dimensions "Name=FunctionName,Value=${LAMBDA_NAME}" \
      --start-time "$CW_START" \
      --end-time "$CW_END" \
      --period 604800 \
      --statistics Sum \
      --output json 2>>"$METRICS_ERR")"
    DUR_EXIT=$?
    set -e
    if [ "$INV_EXIT" -ne 0 ] || [ "$DUR_EXIT" -ne 0 ]; then
      cat "$METRICS_ERR" >&2
      exit 1
    fi
  fi

  S3_SUMMARY=""
  if [ -n "$BUCKET" ]; then
    S3_LS_OUT="$TMP_DIR/s3ls.out"
    set +e
    aws s3 ls "s3://${BUCKET}" --recursive --summarize --region "$REGION" >"$S3_LS_OUT" 2>"$METRICS_ERR"
    S3_LS_EXIT=$?
    set -e
    if [ "$S3_LS_EXIT" -ne 0 ]; then
      # AWS CLI `s3 ls --summarize` can exit 1 with empty stderr on an empty bucket (aws-cli #866/#5544);
      # accept only when stderr is empty and summary lines are present so real S3 errors still fail loudly.
      if [ "$S3_LS_EXIT" -eq 1 ] && [ ! -s "$METRICS_ERR" ] && grep -q "Total Objects:" "$S3_LS_OUT"; then
        :
      elif [ -s "$METRICS_ERR" ]; then
        cat "$METRICS_ERR" >&2
        exit "$S3_LS_EXIT"
      else
        echo "Error: aws s3 ls failed for bucket 's3://${BUCKET}' (exit ${S3_LS_EXIT})." >&2
        exit "$S3_LS_EXIT"
      fi
    fi
    S3_SUMMARY="$(tail -n 2 "$S3_LS_OUT")"
  fi

  set +e
  ECR_REPOS_JSON="$(aws ecr describe-repositories --region "$REGION" --output json 2>"$METRICS_ERR")"
  ECR_EXIT=$?
  set -e
  if [ "$ECR_EXIT" -ne 0 ]; then
    cat "$METRICS_ERR" >&2
    exit "$ECR_EXIT"
  fi

  ECR_NAMES_LIST="$(CHECK_SPEND_ECR_REPOS="$ECR_REPOS_JSON" node -e '
    let parsed;
    try {
      parsed = JSON.parse(process.env.CHECK_SPEND_ECR_REPOS || "{}");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Error: Invalid JSON returned by AWS CLI (ecr describe-repositories): ${msg}`);
      process.exit(1);
    }
    const repos = parsed.repositories || [];
    for (const r of repos) {
      if (r && r.repositoryName) {
        console.log(String(r.repositoryName));
      }
    }
  ')"

  ECR_DETAILS_FILE="$TMP_DIR/ecr_details.json"
  echo "[]" >"$ECR_DETAILS_FILE"
  while IFS= read -r repo_name; do
    [ -z "$repo_name" ] && continue
    set +e
    IMAGES_JSON="$(aws ecr describe-images \
      --region "$REGION" \
      --repository-name "$repo_name" \
      --output json 2>"$METRICS_ERR")"
    IMG_EXIT=$?
    set -e
    if [ "$IMG_EXIT" -ne 0 ]; then
      cat "$METRICS_ERR" >&2
      exit "$IMG_EXIT"
    fi
    CHECK_SPEND_ECR_DETAILS_FILE="$ECR_DETAILS_FILE" \
    CHECK_SPEND_ECR_REPO="$repo_name" \
    CHECK_SPEND_ECR_IMAGES="$IMAGES_JSON" \
    node -e '
      const fs = require("node:fs");
      const file = process.env.CHECK_SPEND_ECR_DETAILS_FILE;
      const list = JSON.parse(fs.readFileSync(file, "utf8"));
      let parsedImages;
      try {
        parsedImages = JSON.parse(process.env.CHECK_SPEND_ECR_IMAGES || "{}");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: Invalid JSON returned by AWS CLI (ecr describe-images): ${msg}`);
        process.exit(1);
      }
      const details = parsedImages.imageDetails || [];
      const totalBytes = details.reduce(
        (acc, item) => acc + (typeof item.imageSizeInBytes === "number" ? item.imageSizeInBytes : 0),
        0
      );
      list.push({
        name: process.env.CHECK_SPEND_ECR_REPO,
        imageCount: details.length,
        totalBytes,
      });
      fs.writeFileSync(file, JSON.stringify(list), "utf8");
    '
  done <<<"$ECR_NAMES_LIST"

  AWS_METRICS_JSON="$(
    CHECK_SPEND_REGION_VAL="$REGION" \
    CHECK_SPEND_LAMBDA_NAME="$LAMBDA_NAME" \
    CHECK_SPEND_LAMBDA_INV="$LAMBDA_INV_JSON" \
    CHECK_SPEND_LAMBDA_DUR="$LAMBDA_DUR_JSON" \
    CHECK_SPEND_S3_BUCKET="$BUCKET" \
    CHECK_SPEND_S3_SUMMARY="$S3_SUMMARY" \
    CHECK_SPEND_ECR_DETAILS_FILE="$ECR_DETAILS_FILE" \
    node -e '
      const fs = require("node:fs");
      function parseCliJson(raw, label) {
        try {
          return JSON.parse(raw);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`Error: Invalid JSON returned by AWS CLI (${label}): ${msg}`);
          process.exit(1);
        }
      }
      const ecrRepositories = JSON.parse(fs.readFileSync(process.env.CHECK_SPEND_ECR_DETAILS_FILE, "utf8"));
      process.stdout.write(JSON.stringify({
        region: process.env.CHECK_SPEND_REGION_VAL || "",
        lambdaFunctionName: process.env.CHECK_SPEND_LAMBDA_NAME || null,
        lambdaInvocations7d: parseCliJson(process.env.CHECK_SPEND_LAMBDA_INV || "{}", "cloudwatch Invocations"),
        lambdaDurationMs7d: parseCliJson(process.env.CHECK_SPEND_LAMBDA_DUR || "{}", "cloudwatch Duration"),
        s3Bucket: process.env.CHECK_SPEND_S3_BUCKET || null,
        s3Summary: process.env.CHECK_SPEND_S3_SUMMARY || "",
        ecrRepositories,
      }));
    '
  )"
fi

export CHECK_SPEND_MODE="$MODE"
export CHECK_SPEND_EMAIL="$NORMALIZED_EMAIL"
export CHECK_SPEND_SOURCE="$SOURCE_LABEL"
export CHECK_SPEND_EXISTS="$LEDGER_EXISTS"
export CHECK_SPEND_FILE="$LEDGER_FILE"
export CHECK_SPEND_JSON="$JSON_OUTPUT"
export CHECK_SPEND_MONTH="$MONTH_FILTER"
export CHECK_SPEND_BILL_MONTH="$BILL_MONTH"
export CHECK_SPEND_AWS_BILL="$AWS_BILL_JSON"
export CHECK_SPEND_AWS_METRICS="$AWS_METRICS_JSON"
export CHECK_SPEND_REGION="$REGION"

RENDER_SCRIPT='
(async () => {
  const fs = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const ledgerMod = await import(pathToFileURL(process.env.CHECK_SPEND_LEDGER_MOD).href);
  const { createEmptyUserSpendLedger, parseStoredLedger } = ledgerMod;
  if (typeof createEmptyUserSpendLedger !== "function" || typeof parseStoredLedger !== "function") {
    throw new Error("createEmptyUserSpendLedger or parseStoredLedger export not found");
  }

  function parseAwsCliJson(raw, label) {
    try {
      return JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON returned by AWS CLI (${label}): ${msg}`);
    }
  }

  function toUtcMonth(timestamp) {
    const ms = Date.parse(String(timestamp || ""));
    if (Number.isNaN(ms)) {
      return "";
    }
    return new Date(ms).toISOString().slice(0, 7);
  }

  function formatBucketSummary(label, b) {
    return `${label}: $${b.totalCostUsd} (AI $${b.aiCostUsd}, Tools $${b.toolCostUsd}, AWS $${b.infraCostUsd}) | turns=${b.turns} ai=${b.aiCalls} places=${b.googlePlacesCalls} brave=${b.braveSearchCalls}`;
  }

  const mode = process.env.CHECK_SPEND_MODE;
  const email = process.env.CHECK_SPEND_EMAIL;
  const source = process.env.CHECK_SPEND_SOURCE;
  const exists = process.env.CHECK_SPEND_EXISTS === "true";
  const filePath = process.env.CHECK_SPEND_FILE;
  const asJson = process.env.CHECK_SPEND_JSON === "true";
  const monthFilter = process.env.CHECK_SPEND_MONTH || "";
  const billMonth = process.env.CHECK_SPEND_BILL_MONTH || "";
  const billRaw = process.env.CHECK_SPEND_AWS_BILL || "";
  const metricsRaw = process.env.CHECK_SPEND_AWS_METRICS || "";

  let ledger;
  if (!exists) {
    ledger = createEmptyUserSpendLedger(email);
  } else {
    const raw = fs.readFileSync(filePath, "utf8");
    try {
      ledger = parseStoredLedger(raw, email);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Error: Corrupt spend ledger at ${source}: ${msg}`);
      process.exit(1);
    }
  }

  const billObj = billRaw ? parseAwsCliJson(billRaw, "ce get-cost-and-usage") : null;
  const metricsObj = metricsRaw ? parseAwsCliJson(metricsRaw, "aws diagnostics") : null;

  if (asJson) {
    if (!billObj && !metricsObj) {
      console.log(JSON.stringify(ledger, null, 2));
    } else {
      console.log(
        JSON.stringify(
          {
            ledger,
            ...(billObj ? { awsBill: billObj, billMonth } : {}),
            ...(metricsObj ? { awsMetrics: metricsObj } : {}),
          },
          null,
          2
        )
      );
    }
    process.exit(0);
  }

  const t = ledger.totals;
  console.log("Roadtrip Co-Pilot Spend Ledger");
  console.log(`User:    ${ledger.userEmail}`);
  console.log(`Mode:    ${mode} (${source}${exists ? "" : " - not yet created, initialized empty"})`);
  console.log(`Updated: ${ledger.updatedAt || "never"}`);
  console.log("");
  console.log("Totals:");
  console.log(`  Total Spend:     $${t.totalCostUsd} (${t.totalCostNanos} nanos)`);
  console.log(`  AI Spend:        $${t.aiCostUsd} (calls=${t.aiCalls}, unmetered=${t.unmeteredAiCalls}, stale=${t.stalePricedAiCalls}, in=${t.inputTokens}, out=${t.outputTokens}, cacheRead=${t.cacheReadInputTokens}, cacheWrite=${t.cacheWriteInputTokens})`);
  console.log(`  Tool Spend:      $${t.toolCostUsd} (places=${t.googlePlacesCalls}, brave=${t.braveSearchCalls})`);
  console.log(`  AWS Infra List:  $${t.infraCostUsd} (lambda=${t.lambdaRequests} req / ${t.lambdaDurationMs}ms, s3=${t.s3GetOrHeadOps} get/${t.s3PutOrListOps} put/${t.s3DeleteOps} del, cf=${t.cloudFrontRequests} req / ${t.cloudFrontEgressBytes} bytes)`);
  console.log(`  Turns:           ${t.turns}`);

  const monthEntries = Object.entries(ledger.byMonth)
    .filter(([m]) => !monthFilter || m === monthFilter)
    .sort(([a], [b]) => b.localeCompare(a));
  console.log("");
  console.log(monthFilter ? `Monthly (${monthFilter}):` : "Monthly:");
  if (monthEntries.length === 0) {
    console.log("  (none)");
  } else {
    for (const [m, bucket] of monthEntries) {
      console.log(`  ${formatBucketSummary(m, bucket)}`);
    }
  }

  const dayEntries = Object.entries(ledger.byDay)
    .filter(([d]) => !monthFilter || d.startsWith(`${monthFilter}-`))
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 14);
  console.log("");
  console.log("Daily (latest up to 14 days):");
  if (dayEntries.length === 0) {
    console.log("  (none)");
  } else {
    for (const [d, bucket] of dayEntries) {
      console.log(`  ${formatBucketSummary(d, bucket)}`);
    }
  }

  const modelEntries = Object.entries(ledger.byModel).sort(([a], [b]) => a.localeCompare(b));
  console.log("");
  console.log("By Model:");
  if (modelEntries.length === 0) {
    console.log("  (none)");
  } else {
    for (const [model, bucket] of modelEntries) {
      console.log(`  ${formatBucketSummary(model, bucket)}`);
    }
  }

  const opEntries = Object.entries(ledger.byOperation).sort(([a], [b]) => a.localeCompare(b));
  console.log("");
  console.log("By Operation:");
  if (opEntries.length === 0) {
    console.log("  (none)");
  } else {
    for (const [op, bucket] of opEntries) {
      console.log(`  ${formatBucketSummary(op, bucket)}`);
    }
  }

  const recent = ledger.recentTurns
    .filter((turn) => !monthFilter || toUtcMonth(turn.timestamp) === monthFilter)
    .slice(0, 10);
  console.log("");
  console.log("Recent Turns (latest up to 10):");
  if (recent.length === 0) {
    console.log("  (none)");
  } else {
    for (const turn of recent) {
      const envTag = turn.infra && turn.infra.lambdaRequests > 0 ? "cloud" : "local";
      const modelTag = turn.modelId ? ` model=${turn.providerId ? `${turn.providerId}:` : ""}${turn.modelId}` : "";
      console.log(`  ${turn.timestamp} [${envTag}] ${turn.operation} status=${turn.status} total=$${turn.totalCostUsd} aiCalls=${turn.aiCalls}${modelTag}`);
    }
  }

  if (billObj) {
    const results = Array.isArray(billObj.ResultsByTime) ? billObj.ResultsByTime : [];
    const period = results[0];
    const unblended = period?.Total?.UnblendedCost;
    const netUnblended = period?.Total?.NetUnblendedCost;
    const start = period?.TimePeriod?.Start || "";
    const end = period?.TimePeriod?.End || "";
    const monthInfraUsd = (ledger.byMonth[billMonth] && ledger.byMonth[billMonth].infraCostUsd) || "0.000000000";
    console.log("");
    console.log(`AWS Cost Explorer (${start} to ${end}):`);
    console.log(`  UnblendedCost (Gross):          ${unblended ? `${unblended.Amount} ${unblended.Unit}` : "unavailable"}`);
    console.log(`  NetUnblendedCost (Net):         ${netUnblended ? `${netUnblended.Amount} ${netUnblended.Unit}` : "unavailable"}`);
    console.log(`  Ledger AWS List (${billMonth}):      $${monthInfraUsd}`);
    console.log(`  Ledger AWS List (Lifetime):     $${t.infraCostUsd}`);
  }

  if (metricsObj) {
    const sumDatapoints = (metric) => {
      const pts = Array.isArray(metric?.Datapoints) ? metric.Datapoints : [];
      return pts.reduce((acc, p) => acc + (typeof p.Sum === "number" ? p.Sum : 0), 0);
    };
    console.log("");
    console.log(`AWS Diagnostics (${metricsObj.region}):`);
    console.log(`  Lambda Function:          ${metricsObj.lambdaFunctionName || "not resolved"}`);
    console.log(`  Lambda 7d Invocations:    ${sumDatapoints(metricsObj.lambdaInvocations7d)}`);
    console.log(`  Lambda 7d Duration (ms):  ${Math.round(sumDatapoints(metricsObj.lambdaDurationMs7d))}`);
    console.log(`  S3 AppData Bucket:        ${metricsObj.s3Bucket || "not resolved"}`);
    if (metricsObj.s3Summary) {
      for (const line of metricsObj.s3Summary.split(/\r?\n/).filter(Boolean)) {
        console.log(`    ${line.trim()}`);
      }
    }
    const ecrSummary =
      metricsObj.ecrRepositories.length > 0
        ? metricsObj.ecrRepositories
            .map((r) => `${r.name} (${r.imageCount} images, ${(r.totalBytes / (1024 * 1024)).toFixed(2)} MiB)`)
            .join(", ")
        : "(none - Lambda uses zip packaging)";
    console.log(`  ECR Repositories:         ${ecrSummary}`);
  }
})().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
'

run_server_js "$RENDER_SCRIPT"
