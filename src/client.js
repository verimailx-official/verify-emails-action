// Fast mode limits (API_CONTRACT.md, "Fast mode").
const WAIT_MAX_EMAILS = 100;
const WAIT_MAX_SECONDS = 30;

/**
 * Thin client for the VeriMailX public API.
 *
 * Contract: marketplaces/API_CONTRACT.md
 * The API key is sent only in the X-API-Key header and is never placed in a URL,
 * a log line, or an error message.
 */
class VeriMailXClient {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} [opts.baseUrl]
   * @param {string} [opts.userAgent]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts) {
    if (!opts || !opts.apiKey) {
      throw new Error('VeriMailXClient requires an apiKey');
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl || 'https://api.verimailx.com').replace(/\/+$/, '');
    this.userAgent = opts.userAgent || 'verimailx-github-action/1.0.0';
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('No fetch implementation available (Node 18+ required)');
    }
  }

  /**
   * @param {string} path
   * @param {{method?: string, body?: unknown, timeoutMs?: number}} [init]
   * @returns {Promise<{status: number, body: any, raw: string}>}
   */
  async request(path, init = {}) {
    const method = init.method || 'GET';
    /** @type {Record<string,string>} */
    const headers = {
      'X-API-Key': this.apiKey,
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
    /** @type {RequestInit} */
    const reqInit = { method, headers };

    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      reqInit.body = JSON.stringify(init.body);
    }

    const timeoutMs = init.timeoutMs || 75000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    reqInit.signal = controller.signal;

    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, reqInit);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error(
          `Request to ${method} ${path} timed out after ${Math.round(timeoutMs / 1000)}s`
        );
      }
      throw new Error(`Request to ${method} ${path} failed: ${err && err.message}`);
    } finally {
      clearTimeout(timer);
    }

    const raw = await res.text();
    let body = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
    }
    return { status: res.status, body, raw };
  }

  /**
   * Verify that the key is accepted, at no credit cost.
   * GET /account returns 200 for an accepted key or 401 for a rejected key.
   *
   * @returns {Promise<void>}
   */
  async verifyKey() {
    const { status, body } = await this.request(
      '/account',
      { timeoutMs: 30000 }
    );

    if (status === 200) {
      return;
    }
    if (status === 401) {
      throw new Error(
        `VeriMailX rejected the API key (401 ${
          (body && body.code) || 'INVALID_API_KEY'
        }). Check the secret holds a current key from ` +
          'https://www.verimailx.com/dashboard/api-keys'
      );
    }
    if (status === 200) {
      // Astronomically unlikely, but a 200 still proves the key works.
      return;
    }
    throw new Error(
      `Unexpected response while checking the API key: HTTP ${status}` +
        (body && body.error ? ` (${body.error})` : '')
    );
  }

  /**
   * Submit a bulk verification job.
   *
   * With `wait` (seconds, max 30) and at most WAIT_MAX_EMAILS addresses the
   * server holds the request until the job finishes ("fast mode") and answers
   * 200 with the completed job, including `results[]`. If it is not finished in
   * time the answer is the normal 202 and the caller polls as usual.
   *
   * @param {string[]} emails
   * @param {{wait?: number}} [opts]
   * @returns {Promise<{jobId: string, total: number, creditsUsed: number|null, job: any|null}>}
   */
  async submitBulk(emails, opts = {}) {
    /** @type {Record<string, unknown>} */
    const payload = { emails };
    const wait = opts.wait && emails.length <= WAIT_MAX_EMAILS ? opts.wait : 0;
    if (wait > 0) {
      payload.wait = Math.min(wait, WAIT_MAX_SECONDS);
    }
    const { status, body } = await this.request('/bulk-validate', {
      method: 'POST',
      body: payload,
      // A wait request is held up to 30 s server-side; leave ample margin.
      timeoutMs: 120000,
    });

    if (status === 202 || status === 200) {
      const jobId = body && body.job_id;
      if (!jobId) {
        throw new Error('VeriMailX accepted the job but returned no job_id');
      }
      return {
        jobId,
        total: (body && body.total) || emails.length,
        creditsUsed: body && body.credits_used != null ? body.credits_used : null,
        job: status === 200 && body && body.status === 'completed' ? body : null,
      };
    }

    throw new Error(describeSubmitError(status, body, emails.length));
  }

  /**
   * @param {string} jobId
   * @returns {Promise<any>} the job status body
   */
  async getJob(jobId) {
    const { status, body } = await this.request(
      `/bulk-validate?job_id=${encodeURIComponent(jobId)}`,
      { timeoutMs: 60000 }
    );

    if (status === 200) {
      return body;
    }
    if (status === 404) {
      throw new Error(`VeriMailX job ${jobId} not found`);
    }
    if (status === 401) {
      throw new Error('VeriMailX rejected the API key (401) while polling the job');
    }
    throw new Error(
      `Unexpected response polling job ${jobId}: HTTP ${status}` +
        (body && body.error ? ` (${body.error})` : '')
    );
  }

  /**
   * Fetch the signed results CSV. The signed URL already carries its own auth,
   * so the API key is deliberately NOT sent with it.
   *
   * @param {string} url
   * @returns {Promise<string>}
   */
  async downloadResults(url) {
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': this.userAgent },
    });
    if (!res.ok) {
      throw new Error(
        `Could not download the results CSV (HTTP ${res.status}). ` +
          'Signed download URLs expire one hour after the job completes.'
      );
    }
    return res.text();
  }
}

/**
 * Turn a bulk-submit failure into something a user can act on.
 *
 * @param {number} status
 * @param {any} body
 * @param {number} count
 * @returns {string}
 */
function describeSubmitError(status, body, count) {
  const detail = body && body.error ? `: ${body.error}` : '';

  switch (status) {
    case 400:
      if (body && body.limit != null) {
        return (
          `VeriMailX rejected ${count} addresses: your plan allows at most ` +
          `${body.limit} per bulk request${detail}. Split the list across ` +
          'several steps, or upgrade the plan.'
        );
      }
      return `VeriMailX rejected the request (400)${detail}`;
    case 401:
      return 'VeriMailX rejected the API key (401) when submitting the job';
    case 402:
      return (
        `Not enough VeriMailX credits for ${count} addresses (402)${detail}. ` +
        'Top up at https://www.verimailx.com/dashboard'
      );
    case 429:
      return (
        `VeriMailX quota reached (429)${detail}. Monthly quota or plan daily ` +
        'limit is exhausted; daily limits reset at 00:00 UTC.'
      );
    default:
      return `VeriMailX returned HTTP ${status} when submitting the job${detail}`;
  }
}

export {
  VeriMailXClient,
  describeSubmitError,
  WAIT_MAX_EMAILS,
  WAIT_MAX_SECONDS,
};
