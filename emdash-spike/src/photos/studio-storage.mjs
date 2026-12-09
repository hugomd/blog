// Local service-bound R2 adapter. Only the delivery gateway consumes the protected
// adapter. No browser route accepts a bucket name, key, or upstream URL.
export function deliveryBucket(service, audience) {
  const call = async (key, method, headers = {}, body) => {
    const response = await service.fetch(`http://photo-studio/delivery/${audience}/${key}`, { method, headers, body });
    if (response.status === 404 || response.status === 412) return null;
    if (!response.ok) throw new Error('Photo delivery unavailable');
    const size = Number(response.headers.get('X-Photo-Size'));
    return { size, etag: response.headers.get('X-Photo-ETag'), body: response.body,
      text: () => response.text(), json: () => response.json() };
  };
  return {
    get: (key, options) => call(key, 'GET', options?.range ? { 'X-Photo-Range': JSON.stringify(options.range) } : {}),
    head: key => call(key, 'HEAD'),
    put: (key, body, options) => call(key, 'POST', { 'X-Photo-Match': options.onlyIf.etagMatches || '',
      'X-Photo-Create': options.onlyIf.etagDoesNotMatch || '' }, body),
  };
}
