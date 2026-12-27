import { getTheme } from '@wrksz/themes/next';
import { themeProviderConfig } from '@/theme/config';
import { ThemeStoryClient } from './theme-story-client';

export async function ThemeStory() {
  const serverTheme = await getTheme({
    themes: themeProviderConfig.themes,
    defaultTheme: 'system',
    storageKey: themeProviderConfig.storageKey,
  });

  return <ThemeStoryClient serverTheme={serverTheme} />;
}
