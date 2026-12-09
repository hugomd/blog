import { definePlugin } from 'emdash';

export function createPlugin() {
  return definePlugin({
    id: 'blog-embeds', version: '0.0.0',
    admin: { portableTextBlocks: [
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
