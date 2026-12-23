import project from '../../../project.json';

const { slug, name } = project.identity;

/** What this service is called, on disk and for people. Its one source is `project.json`. */
export const identity = {
  slug,
  name,
  /** The signed app that holds the service, and the menu bar app of the owner. */
  serviceBundle: `com.example.${slug}.service`,
  appBundle: `com.example.${slug}`,
} as const;
