import {
  Search,
  TrendingDown,
  PieChart,
  Bell,
  Calculator,
  Trash2,
} from 'lucide-react';

export const costFeatures = [
  {
    icon: Search,
    title: 'Unused Resource Detection',
    description:
      'Automatically identify idle EC2 instances, unattached EBS volumes, unused Elastic IPs, and orphaned snapshots costing you money.',
  },
  {
    icon: TrendingDown,
    title: 'Rightsizing Recommendations (coming soon)',
    description:
      'AI-powered analysis of CPU, memory, and network utilization to recommend optimal instance types and sizes.',
  },
  {
    icon: Calculator,
    title: 'Reserved Instance Advisor',
    description:
      'Analyze your usage patterns and get recommendations for Reserved Instances and Savings Plans that maximize discounts.',
  },
  {
    icon: PieChart,
    title: 'Cost Allocation',
    description:
      'Track spending by team, project, environment, or any custom dimension. Automatic tag enforcement and gap detection.',
  },
  {
    icon: Bell,
    title: 'Cost Forecasting',
    description:
      'See a projection of next month\'s AWS spend, based on your recent daily costs.',
  },
  {
    icon: Trash2,
    title: 'Waste Elimination',
    description:
      'Finds unused resources and gives you the steps to clean them up. Applying fixes from DevControl is coming later and will need your explicit approval and a separate permission.',
  },
];
