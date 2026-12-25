import { Request, Response } from 'express';
import { AWSResourcesRepository } from '../repositories/awsResources.repository';
import { InfrastructureRepository } from '../repositories/infrastructure.repository';
import { CreateInfrastructureRequest, InfrastructureFilters, ApiResponse } from '../types';
import awsCostService from '../services/aws-cost.service';
import { COST_CURRENCY_NOT_SHOWN_TEXT, CURRENCY_NOT_USD } from '../services/cost-currency';
import { pool } from '../config/database';
import { withConnectionFence, isConnectionChanged } from '../services/aws-connection-fence';
import { AwsAccountNotConnectedError } from '../repositories/aws-accounts.repository';
import { AWS_NOT_CONNECTED_CODE, AWS_NOT_CONNECTED_MESSAGE } from '../services/aws-connection-messages';
import { infrastructureStatusFor } from '../utils/infrastructureRow';
import { inventoryCostOfResourceRow } from '../services/inventory-cost';
import { awsErrorForLog } from '../utils/aws-error-log';

const repository = new InfrastructureRepository();
const awsRepository = new AWSResourcesRepository(pool);

export class InfrastructureController {
  async getAll(req: Request, res: Response): Promise<void> {
    try {
      const organizationId = (req as any).user?.organizationId;

      if (organizationId) {
        const filters: any = {};
        if (req.query.resource_type) {
          filters.resource_type = req.query.resource_type as string;
        }
        if (req.query.status) {
          filters.status = req.query.status as string;
        }

        const result = await awsRepository.findAll(organizationId, filters);
        const now = new Date();

        const mapped = result.resources.map((r: any) => ({
          id: r.id,
          serviceId: r.id,
          serviceName:
            r.resource_name ||
            r.resourceName ||
            r.resource_id ||
            r.resourceId ||
            r.resource_type ||
            'Unknown',
          resourceType:
            r.resource_type ||
            r.resourceType ||
            'unknown',
          awsId:
            r.resource_id ||
            r.resourceId ||
            r.resource_arn ||
            r.resourceArn ||
            '—',
          awsRegion:
            r.region ||
            r.aws_region ||
            r.awsRegion ||
            '—',
          // null when there is no lifecycle state to show: the resource type has none
          // (S3, SNS, VPC -- stored as 'not_applicable') or it was not read ('unknown').
          // Those used to be shown as 'running' and 'pending' respectively. An EBS
          // volume reports its own state ('available' / 'in-use'), never 'running'.
          status: infrastructureStatusFor(r.resource_type || r.resourceType || '', r.status || r.resource_status),
          // The shared pricing rule's result (placeholder-costs PR 2): a priced figure with its
          // basis, or "No price" / "Not running" / "No direct charge" / "No billable usage
          // recorded". The stored figure (often a flat placeholder) never leaves the API.
          cost: inventoryCostOfResourceRow(r, now),
          metadata: r.metadata,
          createdAt: r.created_at || new Date().toISOString(),
          updatedAt: r.updated_at || new Date().toISOString(),
        }));

        res.json({ success: true, data: mapped });
        return;
      }

      // Fallback to original repository for unauthenticated or legacy
      const infraFilters: InfrastructureFilters = {
        service_id: req.query.service_id as string,
        resource_type: req.query.resource_type as string,
        status: req.query.status as string,
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
        offset: req.query.offset ? parseInt(req.query.offset as string) : undefined,
      };

      const resources = await repository.findAll(infraFilters);

      res.json({ success: true, data: resources });
    } catch (error) {
      console.error('Error fetching infrastructure:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch infrastructure resources',
      });
    }
  }

  async getById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const organizationId = (req as any).user?.organizationId;
      const resource = await repository.findById(id, organizationId);

      if (!resource) {
        const response: ApiResponse = {
          success: false,
          error: 'Infrastructure resource not found',
        };
        res.status(404).json(response);
        return;
      }

      const response: ApiResponse = {
        success: true,
        data: resource,
      };

      res.json(response);
    } catch (error) {
      console.error('Error fetching infrastructure resource:', error);
      const response: ApiResponse = {
        success: false,
        error: 'Failed to fetch infrastructure resource',
      };
      res.status(500).json(response);
    }
  }

  async create(req: Request, res: Response): Promise<void> {
    try {
      const resourceData: CreateInfrastructureRequest = req.body;

      // Validate required fields
      if (!resourceData.service_id || !resourceData.resource_type ||
          !resourceData.aws_id || !resourceData.aws_region ||
          !resourceData.status || resourceData.cost_per_month === undefined) {
        const response: ApiResponse = {
          success: false,
          error: 'Missing required fields: service_id, resource_type, aws_id, aws_region, status, cost_per_month',
        };
        res.status(400).json(response);
        return;
      }

      const organizationId = (req as any).user?.organizationId;
      const resource = await repository.create(resourceData, organizationId);

      if (!resource) {
        // Same answer whether the service doesn't exist or belongs to
        // another organization.
        const response: ApiResponse = {
          success: false,
          error: 'Service not found',
        };
        res.status(404).json(response);
        return;
      }

      const response: ApiResponse = {
        success: true,
        data: resource,
        message: 'Infrastructure resource created successfully',
      };

      res.status(201).json(response);
    } catch (error) {
      console.error('Error creating infrastructure resource:', error);
      const response: ApiResponse = {
        success: false,
        error: 'Failed to create infrastructure resource',
      };
      res.status(500).json(response);
    }
  }

  async delete(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const organizationId = (req as any).user?.organizationId;
      const deleted = await repository.delete(id, organizationId);

      if (!deleted) {
        const response: ApiResponse = {
          success: false,
          error: 'Infrastructure resource not found',
        };
        res.status(404).json(response);
        return;
      }

      const response: ApiResponse = {
        success: true,
        message: 'Infrastructure resource deleted successfully',
      };

      res.json(response);
    } catch (error) {
      console.error('Error deleting infrastructure resource:', error);
      const response: ApiResponse = {
        success: false,
        error: 'Failed to delete infrastructure resource',
      };
      res.status(500).json(response);
    }
  }

  async getCosts(req: Request, res: Response): Promise<void> {
    try {
      const organizationId = (req as any).user?.organizationId;
      const costBreakdown = await repository.getCostBreakdown(organizationId);

      const response: ApiResponse = {
        success: true,
        data: costBreakdown,
      };

      res.json(response);
    } catch (error) {
      console.error('Error fetching cost breakdown:', error);
      const response: ApiResponse = {
        success: false,
        error: 'Failed to fetch cost breakdown',
      };
      res.status(500).json(response);
    }
  }

  async syncAWS(req: Request, res: Response): Promise<void> {
    try {
      // The platform's AWS identity comes from the SDK's default credential
      // chain, so there are no key variables to check; only the region is
      // read from the environment.
      if (!process.env.AWS_REGION) {
        const response: ApiResponse = {
          success: false,
          error: 'AWS region not configured. Please set AWS_REGION in environment variables.',
        };
        res.status(400).json(response);
        return;
      }

      const organizationId = (req as any).user?.organizationId;

      // Fetch monthly costs from AWS Cost Explorer, with the identity of the
      // connection they belong to (the row whose credentials fetched them).
      let awsCosts;
      let connection: string;
      try {
        ({ costs: awsCosts, connection } = await awsCostService.fetchMonthlyCostsWithConnection(organizationId));
      } catch (error: any) {
        // No eligible AWS connection: nothing to sync, and nothing is written.
        if (error instanceof AwsAccountNotConnectedError) {
          res.status(409).json({ success: false, code: AWS_NOT_CONNECTED_CODE, error: AWS_NOT_CONNECTED_MESSAGE });
          return;
        }

        // Check if it's a Cost Explorer not enabled error
        if (error.message && error.message.includes('not enabled')) {
          const response: ApiResponse = {
            success: false,
            error: 'AWS Cost Explorer is not enabled. Please enable it in your AWS account.',
          };
          res.status(503).json(response);
          return;
        }

        // Generic AWS API error
        console.error('AWS API error:', awsErrorForLog(error));
        const response: ApiResponse = {
          success: false,
          error: `AWS API error: ${error.message || 'Unknown error'}`,
        };
        res.status(502).json(response);
        return;
      }

      // Currency truth (FD-7): amounts that are not all in USD are never stored or returned as dollars.
      if (awsCosts.currencyNotUsd) {
        res.status(422).json({ success: false, code: CURRENCY_NOT_USD, error: COST_CURRENCY_NOT_SHOWN_TEXT });
        return;
      }

      // Update or insert AWS cost total in database
      const awsId = 'cost-explorer-total';
      const resourceType = 'AWS_COST_TOTAL';
      const now = new Date();
      const metadata = JSON.stringify({
        last_synced_at: now.toISOString(),
        period: awsCosts.period,
        by_service: awsCosts.byService,
      });

      // The read and the write in ONE transaction fenced on that connection
      // (aws-connection-fence.ts): the row is written only while the connection
      // whose credentials fetched these costs is still the organization's
      // active one. A change refuses the write and nothing is stored.
      let resourcesSynced = 0;
      try {
        resourcesSynced = await withConnectionFence(pool, organizationId, connection, async (client) => {
          // Scoped to this org: otherwise one org's sync would overwrite another org's cost total row.
          const existingRecord = await client.query(
            'SELECT id FROM infrastructure_resources WHERE aws_id = $1 AND resource_type = $2 AND organization_id = $3',
            [awsId, resourceType, organizationId]
          );

          if (existingRecord.rows.length > 0) {
            await client.query(
              `UPDATE infrastructure_resources
               SET cost_per_month = $1, status = $2, updated_at = $3, metadata = $4
               WHERE aws_id = $5 AND resource_type = $6 AND organization_id = $7`,
              [awsCosts.total, 'Active', now, metadata, awsId, resourceType, organizationId]
            );
          } else {
            await client.query(
              `INSERT INTO infrastructure_resources
               (service_id, resource_type, aws_id, aws_region, status, cost_per_month, metadata, organization_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [null, resourceType, awsId, process.env.AWS_REGION || 'us-east-1', 'Active', awsCosts.total, metadata, organizationId]
            );
          }
          return 1;
        });
      } catch (error: unknown) {
        // The connection changed (or went away) after the costs were fetched: they
        // belong to no current connection, so nothing was stored.
        if (isConnectionChanged(error)) {
          res.status(409).json({ success: false, code: AWS_NOT_CONNECTED_CODE, error: AWS_NOT_CONNECTED_MESSAGE });
          return;
        }
        throw error;
      }

      const response: ApiResponse = {
        success: true,
        data: {
          resourcesSynced,
          totalCost: awsCosts.total,
          lastSyncedAt: now.toISOString(),
          period: awsCosts.period,
          byService: awsCosts.byService,
        },
        message: 'Successfully synced AWS resources',
      };

      res.json(response);
    } catch (error) {
      console.error('Error syncing AWS resources:', awsErrorForLog(error));
      const response: ApiResponse = {
        success: false,
        error: 'Failed to sync AWS resources',
      };
      res.status(500).json(response);
    }
  }
}
