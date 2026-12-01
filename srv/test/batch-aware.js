'use strict';

/** Write-back goes out as ONE OData $batch changeset. The fakes in this file answer single calls, so this wrapper plays
 *  C4C's side of $batch: it unpacks the changeset, replays each operation on the fake (so the fake still records the
 *  individual POST/PATCH calls the tests assert on) and answers in the real multipart shape. Like C4C, a failing
 *  operation fails the WHOLE changeset: one embedded error answer, nothing reported as written. */
function batchAware(inner) {
  return async (url, init) => {
    if (!(init && init.method === 'POST' && String(url).endsWith('/$batch'))) return inner(url, init);
    const root = String(url).slice(0, -'/$batch'.length);
    const ops = String(init.body).split(/--changeset_\S+/).filter((c) => /^\s*Content-Type: application\/http/m.test(c)).map((c) => {
      const line = c.match(/^(POST|PATCH|DELETE) (\S+) HTTP\/1\.1/m);
      const after = c.slice(c.indexOf(line[0]) + line[0].length);
      const json = after.slice(after.search(/\r?\n\r?\n/)).trim();
      const ifMatch = (c.match(/^If-Match: (.*)\r?$/m) || [])[1];
      return { method: line[1], path: line[2], ifMatch, body: json };
    });
    const answers = [];
    for (const op of ops) {
      const res = await inner(`${root}/${op.path}`, { method: op.method, headers: { ...init.headers, ...(op.ifMatch ? { 'If-Match': op.ifMatch } : {}) }, body: op.body || undefined });
      if (!(res.ok || res.status === 204)) {
        if (res.headers && String(res.headers.get('x-csrf-token')).toLowerCase() === 'required') return res; // CSRF refusal: the $batch call itself is refused
        const err = typeof res.text === 'function' ? await res.text() : '{}';
        answers.length = 0;
        answers.push(`HTTP/1.1 ${res.status} Error\r\nContent-Type: application/json\r\n\r\n${err}`);
        break;
      }
      const body = res.status === 204 ? '' : JSON.stringify(await res.json());
      answers.push(`HTTP/1.1 ${res.status} OK\r\nContent-Type: application/json\r\n\r\n${body}`);
    }
    const text = `--batch_x\r\nContent-Type: multipart/mixed; boundary=cs_x\r\n\r\n` + answers.map((a) => `--cs_x\r\nContent-Type: application/http\r\n\r\n${a}\r\n`).join('') + `--cs_x--\r\n--batch_x--\r\n`;
    return { ok: true, status: 202, headers: { get: () => null }, text: async () => text, json: async () => ({}) };
  };
}

module.exports = { batchAware };
