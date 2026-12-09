import { definePlugin } from 'emdash';

export function createPlugin() {
  return definePlugin({
    id: 'blog-embeds', version: '0.0.0',
    admin: { portableTextBlocks: [
      { type: 'offloadNotice', label: '100 Days To Offload', category: 'Blog',
        fields: [{ type: 'number_input', action_id: 'sequence', label: 'Post number', min: 1 }] },
      { type: 'githubGist', label: 'GitHub Gist', category: 'Blog',
        fields: [{ type: 'text_input', action_id: 'url', label: 'Gist script URL (https://gist.github.com/… .js)' }] },
      { type: 'hugoHtml', label: 'Imported HTML fragment', category: 'Blog',
        description: 'A preserved sidenote or embed that has no native editor equivalent. Surrounding content is editable normally.',
        fields: [
          { type: 'text_input', action_id: 'label', label: 'Description' },
          { type: 'text_input', action_id: 'html', label: 'Preserved HTML', multiline: true },
        ] },
      { type: 'hugoMarkdown', label: 'Hugo Markdown', category: 'Blog',
        description: 'Lossless source editing, including inline sidenotes. Not a rich-text conversion.',
        fields: [{ type: 'text_input', action_id: 'source', label: 'Markdown and shortcodes', multiline: true }] },
      { type: 'writerMarkdown', label: 'iA Writer Markdown', category: 'Blog',
        description: 'Markdown and shortcodes with safe HTML output. Scripts and unsafe embeds do not execute.',
        fields: [{ type: 'text_input', action_id: 'source', label: 'Markdown and shortcodes', multiline: true }] },
      { type: 'socialQuote', label: 'Static social quote', category: 'Blog', fields: [
        { type: 'text_input', action_id: 'permalink', label: 'HTTPS permalink' },
        { type: 'text_input', action_id: 'author', label: 'Attribution' },
        { type: 'text_input', action_id: 'quote', label: 'Saved quotation', multiline: true },
      ] },
    ] },
  });
}
