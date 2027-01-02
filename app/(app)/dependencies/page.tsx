'use client'

import { Suspense } from 'react'
import { DependenciesView, useLinkOfOneWorkspace } from '@/components/dependencies/DependenciesView'
import { useSessionOrganizationId } from '@/lib/hooks/use-dependencies'

export default function DependenciesPage() {
  const organizationId = useSessionOrganizationId()
  useLinkOfOneWorkspace(organizationId)
  // useSearchParams needs the Suspense. A new organization gets fresh page
  // state: no selection, dialog or message carries over from the previous one.
  return (
    <Suspense fallback={null}>
      <DependenciesView key={organizationId ?? 'none'} organizationId={organizationId} />
    </Suspense>
  )
}
