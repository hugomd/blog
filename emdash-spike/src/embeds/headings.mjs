export function headingId(node) {
  if (node._key?.startsWith('hugo-heading:')) return decodeURIComponent(node._key.split(':')[1]);
  return `heading-${node._key}`;
}

export function nativeHeadings(content = []) {
  return content.filter(node => node._type === 'block' && /^h[2-6]$/.test(node.style)).map(node => ({
    id: headingId(node), level: Number(node.style.slice(1)), text: node.children.map(span => span.text || '').join(''),
  }));
}
