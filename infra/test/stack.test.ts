import { test } from 'vitest';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PlatformStack } from '../stack.ts';

const template = Template.fromStack(new PlatformStack(new App(), 'P', { env: { account: '111111111111', region: 'us-east-1' } }));
const all = JSON.stringify(template.toJSON());

test('the network has no way out to the internet', () => {
  template.resourceCountIs('AWS::EC2::NatGateway', 0);
  template.resourceCountIs('AWS::EC2::InternetGateway', 0);
  template.resourceCountIs('AWS::EC2::VPCEndpoint', 1);
  template.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Interface', ServiceName: 'com.amazonaws.us-east-1.secretsmanager' });
  const endpoint: any = Object.values(template.findResources('AWS::EC2::VPCEndpoint'))[0];
  assert.equal(endpoint.Properties.SubnetIds.length, 1, 'one zone, because it is billed per zone');
});

test('the database is private, encrypted, backed up and hard to delete by accident', () => {
  template.resourceCountIs('AWS::RDS::DBInstance', 1);
  template.hasResourceProperties('AWS::RDS::DBInstance', {
    Engine: 'postgres', DBInstanceClass: 'db.t4g.micro', PubliclyAccessible: false, StorageEncrypted: true,
    DeletionProtection: true, BackupRetentionPeriod: 7, MultiAZ: false, DBName: 'platform',
  });
  template.hasResource('AWS::RDS::DBInstance', { DeletionPolicy: 'Snapshot' });
});

test('only the functions can open a connection to the database', () => {
  const ingress = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress')).map((r: any) => r.Properties);
  const toDb = ingress.filter((p) => p.FromPort === 5432);
  assert.equal(toDb.length, 1);
  assert.ok(toDb[0].SourceSecurityGroupId, 'the source is a security group, not an address range');
  assert.doesNotMatch(all, /"CidrIp":"0\.0\.0\.0\/0","Description":"[^"]*","FromPort":5432/);
});

test('no password is written into a function\'s settings', () => {
  const functions = Object.values(template.findResources('AWS::Lambda::Function', { Properties: { Handler: Match.stringLikeRegexp('^index\\.(api|migrate)$') } }));
  assert.equal(functions.length, 2);
  for (const f of functions as any[]) {
    const env = JSON.stringify(f.Properties.Environment.Variables);
    assert.doesNotMatch(env, /resolve:secretsmanager|password/i);
    assert.match(env, /DB_SECRET_ARN/);
    assert.ok(f.Properties.VpcConfig, 'runs inside the private network');
  }
});

test('the functions may read their secrets and nothing else in Secrets Manager', () => {
  const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  const actions = [...new Set(statements.flatMap((s: any) => s.Action))].sort();
  assert.deepEqual(actions, ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue']);
  for (const s of statements as any[]) assert.notEqual(s.Resource, '*');
});

test('the API has a public address and the migrate function does not', () => {
  template.resourceCountIs('AWS::Lambda::Url', 1);
  template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
  template.hasOutput('ApiUrl', {});
  template.hasOutput('MigrateFunction', {});
});

test('the token for saving scans is generated, not typed', () => {
  template.hasResourceProperties('AWS::SecretsManager::Secret', { Name: 'platform/ingest-token', GenerateSecretString: Match.objectLike({ PasswordLength: 48 }) });
});
