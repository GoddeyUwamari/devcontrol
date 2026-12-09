/**
 * EKS health truth UI, board 0 row 22 (decided by the founder Dec 8): the legacy Resource Checks table's EKS
 * description is the backend's ("EKS cluster", or "EKS · Kubernetes {major.minor}" when a version is known),
 * shown as sent; "unknown version" never appears. Fixtures only.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ServiceHealthTable } from '../ServiceHealthTable'
import { mapServiceRow } from '@/lib/resource-checks'

describe('board 0 row 22: ServiceHealthTable description (the backend\'s, shown as sent)', () => {
  it('"EKS cluster" without a version, "EKS · Kubernetes {major.minor}" with one; never "unknown version"', () => {
    const raw = (name: string, description: string) => ({ resourceId: name, name, description, resourceType: 'eks', status: 'healthy', uptime: null, responseTimeMs: null, errorRate: null, critical: false, monitored: true })
    render(<ServiceHealthTable services={[raw('staging-new', 'EKS cluster'), raw('prod-api', 'EKS · Kubernetes 1.31')].map(mapServiceRow)} rangeLabel="1h" />)
    expect(screen.getByText('EKS cluster')).toBeInTheDocument()
    expect(screen.getByText('EKS · Kubernetes 1.31')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/unknown version/i)
  })
})
