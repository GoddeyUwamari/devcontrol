/**
 * The platform's own STS client, and the one way it is used: sts:AssumeRole
 * into an organization's connected role.
 *
 * The client is built with a region only, so the SDK's default credential
 * chain supplies the platform identity (env keys where they are set, the
 * instance role in production). A new client is built for every AssumeRole
 * and never kept: a long-lived client refreshes expiring credentials (the
 * instance role's) in the background, and a failed background refresh is an
 * unhandled promise rejection that ends the process. A fresh client always
 * resolves its credentials in the foreground, where a failure reaches the
 * caller and is classified below.
 *
 * A failure to resolve or use the platform's own identity is not the
 * organization's problem: it is logged under PLATFORM_AWS_CREDENTIALS_UNAVAILABLE
 * (or PLATFORM_AWS_IAM_DENIED, when the platform's own IAM policies refuse the
 * AssumeRole) and thrown as PlatformAwsCredentialsUnavailableError, never as
 * AWS_NOT_CONNECTED, so no caller tells a connected organization to reconnect.
 * Every other AssumeRole failure (an AccessDenied from the role's trust
 * policy or an ExternalId mismatch, a deleted role) is rethrown unchanged but
 * marked (isAssumeRoleError), so classifyAwsFailure (aws-connection-failure.ts)
 * can tell it from the failure of a call made with the role. Nothing else sets
 * the mark: without it, no error can say a connection is broken.
 */
import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand, type AssumeRoleCommandInput, type AssumeRoleCommandOutput } from '@aws-sdk/client-sts';

export const PLATFORM_AWS_CREDENTIALS_UNAVAILABLE = 'PLATFORM_AWS_CREDENTIALS_UNAVAILABLE';
/** Log tag for an AssumeRole refused by a policy evaluated on the platform's side. */
export const PLATFORM_AWS_IAM_DENIED = 'PLATFORM_AWS_IAM_DENIED';

/** What a connected organization is told when the platform's own AWS identity is unavailable. */
export const PLATFORM_AWS_UNAVAILABLE_MESSAGE = 'DevControl cannot reach AWS right now. This is not a problem with your AWS account or role; please try again shortly.';

export class PlatformAwsCredentialsUnavailableError extends Error {
  readonly code = PLATFORM_AWS_CREDENTIALS_UNAVAILABLE;
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(`${PLATFORM_AWS_CREDENTIALS_UNAVAILABLE}: the platform's AWS identity could not be resolved or was rejected`);
    this.name = 'PlatformAwsCredentialsUnavailableError';
    this.cause = cause;
  }
}

export function isPlatformAwsCredentialsUnavailable(err: unknown): err is PlatformAwsCredentialsUnavailableError {
  return err instanceof PlatformAwsCredentialsUnavailableError;
}

/** The errors sts:AssumeRole into an organization's role threw. In memory, on the error's identity: nothing logs or serializes it. */
const assumeRoleErrors = new WeakSet<object>();

/** Whether `error` came from assuming an organization's role, first time or refresh, and not from a call made with it. */
export function isAssumeRoleError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && assumeRoleErrors.has(error);
}

function markAssumeRoleError(error: unknown): void {
  if (typeof error === 'object' && error !== null) assumeRoleErrors.add(error);
}

/** Thrown by the SDK's credential providers (default chain, instance metadata, container metadata). */
const PROVIDER_ERROR_NAMES = new Set(['CredentialsProviderError', 'ProviderError', 'TokenProviderError']);
/** STS rejecting the caller's own credentials -- the platform's, not the organization's role. */
const PLATFORM_CREDENTIAL_REJECTED = new Set(['InvalidClientTokenId', 'ExpiredToken', 'ExpiredTokenException', 'SignatureDoesNotMatch']);

/**
 * Whether an error from a platform STS call means the platform's own identity
 * is unavailable: credentials could not be resolved, or STS rejected them.
 */
export function isPlatformCredentialFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const { name, message } = err as { name?: unknown; message?: unknown };
  if (typeof name === 'string' && (PROVIDER_ERROR_NAMES.has(name) || PLATFORM_CREDENTIAL_REJECTED.has(name))) return true;
  return typeof message === 'string' && /Could not load credentials from any providers/.test(message);
}

const ACCESS_DENIED_NAMES = new Set(['AccessDenied', 'AccessDeniedException']);
/**
 * Policy types AWS names in an AccessDenied that are evaluated on the
 * caller's (the platform's) side. A resource control policy belongs to the
 * role's account, and a trust-policy refusal names no policy type, so
 * neither matches.
 */
