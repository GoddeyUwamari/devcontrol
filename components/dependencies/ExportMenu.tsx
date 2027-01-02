'use client';

import { useState } from 'react';
import { FileText, Image as ImageIcon, FileSpreadsheet } from 'lucide-react';
import { toast } from 'sonner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { exportDependenciesToCSV } from '@/lib/export/csv-export';
import { exportGraphToPNG } from '@/lib/export/graph-export';
import { exportDependencyReport } from '@/lib/export/pdf-export';
import type { DependencyExportData, ExportStats } from '@/types/export';
import type { CircularDependency, ServiceDependency } from '@/lib/types';
import { logError } from '@/lib/safe-log';
import { DotsIcon, Icon } from './icons';
import { buttonClass, ICON_BUTTON } from './ui';

interface ExportMenuProps {
  /** The rows on screen, in their order: all of them with no search or filter on. */
  dependencies: ServiceDependency[];
  /** Every recorded dependency. */
  total: number;
  /** Null while the loop check is running or failed. */
  cycles: CircularDependency[] | null;
  /** The loop the page shows. */
  loopPath: string | null;
  graphRef: React.RefObject<HTMLDivElement | null>;
  /** A graph is on screen: the PNG and the PDF's picture are of it. */
  hasGraph: boolean;
  /** On a phone the title row's ⋯ menu holds Export and Refresh. */
  phone?: { onRefresh: () => void; isRefreshing: boolean };
}

/**
 * The export rows and counts, from the recorded dependencies and the loop
 * check only. `total` is every recorded dependency.
 */
export function prepareDependencyExport(
  dependencies: ServiceDependency[],
  cycles: CircularDependency[] | null,
  now: Date = new Date(),
  total: number = dependencies.length
): { exportData: DependencyExportData[]; stats: ExportStats } {
  const exportData: DependencyExportData[] = dependencies.map((dep) => ({
    serviceName: dep.sourceServiceName || dep.sourceServiceId,
    dependsOn: dep.targetServiceName || dep.targetServiceId,
    dependencyType: dep.dependencyType,
    isCritical: dep.isCritical,
    description: dep.description ?? '',
  }));

  const uniqueServices = new Set<string>();
  dependencies.forEach((dep) => {
    uniqueServices.add(dep.sourceServiceId);
    uniqueServices.add(dep.targetServiceId);
  });

  const stats: ExportStats = {
    totalServices: uniqueServices.size,
    totalDependencies: dependencies.length,
    ...(total !== dependencies.length && { outOf: total }),
    criticalDependencies: dependencies.filter((dep) => dep.isCritical).length,
    circularDependencyFound: cycles === null ? null : cycles.length > 0,
    exportDate: now.toISOString(),
  };

  return { exportData, stats };
}

export function ExportMenu({ dependencies, total, cycles, loopPath, graphRef, hasGraph, phone }: ExportMenuProps) {
  const [isExporting, setIsExporting] = useState(false);

  const run = async (name: string, done: string, failed: string, write: () => Promise<void>) => {
    setIsExporting(true);
    try {
      await write();
      toast.success(done);
    } catch (error) {
      logError(`${name} export error`, error);
      toast.error(failed);
    } finally {
      setIsExporting(false);
    }
  };

  const exportCsv = () => run('CSV', 'Dependencies exported as CSV', 'CSV export failed. Please try again.', () => {
    const { exportData, stats } = prepareDependencyExport(dependencies, cycles, new Date(), total);
    return exportDependenciesToCSV(exportData, stats);
  });

  const exportPng = () => run('PNG', 'Graph exported as PNG', 'Graph export failed. Please try again.', async () => {
    if (!graphRef.current) throw new Error('The graph is not on screen');
    await exportGraphToPNG(graphRef.current);
  });

  const exportPdf = () => run('PDF', 'Report exported as PDF', 'Report export failed. Please try again.', () => {
    const { exportData, stats } = prepareDependencyExport(dependencies, cycles, new Date(), total);
    return exportDependencyReport(exportData, stats, hasGraph ? graphRef.current : null, loopPath);
  });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {phone ? (
          <button type="button" aria-label="Export and refresh" className={ICON_BUTTON}><DotsIcon /></button>
        ) : (
          <button type="button" disabled={isExporting} className={buttonClass()}>
            <Icon name="download" />{isExporting ? 'Exporting...' : 'Export'}<Icon name="chevron" size={14} />
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {phone && (
          <>
            <DropdownMenuItem onSelect={phone.onRefresh} disabled={phone.isRefreshing} className="min-h-11">
              <Icon name="refresh" />
              <span className="font-medium">{phone.isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem onSelect={exportCsv} disabled={isExporting}>
          <FileSpreadsheet className="size-4" />
          <ExportItem title="Export as CSV" note="Download dependency data" />
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={exportPng} disabled={!hasGraph || isExporting}>
          <ImageIcon className="size-4" />
          <ExportItem title="Export Graph as PNG" note={hasGraph ? 'Save visualization' : 'View graph tab first'} />
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={exportPdf} disabled={isExporting}>
          <FileText className="size-4" />
          <ExportItem title="Export Report as PDF" note="Counts, graph, dependency table and cycles" />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ExportItem = ({ title, note }: { title: string; note: string }) => (
  <span className="flex flex-col">
    <span className="font-medium">{title}</span>
    <span className="text-meta text-ink-muted">{note}</span>
  </span>
);
