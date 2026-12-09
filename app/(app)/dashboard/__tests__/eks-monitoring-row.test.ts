/**
 * EKS health truth UI, Dashboard → Across DevControl → Monitoring row (board 0 rows 17-20, board 4/5 cases A-C).
 * Built with backend fix round 5's explicit Dashboard counts (founder ruling Dec 8): never from the 25-row page.
 * Until then the exact locked strings are recorded here as pending, so they can't be lost or reworded.
 */
import { describe, it } from 'vitest'

describe('Monitoring row: EKS cases (waiting for backend fix round 5)', () => {
  it.todo('case A: "7 resources monitored · EC2 (2): status checks passing · EKS (4): 1 no issues detected, 3 issue detected · 1 undetermined · 1 being created · 2 deleted · 2 EKS clusters in other regions not counted", chip "3 need attention" (danger)')
  it.todo('case B: "3 resources monitored · EC2 (2): status checks passing · EKS: no issues detected · 1 EKS cluster in another region not counted", chip "0 need attention" (success)')
  // Founder answer (Dec 8): state first, " · " separators; "deleted" = being deleted + deleted (row 17).
  it.todo('case C: "No active clusters to check · 1 EKS cluster being created · 1 deleted", no chip')
})
