import crypto from 'node:crypto';

/**
 * Rejects lone UTF-16 surrogates so canonical UTF-8 bytes remain injective.
 */
function assertWellFormedString(str: string): void {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error('Lone high UTF-16 surrogate rejected in canonical JSON');
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error('Lone low UTF-16 surrogate rejected in canonical JSON');
    }
  }
}

/**
 * RFC 8785 (JCS) deterministic JSON serializer for finite JSON values.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('Non-finite number rejected in canonical JSON');
    }
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (t === 'string') {
    assertWellFormedString(value as string);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  if (t === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const parts: string[] = [];
    for (const k of keys) {
      assertWellFormedString(k);
      parts.push(JSON.stringify(k) + ':' + canonicalJson(record[k]));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error(`Unsupported value type in canonical JSON: ${t}`);
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function canonicalSha256(domain: string, projection: unknown): string {
  return sha256Hex(canonicalJson({ domain, projection }));
}
