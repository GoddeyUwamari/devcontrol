/**
 * The resource types each plan includes, moved here unchanged from
 * services/awsResourceDiscovery.ts by multi-region PR-6a (that module still exports this
 * same object). Discovery lists only these types for an organization's effective plan; the
 * plan count (repositories/plan-count.repository.ts) reads them to tell which rows are not
 * on the plan or are held back by a billing hold.
 */
import type { SubscriptionTier } from '../middleware/subscription.middleware';
import type { ResourceType } from '../types/aws-resources.types';

/** Resource types allowed by subscription tier. */
export const TIER_RESOURCE_TYPES: Record<SubscriptionTier, ResourceType[]> = {
  free: ['ec2', 'ebs', 'rds', 's3'], // 4 types - Core compute (+ its attached storage), database, storage
  starter: [
    'ec2',           // Compute instances
    'ebs',           // Block storage volumes
    'rds',           // Relational databases
    's3',            // Object storage
    'lambda',        // Serverless functions
    'ecs',           // Container orchestration
    'vpc',           // Virtual networks
    'load-balancer', // Load balancers
    'eks',           // Kubernetes clusters
    'dynamodb',      // NoSQL tables
    'cloudfront',    // CDN distributions
    'api-gateway',   // API Gateway REST APIs
    'elasticache',   // In-memory cache clusters
    'aurora',        // Aurora DB clusters
    'sqs',           // SQS queues
    'sns',           // SNS topics
  ], // 16 types
  pro: [
    'ec2', 'ebs', 'rds', 's3', 'lambda', 'ecs', 'vpc', 'load-balancer',
    'eks', 'dynamodb', 'cloudfront', 'api-gateway', 'elasticache', 'aurora', 'sqs', 'sns',
  ], // All 16 types
  enterprise: [
    'ec2', 'ebs', 'rds', 's3', 'lambda', 'ecs', 'vpc', 'load-balancer',
    'eks', 'dynamodb', 'cloudfront', 'api-gateway', 'elasticache', 'aurora', 'sqs', 'sns',
  ], // All 16 types
};
