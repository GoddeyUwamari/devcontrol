/**
 * How the DynamoDB cost-optimization descriptions word their modeled dollar figures
 * (placeholder-costs PR 2, items 8 P-1 and "DynamoDB on-demand descriptions").
 *
 * - Every figure is printed with the one shared cents formatter (formatSavingsCents,
 *   utils/formatSavingsCurrency.ts, the backend mirror of lib/utils.ts USD_CENTS). It rounds
 *   half away from zero on the decimal value, as a stored NUMERIC(10,2) and the finding card
 *   do: 0.365 -> "$0.37" (JS toFixed(2) gave "0.36"), 14.235 -> "$14.24".
 * - Never a negative figure ("$-3.20") and never "$0.00": a figure that rounds to zero is
 *   said in words, and a direction (on-demand lower / higher) is said in words with the
 *   absolute amount.
 */
import { formatSavingsCents } from '../utils/formatSavingsCurrency';

/** The cents text of an amount, rounded as the stored figure is ("$0.37"). */
export function centsText(amount: number): string {
  return formatSavingsCents(amount);
}

/** True when an amount prints as zero at cent precision (|x| < $0.005, either sign). */
export function roundsToZeroCents(amount: number): boolean {
  return centsText(Math.abs(amount)) === '$0.00';
}

/**
 * The gate reason when the absolute advantage is below the policy floor. Positive: the amount.
 * Zero at cents: "no modeled monthly advantage". Negative: on-demand would cost more, in words.
 */
export function modeledAdvantageBelowFloorReason(modeledCostDifference: number, floorUsd: number): string {
  if (roundsToZeroCents(modeledCostDifference)) {
    return `no modeled monthly advantage (the two modeled costs are within $0.01 of each other), below the $${floorUsd} DevControl policy floor`;
  }
  if (modeledCostDifference < 0) {
    return `on-demand is modeled to cost ${centsText(-modeledCostDifference)}/month more than provisioned, so there is no advantage (DevControl policy floor: $${floorUsd})`;
  }
  return `modeled monthly advantage ${centsText(modeledCostDifference)} is below the $${floorUsd} DevControl policy floor`;
}

/** The "Modeled on-demand cost" value: a figure, "under $0.01", or none when nothing was consumed. */
export function modeledOnDemandCostText(modeledOnDemandCost: number): string {
  if (!(modeledOnDemandCost > 0)) return 'none modeled: no request units consumed in the 30-day window';
  if (roundsToZeroCents(modeledOnDemandCost)) return 'under $0.01/month equivalent';
  return `${centsText(modeledOnDemandCost)}/month equivalent`;
}

/** The "Modeled cost difference" value, with its direction in words and no sign. */
export function modeledCostDifferenceText(modeledCostDifference: number, modeledPercentageDifference: number): string {
  if (roundsToZeroCents(modeledCostDifference)) return 'none (the two modeled costs are within $0.01 of each other)';
  const pct = `${Math.abs(modeledPercentageDifference).toFixed(1)}% of the modeled provisioned cost`;
  return modeledCostDifference > 0
    ? `on-demand lower by ${centsText(modeledCostDifference)}/month (${pct})`
    : `on-demand higher by ${centsText(-modeledCostDifference)}/month (${pct})`;
}
