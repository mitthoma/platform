// Stands in for @aws-sdk/client-secrets-manager, which the Lambda runtime
// provides and this repo does not install. Tests replace `send` with vi.mock.

export class GetSecretValueCommand {
  readonly input: { SecretId: string };
  constructor(input: { SecretId: string }) {
    this.input = input;
  }
}

export class SecretsManagerClient {
  async send(_command: GetSecretValueCommand): Promise<{ SecretString?: string }> {
    throw new Error('Mock @aws-sdk/client-secrets-manager in the test that needs it.');
  }
}
