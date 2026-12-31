export function packCoreTarball(options: {
  readonly pkgRoot?: string;
  readonly destination: string;
  readonly buildIfMissing?: boolean;
  readonly forceBuild?: boolean;
  readonly onStep?: <T>(label: string, step: () => T) => T;
}): { readonly tarball: string; readonly packOutput: string };
