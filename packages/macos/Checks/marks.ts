import { macosMarksSource } from '../src/index';

/** What a build writes for its marks, so that the checks compile it together with the package. */
export const checkMarks = macosMarksSource({
  name: 'checks',
  svgs: { claude: '<svg fill="currentColor"/>' },
  aliases: { anthropic: 'claude' },
  // A picture of one point.
  draw: () =>
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    ),
});

if (import.meta.main) process.stdout.write(checkMarks);
