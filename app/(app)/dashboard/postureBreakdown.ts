/**
 * The Infrastructure posture tile's breakdown row labels (dashboard launch
 * fixes items 1 and 2; founder rulings Dec 3). The values beside them are the
 * backend's scores, unchanged; no weights (Q1a: as live).
 *
 * - Cost: "Cost · anomaly detection on" only when the live detector is checking
 *   the connected account (component.anomalyDetection 'on', which the backend
 *   never reports below the plan: 'not_on_plan' is checked first and reads
 *   "Cost · anomaly detection not on your plan"); otherwise the
 *   component's own limitation sentences in short form, as before
 *   (lib/infrastructure-posture.ts costLimitationCaptions, plus the detector's
 *   other states, kept here so no other page's wording changes).
 * - Alert coverage: its scope and count from the component's `measured`
 *   numbers: "Alert coverage · EC2 alarms, 1 of 1 resource". The 100 stays.
 * Only with a score; without one, the plain label.
 */
import type { SystemIntelligenceResult } from '@/lib/services/system-intelligence.service'
import { costLimitationCaptions } from '@/lib/infrastructure-posture'
import { alertCoverageScope } from './scanCoverage'

type Components = SystemIntelligenceResult['components']
type Key = keyof Components

export const ANOMALY_DETECTION_ON = 'anomaly detection on'

/** The cost reason's detector sentences (backend ANOMALY_LIMITATION) the shared captions don't know, in short form. */
const DETECTOR_CAPTIONS: Array<[sentence: string, caption: string]> = [
  ["Anomaly checks haven't run yet.", "anomaly checks haven't run yet"],
  ['Anomaly checks are collecting history.', 'anomaly checks collecting history'],
  ["Anomaly check status couldn't be read.", 'anomaly check status unavailable'],
  // Below the plan (the API's 402 rule): item 3's wording, as the Anomalies row's "Not on your plan"; no upsell.
  ['Anomaly detection is not on your plan.', 'anomaly detection not on your plan'],
]

const LABEL: Record<Key, string> = { cost: 'Cost', security: 'Security', observability: 'Alert coverage' }

export function postureBreakdownLabel(key: Key, components: Components): string {
  const component = components[key]
  if (component.score === null || component.score === undefined || !component.ready) return LABEL[key]
  if (key === 'cost') {
    const cost = components.cost
    const sentences = (cost.reason ?? '').split(/(?<=\.)\s+/)
    const captions = [
      ...(cost.anomalyDetection === 'on' ? [ANOMALY_DETECTION_ON] : []),
      ...costLimitationCaptions(cost.reason),
      ...DETECTOR_CAPTIONS.filter(([sentence]) => sentences.includes(sentence)).map(([, caption]) => caption),
    ]
    return [LABEL.cost, ...captions].join(' · ')
  }
  if (key === 'observability') {
    const m = components.observability.measured
    if (!m) return LABEL.observability
    return `${LABEL.observability} · ${alertCoverageScope(m)}, ${m.covered} of ${m.inScope} ${m.inScope === 1 ? 'resource' : 'resources'}`
  }
  return LABEL[key]
}
