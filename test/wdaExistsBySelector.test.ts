// WdaDriver.existsBySelector answers false only for WDA's "no such element" answer. A dead WDA,
// a timed-out find, a rejected selector, a 5xx or a cancelled call is rethrown, and the flow and
// qa_act classifier gives each its own failure code.

import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WdaDriver, wdaElementNotFound, wdaSelectorRejected } from '../src/drivers/WdaDriver.js';
import { WdaHttpError, withWdaCall } from '../src/lib/wda.js';
import { runWithSignal } from '../src/lib/abortScope.js';
import { classifyFlowDriverError } from '../src/flows/run.js';

type Answer = { status: number; body: unknown } | 'hang';

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function fakeWda(find: Answer): Promise<string> {
  server = createServer((req, res) => {
    req.resume();
    if (req.method === 'POST' && req.url === '/session/s1/element') {
      if (find === 'hang') return;
      res.statusCode = find.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(find.body));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

const driver = (url: string) => new WdaDriver(url, { sessionId: 's1' });

describe('existsBySelector', () => {
  it('true when WDA returns an element', async () => {
    const url = await fakeWda({ status: 200, body: { value: { 'element-6066-11e4-a52e-4f735466cecf': 'el-1' } } });
    expect(await driver(url).existsBySelector('accessibility id', 'pay')).toBe(true);
  });

  it('false for a 404 no such element', async () => {
    const url = await fakeWda({
      status: 404,
      body: { value: { error: 'no such element', message: "unable to find an element using 'accessibility id', value 'pay'" } },
    });
    expect(await driver(url).existsBySelector('accessibility id', 'pay')).toBe(false);
  });

  it('rethrows when WDA is not running, classified WDA_UNREACHABLE', async () => {
    const url = await fakeWda({ status: 200, body: {} });
    server!.close();
    await once(server!, 'close');
    server = undefined;
    const e = await driver(url)
      .existsBySelector('accessibility id', 'spinner')
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(e).toBeInstanceOf(Error);
    expect(classifyFlowDriverError(e)).toBe('WDA_UNREACHABLE');
  });

  it('rethrows a timed-out find, classified WDA_UNREACHABLE', async () => {
    const url = await fakeWda('hang');
    const e = await withWdaCall({ timeoutMs: 100 }, () => driver(url).existsBySelector('accessibility id', 'spinner')).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(String(e)).toMatch(/timed out/);
    expect(classifyFlowDriverError(e)).toBe('WDA_UNREACHABLE');
  });

  it('rethrows a malformed predicate (400) as INVALID_SELECTOR', async () => {
    const url = await fakeWda({
      status: 400,
      body: { value: { error: 'invalid selector', message: 'Unable to parse the format string "label ==="' } },
    });
    const e = await driver(url)
      .existsBySelector('predicate string', 'label ===')
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(String(e)).toMatch(/invalid selector: WDA rejected predicate string=label ===/);
    expect(classifyFlowDriverError(e)).toBe('INVALID_SELECTOR');
  });

  it('rethrows a 5xx instead of reading it as absent', async () => {
    const url = await fakeWda({ status: 500, body: { value: { error: 'unknown error', message: 'boom' } } });
    await expect(driver(url).existsBySelector('accessibility id', 'pay')).rejects.toThrow(/WDA HTTP 500/);
  });

  it('rethrows a cancelled call', async () => {
    const url = await fakeWda('hang');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const e = await runWithSignal(ac.signal, () => driver(url).existsBySelector('accessibility id', 'pay')).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(classifyFlowDriverError(e)).toBe('CANCELLED');
  });
});

describe('WDA find error predicates', () => {
  it('only the no-such-element answer is "not found"', () => {
    expect(wdaElementNotFound(new WdaHttpError(404, 'no such element', '{}'))).toBe(true);
    expect(wdaElementNotFound(new Error('WDA could not resolve element using name=x.'))).toBe(true);
    expect(wdaElementNotFound(new Error('fetch failed'))).toBe(false);
    expect(wdaElementNotFound(new WdaHttpError(500, 'boom', '{}'))).toBe(false);
  });

  it('a 400 or an invalid selector error is a rejected selector', () => {
    expect(wdaSelectorRejected(new WdaHttpError(400, 'bad', '{}'))).toBe(true);
    expect(wdaSelectorRejected(new WdaHttpError(500, 'x', '{"value":{"error":"invalid selector"}}'))).toBe(true);
    expect(wdaSelectorRejected(new WdaHttpError(500, 'boom', '{}'))).toBe(false);
    expect(wdaSelectorRejected(new Error('fetch failed'))).toBe(false);
  });
});
