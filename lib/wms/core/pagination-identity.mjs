function normalizedIdentity(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function createPaginationIdentityGuard({
  dataset,
  extractIdentity,
} = {}) {
  if (typeof dataset !== 'string' || !dataset.trim()) {
    throw new Error('WMS pagination identity dataset invalid');
  }
  if (typeof extractIdentity !== 'function') {
    throw new Error('WMS pagination identity extractor invalid');
  }
  const seen = new Map();
  let registered = 0;
  return Object.freeze({
    register(records, page) {
      if (!Array.isArray(records)) {
        throw new Error(`WMS ${dataset} pagination identity records invalid`);
      }
      if (!Number.isSafeInteger(page) || page < 1) {
        throw new Error(`WMS ${dataset} pagination identity page invalid`);
      }
      for (const record of records) {
        const identity = normalizedIdentity(extractIdentity(record));
        if (identity === null) {
          throw new Error(
            `WMS ${dataset} pagination missing record identity on page ${page}`,
          );
        }
        if (seen.has(identity)) {
          throw new Error(
            `WMS ${dataset} pagination duplicate record identity across pages: `
            + `first_page=${seen.get(identity)} repeated_page=${page}`,
          );
        }
        seen.set(identity, page);
        registered += 1;
      }
      return {
        page_records: records.length,
        registered_records: registered,
        unique_records: seen.size,
      };
    },
    size() {
      return seen.size;
    },
  });
}