const PLATFORM_SIDE_POLICY = /identity-based policy|permissions boundary|service control policy|session policy/i;

/**
 * Whether an AssumeRole AccessDenied was caused by the platform's own IAM
 * policies (e.g. its identity policy does not allow sts:AssumeRole on the
 * role) rather than by the organization's role.
 */
export function isPlatformIamDenial(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const { name, message } = err as { name?: unknown; message?: unknown };
  return typeof name === 'string' && ACCESS_DENIED_NAMES.has(name)
    && typeof message === 'string' && PLATFORM_SIDE_POLICY.test(message);
}

/**
 * An error's name for the log, by utils/aws-error-log.ts's rule (sanitisedErrorName:
 * letters and digits, at most 64, no run of four digits; otherwise 'Error'). Inlined, not
 * imported: this module keeps no local imports (platform-sts.test.ts loads it on its own
 * in a child process). Never the message (S-1).
 */
function logSafeName(err: unknown): string {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) && !/[0-9]{4}/.test(name) ? name : 'Error';
}

/**
 * sts:AssumeRole as the platform, on a new region-only STS client. `context`
 * names the caller in the log line; it must carry no secret. `abortSignal`,
 * when given, cancels the request (the SDK then rejects with an AbortError).
 *
 * `assertWorkspaceActive` is required (soft-delete PR 1): this is the one place a
 * customer's role is assumed, first time or credential refresh, so a deleted
 * workspace's role is refused here, before any client is built. Callers pass
 * activeWorkspaceGuard (organizations/active-workspace.ts); its error is rethrown as is.
 */
export async function assumeRoleAsPlatform(
  region: string,
  input: AssumeRoleCommandInput,
  context: string,
  options: { assertWorkspaceActive: () => Promise<void>; abortSignal?: AbortSignal }
): Promise<AssumeRoleCommandOutput> {
  // The local stack (DEVCONTROL_LOCAL_STACK=1, config/local-stack-guard.ts)
  // has no platform AWS identity by design: refuse before any client is
  // built, as the same error a missing identity produces. Read inline so this
  // module keeps no local imports.
  if (process.env.DEVCONTROL_LOCAL_STACK === '1') {
    console.error(`[${PLATFORM_AWS_CREDENTIALS_UNAVAILABLE}] ${context}: AWS is disabled in the local stack`);
    throw new PlatformAwsCredentialsUnavailableError(new Error('AWS is disabled in the local stack'));
  }
  await options.assertWorkspaceActive();
  try {
    const client = new STSClient({ region });
    const command = new AssumeRoleCommand(input);
    return options.abortSignal
      ? await client.send(command, { abortSignal: options.abortSignal })
      : await client.send(command);
  } catch (err: unknown) {
    // The error's name only, never AWS's message: it names the platform's own principal (S-1).
    if (isPlatformIamDenial(err)) {
      console.error(`[${PLATFORM_AWS_IAM_DENIED}] ${context}: the platform's IAM policies refused sts:AssumeRole`, { region, name: logSafeName(err) });
      throw new PlatformAwsCredentialsUnavailableError(err);
    }
    if (!isPlatformCredentialFailure(err)) {
      markAssumeRoleError(err);
      throw err;
    }
    console.error(`[${PLATFORM_AWS_CREDENTIALS_UNAVAILABLE}] ${context}: platform AWS identity unavailable`, { region, name: logSafeName(err) });
    throw new PlatformAwsCredentialsUnavailableError(err);
  }
}

// ---------------------------------------------------------------- remediation (Auto-Remediation PR-2)

/** The session DevControl got is not in the account the approval names. */
export class RemediationAccountMismatchError extends Error {
  readonly code = 'REMEDIATION_ACCOUNT_MISMATCH';

  constructor() {
    super('REMEDIATION_ACCOUNT_MISMATCH: the session is not in the expected AWS account');
    this.name = 'RemediationAccountMismatchError';
  }
}

export interface RemediationRoleRequest {
  /** DevControl's own remediation role, the only principal the customer's role trusts (Q3). */
  platformRoleArn: string;
  /** The customer's remediation role. Never the read role. */
  roleArn: string;
  externalId: string;
  /** The approval's ID, so the customer's CloudTrail names it (Q4). A setup check, after which nothing is written, uses the role record's ID. */
  sourceIdentity: string;
  /** Narrows this one session to one call on one resource (D-10). Always sent. */
  sessionPolicy: string;
  accountId: string;
}

