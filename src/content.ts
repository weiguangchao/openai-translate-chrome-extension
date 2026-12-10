import { startContentScript } from './core/content';
import { platformForUrl } from './shared/platforms';
import { createXPlatform } from './platforms/x/platform';
import { createYoutubePlatform } from './platforms/youtube/platform';

const platform = platformForUrl(location.href);
if (platform === 'youtube') startContentScript(createYoutubePlatform);
else if (platform === 'x') startContentScript(createXPlatform);
