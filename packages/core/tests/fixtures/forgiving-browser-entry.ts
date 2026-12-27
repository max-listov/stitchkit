import { z } from 'zod';
import { forgivingSchema } from '../../src/entrypoints/contract';

const Row = forgivingSchema(z.strictObject({ id: z.string() }));
console.log(JSON.stringify(Row.parse({ id: 'a', later: 1 })));
