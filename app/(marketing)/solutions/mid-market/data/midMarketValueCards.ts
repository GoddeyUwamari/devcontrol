import {
  Users,
  Shield,
  BarChart3,
  GitBranch,
  Layers,
  Bell,
} from 'lucide-react';

export const midMarketValueCards = [
  {
    icon: Users,
    title: 'Multi-Team Management',
    description:
      'Organize resources by team with role-based access control. Each team sees what they own without stepping on others.',
  },
  {
    icon: Shield,
    title: 'Compliance Automation',
    description:
      'Continuous scanning against CIS, PCI-DSS, and NIST 800-53 via AWS Security Hub, plus SOC 2 readiness planning to help prepare for your independent audit.',
  },
  {
    icon: BarChart3,
    title: 'Cost Attribution',
    description:
      'Track cloud spend by team, project, or environment.',
  },
  {
    icon: GitBranch,
    title: 'Change Intelligence',
    description:
      'Correlate deployments with incidents. See exactly what changed and who changed it when issues arise.',
  },
  {
    icon: Layers,
    title: 'Service Catalog',
    description:
      'Maintain a living inventory of all services, their owners, dependencies, and documentation in one place.',
  },
  {
    icon: Bell,
    title: 'Alerting (coming soon)',
    description:
      'Slack, PagerDuty and email alerts are coming soon; DevControl does not send them today.',
  },
];
