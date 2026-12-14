import { describe, expect, it, vi } from 'vitest';
import {
  applyRecoveryFactorNanos,
  calculateEgressCostNanos,
  calculateGbSecondCostNanos,
  calculatePerMillionRateCostNanos,
  calculatePerUnitCostNanos,
  calculateSpendBillingSummary,
  DEFAULT_SPEND_RECOVERY_FACTOR,
  formatUsd,
  parseDecimalUsdStringToNanos,
  roundHalfUpDivide,
  SpendConfigError,
  SpendValueError,
  toSafeNumberNanos,
  validateRecoveryFactor,
} from './spendMath.js';

const GLOBAL_RATE_ENV_NAMES = [
  'GOOGLE_PLACES_COST_USD',
  'BRAVE_SEARCH_COST_USD',
  'LAMBDA_GB_SECOND_USD',
  'LAMBDA_REQUEST_USD',
  'S3_GET_OR_HEAD_USD',
  'S3_PUT_OR_LIST_USD',
  'CLOUDFRONT_REQUEST_USD',
  'CLOUDFRONT_EGRESS_GIB_USD',
] as const;

describe('spend math', () => {
  it('formats and parses nanodollars exactly', () => {
    expect(formatUsd(125_000)).toBe('0.000125000');
    expect(formatUsd(0)).toBe('0.000000000');
    expect(formatUsd(1_000_000_000)).toBe('1.000000000');
    expect(formatUsd(407_404_800)).toBe('0.407404800');
    expect(parseDecimalUsdStringToNanos('0.0000166667')).toBe(16_667n);
    expect(() => formatUsd(-1)).toThrow(SpendConfigError);
    expect(() => formatUsd(1.5)).toThrow(SpendConfigError);
    expect(() => formatUsd(2 ** 60)).toThrow(SpendConfigError);
  });

  it('parses decimal USD strings into exact nanodollars', () => {
    expect(parseDecimalUsdStringToNanos('0.0033')).toBe(3_300_000n);
    expect(parseDecimalUsdStringToNanos('0')).toBe(0n);
    expect(parseDecimalUsdStringToNanos('3.0000000000')).toBe(3_000_000_000n);
    expect(parseDecimalUsdStringToNanos('0.5')).toBe(500_000_000n);
    expect(parseDecimalUsdStringToNanos('0.0006200000')).toBe(620_000n);
    for (const invalid of ['', '  ', 'abc', 'NaN', 'Infinity', '-1']) {
      expect(() => parseDecimalUsdStringToNanos(invalid)).toThrow(SpendConfigError);
    }
  });

  it('rounds half-up and rejects invalid division inputs', () => {
    expect(roundHalfUpDivide(1n, 2n)).toBe(1n);
    expect(() => roundHalfUpDivide(-1n, 2n)).toThrow(SpendConfigError);
    expect(() => roundHalfUpDivide(1n, 0n)).toThrow(SpendConfigError);
    expect(() => roundHalfUpDivide(1n, -1n)).toThrow(SpendConfigError);
  });

  it('calculates service costs with integer arithmetic', () => {
    expect(calculatePerUnitCostNanos(1000, '0.0000004')).toBe(400_000);
    expect(calculatePerUnitCostNanos(1000, '0.000005')).toBe(5_000_000);
    expect(calculatePerUnitCostNanos(1, '0.0000002')).toBe(200);
    expect(calculateGbSecondCostNanos(1000, 512, '0.0000166667')).toBe(8334);
    expect(calculateEgressCostNanos(1_073_741_824, '0.085')).toBe(85_000_000);
    expect(calculateEgressCostNanos(100, '0.085')).toBe(8);
    expect(calculatePerMillionRateCostNanos(1_000_000, '3.3')).toBe(3_300_000_000);
    expect(calculatePerMillionRateCostNanos(999, '0.0825')).toBe(82_418);
    expect(() => toSafeNumberNanos(2n ** 63n)).toThrow(SpendConfigError);
  });

  it('rejects invalid counts with a value error, not a configuration error', () => {
    for (const call of [
      () => calculatePerUnitCostNanos(-1, '1'),
      () => calculatePerMillionRateCostNanos(1.5, '1'),
      () => calculateGbSecondCostNanos(1, -1, '1'),
      () => calculateEgressCostNanos(-1, '1'),
    ]) {
      expect(call).toThrow(SpendValueError);
      expect(call).not.toThrow(SpendConfigError);
    }
  });

  it('applies recovery factor with exact BigInt half-up arithmetic and computes billing summaries', () => {
    expect(DEFAULT_SPEND_RECOVERY_FACTOR).toBe('1.25');
    expect(validateRecoveryFactor('01.25')).toBe('1.25');
    expect(validateRecoveryFactor('1.250')).toBe('1.25');
    expect(validateRecoveryFactor('01.250')).toBe('1.25');
    expect(validateRecoveryFactor('1.0')).toBe('1');
    expect(validateRecoveryFactor('1')).toBe('1');
    expect(applyRecoveryFactorNanos(0, '1.25')).toBe(0);
    expect(applyRecoveryFactorNanos(1, '1.5')).toBe(2);
    expect(applyRecoveryFactorNanos(2, '1.25')).toBe(3);
    expect(applyRecoveryFactorNanos(420_000, '1.25')).toBe(525_000);
    expect(applyRecoveryFactorNanos(1_000_000_000, '1.0')).toBe(1_000_000_000);

    // Client/server parity vectors (must match src/utils/spendFormat.test.ts)
    const parityCases: Array<[number, string, number]> = [
      [0, '1.25', 0],
      [1, '1.5', 2],
      [2, '1.25', 3],
      [3, '1.125', 3],
      [420_000, '1.25', 525_000],
      [1_000_000_000, '1.0', 1_000_000_000],
      [1_000_000_000, '1.125', 1_125_000_000],
    ];
    for (const [raw, factor, expected] of parityCases) {
      expect(applyRecoveryFactorNanos(raw, factor)).toBe(expected);
    }

    expect(calculateSpendBillingSummary(420_000, '1.25')).toEqual({
      recoveryFactor: '1.25',
      rawTotalCostNanos: 420_000,
      rawTotalCostUsd: '0.000420000',
      bufferCostNanos: 105_000,
      bufferCostUsd: '0.000105000',
      billedTotalCostNanos: 525_000,
      billedTotalCostUsd: '0.000525000',
    });

    expect(() => applyRecoveryFactorNanos(-1, '1.25')).toThrow(SpendValueError);
    expect(() => applyRecoveryFactorNanos(1.5, '1.25')).toThrow(SpendValueError);
    expect(() => applyRecoveryFactorNanos(Number.MAX_SAFE_INTEGER, '1.25')).toThrow(SpendConfigError);

    for (const invalidFactor of ['', '   ', 'abc', '-1', '0', '0.99', '0.9999999999', '1.1234567890']) {
      expect(() => validateRecoveryFactor(invalidFactor)).toThrow(SpendConfigError);
    }
  });

  it('loads default global service list rates from a clean environment', async () => {
    const saved = { ...process.env };
    try {
      const cleanEnv: NodeJS.ProcessEnv = { ...saved };
      for (const name of GLOBAL_RATE_ENV_NAMES) delete cleanEnv[name];
      delete cleanEnv.SPEND_RECOVERY_FACTOR;
      process.env = cleanEnv;
      vi.resetModules();
      const configured = await import('./spendMath.js');
      expect(configured.loadGlobalServicePricingConfig()).toEqual({
        googlePlacesCostNanos: 35_000_000,
        braveSearchCostNanos: 5_000_000,
        lambdaMemoryMb: 512,
        lambdaGbSecondCostNanos: 16_667,
        lambdaRequestCostNanos: 200,
        s3GetOrHeadCostNanos: 400,
        s3PutOrListCostNanos: 5_000,
        s3DeleteCostNanos: 0,
        cloudFrontRequestCostNanos: 1_000,
        cloudFrontEgressPerGiBCostNanos: 85_000_000,
        recoveryFactor: '1.25',
      });
    } finally {
      process.env = saved;
      vi.resetModules();
    }
  });

  it('validates every configurable environment rate and SPEND_RECOVERY_FACTOR', async () => {
    const saved = { ...process.env };
    try {
      for (const name of GLOBAL_RATE_ENV_NAMES) for (const invalid of ['abc', '', '-1']) {
        process.env = { ...saved, [name]: invalid };
        vi.resetModules();
        await expect(import('./spendMath.js')).rejects.toThrow(new RegExp(name));
      }
      for (const invalidFactor of ['', '   ', 'abc', '-1', '0', '0.99', '1.1234567890']) {
        process.env = { ...saved, SPEND_RECOVERY_FACTOR: invalidFactor };
        vi.resetModules();
        await expect(import('./spendMath.js')).rejects.toThrow(/SPEND_RECOVERY_FACTOR/);
      }
      process.env = {
        ...saved,
        GOOGLE_PLACES_COST_USD: '0.05',
        SPEND_RECOVERY_FACTOR: '1.4',
      };
      vi.resetModules();
      const configured = await import('./spendMath.js');
      expect(configured.GLOBAL_SERVICE_PRICING.googlePlacesCostNanos).toBe(50_000_000);
      expect(configured.GLOBAL_SERVICE_PRICING.recoveryFactor).toBe('1.4');
    } finally { process.env = saved; vi.resetModules(); }
  });
});
