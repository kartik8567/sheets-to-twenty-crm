// Minimal Twenty CRM API client: Core REST (/rest) + Metadata REST (/rest/metadata).
// No dependencies. Node 18+.
//
// Docs: https://docs.twenty.com/developers/api-and-webhooks
//   - Auth:        Authorization: Bearer <API key>
//   - Rate limit:  100 requests / minute
//   - Batch size:  60 records per request

const RATE_LIMIT_PER_MIN = 100;
const MIN_INTERVAL_MS = Math.ceil(60_000 / RATE_LIMIT_PER_MIN) + 50; // ~650ms, stays under the cap
export const MAX_BATCH = 60;

export class TwentyError extends Error {
  constructor(message, { status, body, method, path } = {}) {
    super(message);
    this.name = 'TwentyError';
    this.status = status;
    this.body = body;
    this.method = method;
    this.path = path;
  }
}

export class TwentyClient {
  constructor({ baseUrl, apiKey, verbose = false }) {
    if (!baseUrl) throw new Error('TWENTY_BASE_URL is required');
    if (!apiKey) throw new Error('TWENTY_API_KEY is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.verbose = verbose;
    this._nextSlot = 0;
  }

  async _throttle() {
    const now = Date.now();
    const wait = Math.max(0, this._nextSlot - now);
    this._nextSlot = Math.max(now, this._nextSlot) + MIN_INTERVAL_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  async request(method, path, body, { retries = 4 } = {}) {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; ; attempt++) {
      await this._throttle();
      if (this.verbose) console.error(`  → ${method} ${path}`);

      let res;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (err) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          continue;
        }
        throw new TwentyError(`Network error calling ${method} ${path}: ${err.message}`, { method, path });
      }

      const text = await res.text();
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }

      // 429 = rate limited, 5xx = transient. Back off and retry.
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * 2 ** attempt;
        if (this.verbose) console.error(`    ${res.status} — retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      if (!res.ok) {
        const detail =
          typeof parsed === 'object' && parsed !== null
            ? parsed.messages?.join('; ') || parsed.message || parsed.error || JSON.stringify(parsed)
            : String(parsed).slice(0, 400);
        throw new TwentyError(`${res.status} ${res.statusText} on ${method} ${path}: ${detail}`, {
          status: res.status,
          body: parsed,
          method,
          path,
        });
      }
      return parsed;
    }
  }

  // Twenty wraps payloads as { data: { <operationName>: <value> } }. Unwrap to <value>.
  static unwrap(response) {
    const data = response?.data ?? response;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const keys = Object.keys(data);
      if (keys.length === 1) return data[keys[0]];
    }
    return data;
  }

  get(path) {
    return this.request('GET', path);
  }
  post(path, body) {
    return this.request('POST', path, body);
  }
  patch(path, body) {
    return this.request('PATCH', path, body);
  }
  del(path) {
    return this.request('DELETE', path);
  }

  // ---- Metadata -----------------------------------------------------------

  /** All objects in the workspace, each with its fields. Keyed by nameSingular. */
  async describeObjects() {
    const byName = new Map();
    let path = '/rest/metadata/objects?limit=60';
    for (let page = 0; page < 20; page++) {
      const res = await this.get(path);
      const objects = TwentyClient.unwrap(res) ?? [];
      for (const obj of objects) byName.set(obj.nameSingular, obj);
      const cursor = res?.pageInfo?.endCursor ?? res?.data?.pageInfo?.endCursor;
      const hasNext = res?.pageInfo?.hasNextPage ?? res?.data?.pageInfo?.hasNextPage ?? false;
      if (!hasNext || !cursor) break;
      path = `/rest/metadata/objects?limit=60&starting_after=${encodeURIComponent(cursor)}`;
    }
    return byName;
  }

  async createField(spec) {
    const res = await this.post('/rest/metadata/fields', spec);
    return TwentyClient.unwrap(res);
  }

  async updateField(fieldId, spec) {
    const res = await this.patch(`/rest/metadata/fields/${fieldId}`, spec);
    return TwentyClient.unwrap(res);
  }

  // ---- Records ------------------------------------------------------------

  /** Every record of an object type, following cursor pagination. */
  async listAll(pluralPath, { depth = 0, pageSize = MAX_BATCH } = {}) {
    const out = [];
    let query = `/rest/${pluralPath}?limit=${pageSize}&depth=${depth}`;
    for (let page = 0; page < 500; page++) {
      const res = await this.get(query);
      const records = TwentyClient.unwrap(res) ?? [];
      out.push(...records);
      const info = res?.pageInfo ?? res?.data?.pageInfo;
      if (!info?.hasNextPage || !info?.endCursor) break;
      query = `/rest/${pluralPath}?limit=${pageSize}&depth=${depth}&starting_after=${encodeURIComponent(info.endCursor)}`;
    }
    return out;
  }

  async createOne(pluralPath, record) {
    const res = await this.post(`/rest/${pluralPath}`, record);
    return TwentyClient.unwrap(res);
  }

  /** Batch create, chunked to the 60-record API limit. */
  async createMany(pluralPath, records) {
    const created = [];
    for (let i = 0; i < records.length; i += MAX_BATCH) {
      const chunk = records.slice(i, i + MAX_BATCH);
      const res = await this.post(`/rest/batch/${pluralPath}`, chunk);
      const made = TwentyClient.unwrap(res) ?? [];
      created.push(...(Array.isArray(made) ? made : [made]));
    }
    return created;
  }

  async deleteOne(pluralPath, id) {
    return this.del(`/rest/${pluralPath}/${id}`);
  }
}
