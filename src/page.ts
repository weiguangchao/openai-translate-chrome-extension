import { platformForUrl } from './shared/platforms';
import { startXPage } from './platforms/x/page-runtime';
import { startYoutubePage } from './platforms/youtube/page-runtime';

const platform = platformForUrl(location.href);
if (platform === 'youtube') startYoutubePage();
else if (platform === 'x') startXPage();
