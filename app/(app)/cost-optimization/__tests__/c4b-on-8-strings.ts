/**
 * The locked strings as they are shown: c4b-on-8-locked-strings.json, extracted from the two locked files and never
 * edited, with the founder's two later rulings (Jan 1 2027) applied: US spelling (on8-5), and the two sentences for
 * a run with both reasons (on8-4).
 */
import json from './c4b-on-8-locked-strings.json'

const us = JSON.parse(JSON.stringify(json).replace(/\banalys(e|ing)\b/g, 'analyz$1')) as typeof json
const REST = " DevControl's other checks found nothing to act on. DevControl runs the checks again on a schedule and lists anything new here."

const locked: typeof json = {
  ...us,
  mock: {
    ...us.mock,
    'norec-summary': [
      "3 instances don't have an AWS Compute Optimizer recommendation. 2 of them are too new for AWS to analyze.",
      "2 instances don't have an AWS Compute Optimizer recommendation. 1 of them is too new for AWS to analyze.",
    ],
    'empty-body': [
      `3 instances don't have an AWS Compute Optimizer recommendation: 2 are too new for AWS to analyze (it needs about 30 hours of metrics), and AWS has no recommendation for 1 other.${REST}`,
      `4 instances don't have an AWS Compute Optimizer recommendation: 1 is too new for AWS to analyze (it needs about 30 hours of metrics), and AWS has no recommendation for 3 others.${REST}`,
    ],
  },
}
export default locked
