import { forkSession, query } from '@anthropic-ai/claude-agent-sdk';
import { createClaudeSdkDriver } from 'stitchkit/agent-executor/claude-sdk';

// The SDK's own `query` and `forkSession` must be what the driver accepts; nothing is spawned.
// `sdkVersion` is only reported in `hello`; the SDK's manifest is not among its exports.
const driver = createClaudeSdkDriver({ query, forkSession, sdkVersion: 'consumer-lane' });
if (typeof driver.forkSession !== 'function')
  throw new Error('the driver lost forkSession');
if (!driver.capabilities.steer) throw new Error('the driver lost capabilities.steer');
console.log('claude agent sdk consumer: ok');
