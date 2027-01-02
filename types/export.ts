/** One recorded dependency, as exported: only fields service_dependencies holds. */
export interface DependencyExportData {
  serviceName: string;
  dependsOn: string;
  dependencyType: string;
  isCritical: boolean;
  description: string;
}

export interface ExportStats {
  /** Distinct services named in the exported dependencies. */
  totalServices: number;
  totalDependencies: number;
  /** Every recorded dependency, when a search or filter left some of them out of this file. */
  outOf?: number;
  /** Dependencies marked critical. */
  criticalDependencies: number;
  /**
   * Whether a circular dependency was found; null when cycle detection failed
   * or has not loaded. Not a count: detection does not list every cycle.
   */
  circularDependencyFound: boolean | null;
  exportDate: string;
}
