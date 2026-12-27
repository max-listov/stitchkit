import { buildToolManifest, listToolNames, summarizeTransports } from 'stitchkit/tools';
import { createSurface } from './surface';

const surface = await createSurface();

const { services } = surface;

try {
  const toolNames = listToolNames({ services })
    .filter((tool) => tool.expose.some((transport) => transport !== 'HTTP'))
    .map((tool) => tool.name);
  console.log(
    JSON.stringify(
      {
        manifest: buildToolManifest({ services, transport: 'AGENT' }),
        names: toolNames,
        transports: summarizeTransports({ services }),
      },
      null,
      2,
    ),
  );
} finally {
  await surface.close();
}
