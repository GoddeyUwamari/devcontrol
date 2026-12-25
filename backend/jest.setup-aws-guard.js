/** Per test file: the AWS-free environment, and a failure for any test that tried to reach AWS (jest.aws-guard.js). */
const { awsAttemptError, isolateAwsEnv } = require('./jest.aws-guard');

isolateAwsEnv(process.env);

afterEach(() => {
  const attempts = globalThis.__jestAwsAttempts.splice(0);
  if (attempts.length > 0) throw awsAttemptError(attempts, `"${expect.getState().currentTestName}"`);
});
