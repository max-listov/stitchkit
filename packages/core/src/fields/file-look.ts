/** What a file is laid out as. One list for every reader, whatever language it is written in. */
import type { FileAt } from './values';

/** The media types and the endings of names that each look has. */
export const FILE_LOOKS = {
  picture: {
    mediaTypes: ['image/'],
    extensions: [
      ...['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif', 'svg'],
      ...['bmp', 'tif', 'tiff', 'ico'],
    ],
  },
  film: {
    mediaTypes: ['video/'],
    extensions: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpg', 'mpeg'],
  },
  sound: {
    mediaTypes: ['audio/'],
    extensions: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'aif', 'aiff'],
  },
  pages: { mediaTypes: ['application/pdf'], extensions: ['pdf'] },
  text: {
    mediaTypes: [
      ...['text/', 'application/json', 'application/yaml', 'application/xml'],
      ...['application/javascript', 'application/toml', 'application/sql'],
    ],
    extensions: [
      ...['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml'],
      ...[
        'xml',
        'html',
        'htm',
        'css',
        'js',
        'mjs',
        'cjs',
        'jsx',
        'ts',
        'tsx',
        'py',
        'rb',
      ],
      ...['swift', 'kt', 'java', 'go', 'rs', 'c', 'h', 'cpp', 'cs', 'php', 'sh', 'sql'],
      ...['srt', 'vtt', 'log', 'ini', 'env', 'diff', 'patch'],
    ],
  },
} as const satisfies Record<
  string,
  { readonly mediaTypes: readonly string[]; readonly extensions: readonly string[] }
>;

/** What a file is laid out as. */
export type FileLook = keyof typeof FILE_LOOKS | 'other';

const LOOKS = ['picture', 'film', 'sound', 'pages', 'text'] as const;

function lookBy(has: (look: (typeof FILE_LOOKS)[(typeof LOOKS)[number]]) => boolean) {
  return LOOKS.find((look) => has(FILE_LOOKS[look]));
}

function extensionOf(place: string): string | undefined {
  // The query of an address is no part of the name of its file.
  const path = /^[a-z][a-z0-9+.-]*:\/\//i.test(place)
    ? place.replace(/[?#].*$/s, '')
    : place;
  return /[^/\\]\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
}

/** What a file is laid out as: by its media type, and by the ending of its name when that says nothing. */
export function fileLook(file: Pick<FileAt, 'path' | 'url' | 'mediaType'>): FileLook {
  const media = file.mediaType?.trim().toLowerCase();
  const byMedia =
    media && lookBy(({ mediaTypes }) => mediaTypes.some((one) => media.startsWith(one)));
  if (byMedia) return byMedia;
  for (const place of [file.path, file.url]) {
    const extension = place === undefined ? undefined : extensionOf(place);
    const look =
      extension &&
      lookBy(({ extensions }) => extensions.some((one) => one === extension));
    if (look) return look;
  }
  return 'other';
}
