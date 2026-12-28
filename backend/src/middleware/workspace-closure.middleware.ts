/**
 * FD-18: closing a workspace in the app is temporarily refused, until the
 * manual erasure runbook is operational and tested. Mounted in front of the
 * closure controller, so nothing is read or changed for a closure.
 *
 * There is deliberately no switch and no exempt role. The closure code behind
 * it is kept: lifting the restriction means removing this from the route, in a
 * reviewed change.
 */
import { Request, Response } from 'express';
import { SUPPORT_EMAIL } from '../config/weekly-email-paths';

export const WORKSPACE_CLOSURE_UNAVAILABLE_CODE = 'WORKSPACE_CLOSURE_UNAVAILABLE';
export const WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE =
  `Closing a workspace in the app is temporarily unavailable. Nothing was changed. To close your workspace, contact support at ${SUPPORT_EMAIL}.`;

export function refuseWorkspaceClosure(_req: Request, res: Response): void {
  res.status(409).json({
    success: false,
    code: WORKSPACE_CLOSURE_UNAVAILABLE_CODE,
    error: WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE,
  });
}
