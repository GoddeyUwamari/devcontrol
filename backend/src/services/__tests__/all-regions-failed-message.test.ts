/** PR-P2b B7/T6: what a scan says when not one Region could be checked. */
jest.mock('../../config/database', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import { allRegionsFailedMessage } from '../awsResourceDiscovery';
import { PLATFORM_AWS_UNAVAILABLE_MESSAGE, PlatformAwsCredentialsUnavailableError } from '../platform-sts';
import { ASSUME_ACCESS_DENIED, assumeRoleFailure, codedText } from '../../__tests__/helpers/aws-connection-errors';

const aws = (name: string, status = 400) => Object.assign(new Error('synthetic'), { name, $fault: 'client', $metadata: { httpStatusCode: status } });
const denied = () => aws('AccessDeniedException', 403);
const throttled = () => aws('ThrottlingException');

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it.each<[string, unknown[][], number, Parameters<typeof codedText>[0]]>([
  ['every region refused', [[denied()], [denied(), denied()]], 0, 'access_denied'],
  ['every region throttled', [[throttled()], [throttled()]], 0, 'throttled'],
  ['no region started before the time ran out', [], 3, 'aws_unavailable'],
  ['the role itself refused on a refresh', [[assumeRoleFailure(ASSUME_ACCESS_DENIED)], [assumeRoleFailure(ASSUME_ACCESS_DENIED)]], 0, 'connection_failed'],
  ['one refused, one throttled', [[denied()], [throttled()]], 0, 'regions_not_checked'],
  ['one refused, the rest never started', [[denied()]], 2, 'regions_not_checked'],
  ['one refused, one with no recorded cause', [[denied()], []], 0, 'regions_not_checked'],
  ['no recorded cause at all', [[], []], 0, 'regions_not_checked'],
  ['nothing', [], 0, 'regions_not_checked'],
])('%s', (_label, failures, notStarted, code) => {
  expect(allRegionsFailedMessage(failures, notStarted, 'org')).toMatch(codedText(code));
});

it("DevControl's own identity in every region has its own text", () => {
  expect(allRegionsFailedMessage([[new PlatformAwsCredentialsUnavailableError(denied())]], 0, 'org')).toBe(PLATFORM_AWS_UNAVAILABLE_MESSAGE);
});
