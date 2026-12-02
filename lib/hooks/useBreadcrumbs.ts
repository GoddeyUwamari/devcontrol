/**
 * useBreadcrumbs Hook
 * Auto-generates breadcrumbs from current route path
 */

'use client';

import { usePathname } from 'next/navigation';
import { useMemo } from 'react';
import { BreadcrumbItem } from '@/components/ui/breadcrumb';

// Map of route segments to readable labels
const routeLabels: Record<string, string> = {
  dashboard: 'Dashboard',
  services: 'Services',
  deployments: 'Deployments',
  dependencies: 'Dependencies',
  infrastructure: 'Infrastructure',
  'aws-resources': 'AWS Resources',
  teams: 'Teams',
  monitoring: 'Monitoring',
  'dora-metrics': 'Engineering Intelligence',
  'connect-aws': 'Connect AWS',
  'recommendations': 'Recommendations',
  'tenants': 'Tenants',
  'status': 'Status',
  settings: 'Settings',
  billing: 'Billing',
  integrations: 'Integrations',
  github: 'GitHub',
  profile: 'Profile',
  organization: 'Organization',
  pricing: 'Pricing',
  'audit-logs': 'Audit Logs',
  'security':   'Security Overview',
  'anomalies':  'Anomalies',
  'compliance': 'Compliance',
  'frameworks': 'Compliance',
  enterprise: 'Enterprise',
  alerts: 'Alerts',
  'cost-recommendations': 'Cost Recommendations',
  aws: 'AWS',
  platform: 'Platform',
  admin: 'Observability',
  observability: 'Observability',
  'alert-history': 'Alert History',
  slos: 'SLO Dashboard',
  users: 'Users',
  api: 'API',
  docs: 'Documentation',
  help: 'Help',
  support: 'Support',
  new: 'Add Resource',
  developers: 'Developers',
  'costs': 'Cost Overview',
  'cost-optimization': 'Optimization',
  'controls': 'Optimization Controls',
  'forecast': 'Forecast',
  'invoices': 'Invoices',
  'ai-reports': 'AI Reports',
};

export const parentPaths: Record<string, { label: string; href?: string }[]> = {
  '/deployments':      [{ label: 'Services', href: '/services' }],
  '/dependencies':     [{ label: 'Services', href: '/services' }],
  '/services/new':     [],
  '/recommendations':  [{ label: 'Infrastructure', href: '/infrastructure' }],
  '/tenants':          [{ label: 'Infrastructure', href: '/infrastructure' }],
  '/infrastructure/new':             [],
  '/status':           [{ label: 'Observability' }], // no standalone /observability page — non-clickable
  '/app/dora-metrics': [{ label: 'DevOps' }], // no standalone /devops page — non-clickable
  '/dora-metrics':     [{ label: 'DevOps' }],
  '/connect-aws':      [],
  '/teams':            [{ label: 'DevOps' }],
  '/enterprise':       [{ label: 'DevOps' }],
  '/developers':       [{ label: 'DevOps' }],
  '/remediation':      [{ label: 'DevOps' }], // no standalone /devops page — non-clickable
  '/cost-optimization': [{ label: 'Costs', href: '/costs' }],
  '/forecast':          [{ label: 'Costs', href: '/costs' }],
  '/invoices':          [{ label: 'Costs', href: '/costs' }],
  '/ai-reports':        [{ label: 'Costs', href: '/costs' }],
  '/anomalies':         [{ label: 'Costs', href: '/costs' }],
  '/anomalies/rules':   [{ label: 'Costs', href: '/costs' }],
  '/monitoring':      [{ label: 'Observability', href: '/monitoring' }],
  '/monitoring/slos': [{ label: 'Observability', href: '/monitoring' }],
  '/compliance/frameworks':      [{ label: 'Security', href: '/security' }],
  '/compliance/frameworks/soc2': [{ label: 'Security', href: '/security' }],
  '/audit-logs':                 [{ label: 'Security', href: '/security' }],
};

/**
 * Real path segments that must remain part of currentPath's href reconstruction
 * (so a link built from a later segment, e.g. 'frameworks', still points at the real
 * URL '/compliance/frameworks') but that must never become their own visible
 * breadcrumb entry -- 'compliance' is folded into the 'Compliance' label already
 * carried by its child segment ('frameworks'), not shown a second time on its own.
 *
 * This must never be used to filter the segments array itself (that was the bug: once
 * 'compliance' is removed from the array, currentPath is rebuilt from 'frameworks'
 * alone and produces '/frameworks' instead of '/compliance/frameworks').
 */
const HIDDEN_FROM_BREADCRUMB_DISPLAY = new Set(['compliance']);

/**
 * Hook to generate breadcrumbs from current pathname
 * @param customLabels - Optional override labels for dynamic segments (e.g., IDs)
 * @returns Array of breadcrumb items
 */
export function useBreadcrumbs(
  customLabels?: Record<string, string>
): BreadcrumbItem[] {
  const pathname = usePathname();

  return useMemo(() => {
    // Every real path segment, unfiltered ('app' is defensive-only -- Next.js route
    // groups like (app) never appear in a real pathname). currentPath is always built
    // from THIS array, never from a shortened one, so a segment hidden from display
    // (see HIDDEN_FROM_BREADCRUMB_DISPLAY) still contributes to the real URL of every
    // segment that follows it.
    const segments = pathname.split('/').filter((s) => Boolean(s) && s !== 'app');

    // If we're on root or login, don't show breadcrumbs
    if (segments.length === 0 || segments[0] === 'login') {
      return [];
    }

    // Always start with Dashboard (home)
    const breadcrumbs: BreadcrumbItem[] = [
      {
        label: 'Dashboard',
        href: '/dashboard',
      },
    ]

    const parents = parentPaths[pathname] ?? [];
    parents.forEach((parent) => {
      breadcrumbs.push({
        label: parent.label,
        href: parent.href,
      });
    });

    // Build breadcrumbs from path segments
    let currentPath = '';
    segments.forEach((segment, index) => {
      currentPath += `/${segment}`;

      // Skip the first segment if it's just 'dashboard'
      if (segment === 'dashboard' && index === 0) {
        // Update the dashboard breadcrumb to be current if we're on /dashboard
        if (segments.length === 1) {
          breadcrumbs[0].current = true;
          breadcrumbs[0].href = undefined;
        }
        return;
      }

      // currentPath already includes this segment (see above) so hrefs built from
      // later segments stay correct -- it just never gets a visible crumb of its own.
      if (HIDDEN_FROM_BREADCRUMB_DISPLAY.has(segment)) {
        return;
      }

      // Check if segment is a UUID or numeric ID
      const isUUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        segment
      );
      const isNumericId = /^\d+$/.test(segment);
      const isId = isUUID || isNumericId;

      let label: string;
      if (isId && customLabels?.[segment]) {
        // Use custom label if provided (e.g., service name instead of ID)
        label = customLabels[segment];
      } else if (isId) {
        // Show shortened ID for UUIDs, or full numeric ID
        label = isUUID ? `${segment.slice(0, 8)}...` : `#${segment}`;
      } else {
        // Use route label map or format segment
        label = routeLabels[segment] || formatSegment(segment);
      }

      // Last segment is current page (no link)
      const isLast = index === segments.length - 1;

      breadcrumbs.push({
        label,
        href: isLast ? undefined : currentPath,
        current: isLast,
      });
    });

    return breadcrumbs;
  }, [pathname, customLabels]);
}

/**
 * Format segment: 'aws-resources' -> 'AWS Resources'
 */
function formatSegment(segment: string): string {
  return segment
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
