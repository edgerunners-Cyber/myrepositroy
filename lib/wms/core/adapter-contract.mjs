const REQUIRED_METHODS = [
  'listPage',
  'getDetail',
  'normalizeList',
  'normalizeDetail',
  'extractListId',
];

export function assertWmsAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('WMS adapter object required');
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw new Error(`WMS adapter missing method: ${method}`);
    }
  }
  if (!adapter.manifest || typeof adapter.manifest !== 'object') {
    throw new Error('WMS adapter manifest missing');
  }
  return adapter;
}
