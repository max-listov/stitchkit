/** Options for {@link macosMarksSource}. */
export interface MacosMarksOptions {
  /** The name in Swift: `agents` gives `StitchMarks.agents`. */
  readonly name: string;
  /** The text of each SVG by the word that finds it, for example `claude`. */
  readonly svgs: Readonly<Record<string, string>>;
  /** Further words for a mark: `{ anthropic: 'claude' }`. */
  readonly aliases?: Readonly<Record<string, string>>;
  /**
   * Draws an SVG as a PNG of this width, for example with `@resvg/resvg-js`:
   * `(svg, width) => new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng()`.
   */
  readonly draw: (svg: string, width: number) => Uint8Array;
  /** Twice the largest size in the app, for a Retina display. Default 72. */
  readonly pixels?: number;
}

const PNG = [0x89, 0x50, 0x4e, 0x47];

/**
 * Marks as Swift source, for `program.generated` of `buildMacosApp`, so the app needs no resource
 * files. The build draws them, because AppKit skips SVG filters and misreads compact arcs. A mark
 * without colours of its own takes that of the text.
 */
export function macosMarksSource(options: MacosMarksOptions): string {
  const { name, svgs, aliases = {}, draw, pixels = 72 } = options;
  if (!/^[a-z][A-Za-z0-9]*$/.test(name))
    throw new Error(`${JSON.stringify(name)} cannot be a name in Swift`);
  for (const word of [...Object.keys(svgs), ...Object.keys(aliases)])
    if (!/^[a-z]+$/.test(word))
      throw new Error(`The word of a mark has lower-case letters only: ${word}`);
  const rows = Object.entries(svgs).map(([word, svg]) => {
    const png = draw(svg, pixels);
    if (PNG.some((byte, at) => png[at] !== byte))
      throw new Error(`The drawing of ${word} is no PNG`);
    const takesText = svg.includes('currentColor');
    return `        "${word}": .init(takesTextColor: ${takesText}, png: "${Buffer.from(png).toString('base64')}"),`;
  });
  const further = Object.entries(aliases).map(([word, mark]) => {
    if (!Object.hasOwn(svgs, mark))
      throw new Error(`${word} stands for ${mark}, which has no mark`);
    return `        "${word}": "${mark}",`;
  });
  const dictionary = (lines: readonly string[]) =>
    lines.length === 0 ? '[:]' : `[\n${lines.join('\n')}\n    ]`;
  return `// Written by the build.
extension StitchMarks {
    nonisolated static let ${name} = StitchMarks(${dictionary(rows)}, aliases: ${dictionary(further)})
}
`;
}
