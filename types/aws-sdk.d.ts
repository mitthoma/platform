// The Lambda runtime provides the AWS SDK, so it is not installed here. This
// is the small part of it src/lambda.ts uses, for type checking only.

declare module '@aws-sdk/client-secrets-manager' {
  export class GetSecretValueCommand {
    constructor(input: { SecretId: string });
  }
  export class SecretsManagerClient {
    constructor(config: Record<string, unknown>);
    send(command: GetSecretValueCommand): Promise<{ SecretString?: string }>;
  }
}
