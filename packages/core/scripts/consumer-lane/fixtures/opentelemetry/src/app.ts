import { metrics } from '@opentelemetry/api';
import { createApplication } from 'stitchkit/application';
import { createApplicationOpenTelemetry } from 'stitchkit/application/opentelemetry';

// The OpenTelemetry API's own meter must be what the binding accepts.
const application = createApplication({ id: 'packed-otel', resources: [] });
const binding = createApplicationOpenTelemetry({
  meter: metrics.getMeter('stitchkit-consumer'),
  application,
});
binding.close();
if (!binding.closed) throw new Error('the OpenTelemetry binding did not close');
console.log('opentelemetry consumer: ok');
