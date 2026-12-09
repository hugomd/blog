import HugoMarkdown from './HugoMarkdown.astro';
import SocialQuote from './SocialQuote.astro';
import HugoHtml from './HugoHtml.astro';
import NativeCode from './NativeCode.astro';
import Heading from './Heading.astro';
import OffloadNotice from './OffloadNotice.astro';
import GitHubGist from './GitHubGist.astro';
export const blockComponents = { hugoMarkdown: HugoMarkdown, writerMarkdown: HugoMarkdown, socialQuote: SocialQuote, hugoHtml: HugoHtml, code: NativeCode, offloadNotice: OffloadNotice, githubGist: GitHubGist };
export const contentComponents = { block: { h1: Heading, h2: Heading, h3: Heading, h4: Heading, h5: Heading, h6: Heading } };
