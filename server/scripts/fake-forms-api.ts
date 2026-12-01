/**
 * Fake Google Forms API v1 for tests (MOCK, never Google): forms.create, batchUpdate, setPublishSettings. Anything else
 * is 404 and recorded. mode: apiOff (403 SERVICE_DISABLED, the API is off in the Cloud project), scope (403 insufficient
 * scope), batchFail (the form is created but the questions are refused).
 */
export class FakeFormsApi {
  forms = new Map<string, { title: string; items: unknown[]; published: boolean; accepting: boolean }>();
  calls: string[] = [];
  mode: 'normal' | 'apiOff' | 'scope' | 'batchFail' = 'normal';
  private n = 0;
  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${u.pathname}${u.search}`);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (this.mode === 'apiOff') return json(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Google Forms API has not been used in project 1 before or it is disabled.', details: [{ reason: 'SERVICE_DISABLED' }] } });
    if (this.mode === 'scope') return json(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Request had insufficient authentication scopes.', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } });
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
    if (method === 'POST' && u.pathname === '/v1/forms') {
      const id = `MOCKFORM${++this.n}abcdefghijklmnop`;
      this.forms.set(id, { title: body.info.title, items: [], published: u.searchParams.get('unpublished') !== 'true', accepting: false });
      return json(200, { formId: id, info: body.info, responderUri: `https://docs.google.com/forms/d/e/1FAIpQLSmock${id}/viewform`, publishSettings: { publishState: { isPublished: false, isAcceptingResponses: false } } });
    }
    const m = /^\/v1\/forms\/([^/:]+):(batchUpdate|setPublishSettings)$/.exec(u.pathname);
    const f = m ? this.forms.get(m[1]!) : undefined;
    if (!m || !f) return json(404, { error: { code: 404 } });
    if (m[2] === 'batchUpdate') {
      if (this.mode === 'batchFail') return json(400, { error: { code: 400, message: 'Invalid requests' } });
      for (const r of body.requests) f.items.splice(r.createItem.location.index, 0, r.createItem.item);
      return json(200, { replies: body.requests.map(() => ({ createItem: { itemId: 'i' } })) });
    }
    f.published = body.publishSettings.publishState.isPublished;
    f.accepting = body.publishSettings.publishState.isAcceptingResponses;
    return json(200, { formId: m[1], publishSettings: body.publishSettings });
  }) as typeof fetch;
}