/** The one role a request may be for, as DevControl has it stored. */
export type StoredRemediationRole = Pick<RemediationRoleRequest, 'platformRoleArn' | 'roleArn' | 'externalId' | 'accountId'>;

/** The request names another role, account or External ID than the stored one, or none is stored. Never says which values. */
export class RemediationRoleNotStoredError extends Error {
  readonly code = 'REMEDIATION_ROLE_NOT_STORED';

  constructor() {
    super('REMEDIATION_ROLE_NOT_STORED: the request is not for the stored remediation role');
    this.name = 'RemediationRoleNotStoredError';
  }
}

export interface RemediationSession { accessKeyId: string; secretAccessKey: string; sessionToken: string }

const REMEDIATION_STS_REGION = 'us-east-1';
const REMEDIATION_SESSION_SECONDS = 900;
const STS_TIMEOUT_MS = 15_000;

function sessionOf(output: AssumeRoleCommandOutput): RemediationSession {
  const c = output.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error('AssumeRole returned no credentials');
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken };
}

/**
 * The remediation session: platform identity, then DevControl's remediation
 * role, then the customer's remediation role, then proof of the account.
 *
 * `storedRole` is required (founder ruling K-1): it reads the role stored for the
 * account of the approval (or role record) `sourceIdentity` names. A request for any
 * other role, account or External ID is refused here, before any client is built, so
 * this function can assume nothing else, whatever its caller asks. It is the one
 * exception to aws-credential-boundary.test.ts, which is pinned to it by name.
 *
 * A failure before the customer's role is DevControl's own and throws
 * PlatformAwsCredentialsUnavailableError. A refusal by the customer's role is
 * rethrown as is and NOT marked (isAssumeRoleError): this role is not the
 * workspace's connection, so it must never make the connection read as broken.
 */
export async function assumeRemediationRole(
  request: RemediationRoleRequest,
  options: { assertWorkspaceActive: () => Promise<void>; storedRole: (sourceIdentity: string) => Promise<StoredRemediationRole | null> }
): Promise<RemediationSession> {
  const platformFailure = (cause: unknown) => {
    console.error(`[${PLATFORM_AWS_CREDENTIALS_UNAVAILABLE}] remediation: DevControl's remediation role is unavailable`, { name: logSafeName(cause) });
    return new PlatformAwsCredentialsUnavailableError(cause);
  };
  if (process.env.DEVCONTROL_LOCAL_STACK === '1') throw platformFailure(new Error('AWS is disabled in the local stack'));
  await options.assertWorkspaceActive();
  const stored = await options.storedRole(request.sourceIdentity);
  if (!stored || stored.platformRoleArn !== request.platformRoleArn || stored.roleArn !== request.roleArn
    || stored.externalId !== request.externalId || stored.accountId !== request.accountId) throw new RemediationRoleNotStoredError();

  let platform: RemediationSession;
  try {
    platform = sessionOf(await new STSClient({ region: REMEDIATION_STS_REGION }).send(new AssumeRoleCommand({
      RoleArn: request.platformRoleArn, RoleSessionName: 'devcontrol-remediation', DurationSeconds: REMEDIATION_SESSION_SECONDS,
    }), { abortSignal: AbortSignal.timeout(STS_TIMEOUT_MS) }));
  } catch (error: unknown) {
    throw platformFailure(error);
  }

  let session: RemediationSession;
  try {
    session = sessionOf(await new STSClient({ region: REMEDIATION_STS_REGION, credentials: platform }).send(new AssumeRoleCommand({
      RoleArn: request.roleArn, RoleSessionName: 'devcontrol-remediation', DurationSeconds: REMEDIATION_SESSION_SECONDS,
      ExternalId: request.externalId, SourceIdentity: request.sourceIdentity, Policy: request.sessionPolicy,
    }), { abortSignal: AbortSignal.timeout(STS_TIMEOUT_MS) }));
  } catch (error: unknown) {
    if (isPlatformIamDenial(error) || isPlatformCredentialFailure(error)) throw platformFailure(error);
    throw error;
  }

  const identity = await new STSClient({ region: REMEDIATION_STS_REGION, credentials: session })
    .send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(STS_TIMEOUT_MS) });
  if (identity.Account !== request.accountId) throw new RemediationAccountMismatchError();
  return session;
}
