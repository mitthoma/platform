import { App } from 'aws-cdk-lib';
import { PlatformStack } from './stack.ts';

// The cdk command says where to write. Run directly (npm run synth), it writes next to this file.
const app = new App({ outdir: process.env.CDK_OUTDIR ?? new URL('./cdk.out', import.meta.url).pathname });
new PlatformStack(app, 'Platform', { env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' } });
app.synth();
