const FORBIDDEN_KEYS = new Set([
  'recipientinformation',
  'recipientname',
  'recipientnumber',
  'recipientemail',
  'recipientaddress',
  'recipientpostalcode',
  'recipientcity',
  'recipientstate',
  'recipientcountry',
  'postalcode',
  'city',
  'state',
  'country',
  'address',
  'contact',
  'contactperson',
  'billingperson',
  'ownercontactoffice',
  'ownerphonenumber',
  'registeredaddress',
  'billingaddress',
  'arcano',
  'remarks',
  'notes',
  'description',
  'specifications',
  'shippinglabelurl',
  'epodurls',
  'labelurl',
  'awburl',
  'trackingurl',
  'trackinglink',
  'waybillurl',
  'podurl',
  'proofofdeliveryurl',
  'downloadurl',
  'pdfurl',
]);

const SIGNED_VALUE_PATTERN =
  /(?:[?&](?:signature|sig|token|access_token|accesstoken|key|key-pair-id|policy|expires|x-amz-signature|x-amz-credential|x-amz-security-token|awsaccesskeyid)=|[a-z]+:\/\/[^\s]*(?:shipping-label|download-label|signed-url|presigned))/i;

export function isForbiddenPrivacyKey(key) {
  return FORBIDDEN_KEYS.has(String(key).replaceAll('_', '').toLowerCase());
}

export function sanitizeForStorage(value, seen = new Set()) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return SIGNED_VALUE_PATTERN.test(value) ? null : value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    const result = value.map((entry) => sanitizeForStorage(entry, seen));
    seen.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (isForbiddenPrivacyKey(key)) {
        continue;
      }
      const sanitized = sanitizeForStorage(entry, seen);
      if (sanitized !== null || entry === null) {
        result[key] = sanitized;
      }
    }
    seen.delete(value);
    return result;
  }
  return null;
}

export function sanitizedJson(value) {
  return JSON.stringify(sanitizeForStorage(value));
}
