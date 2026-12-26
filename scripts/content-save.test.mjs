// Run from the project root with node --test scripts/content-save.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

// Bundle the real Worker modules with an isolated binding and mocked GitHub responses.
const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/lib/content/store'; export * from './src/lib/content/changes';",
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: 'esm', define: { 'import.meta.env.DEV': 'false' },
  plugins: [{
    name: 'workers',
    setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'env', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: "export const env = { GITHUB_TOKEN: 'test' }" }));
    },
  }],
});
const { getStore, availablePostPath, deployState } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const store = getStore();
const path = 'posts/test.md';
const author = { name: 'Editor', email: 'editor@example.org' };

test('new posts use only verified free paths', async () => {
  const taken = { readFile: async () => true };
  await assert.rejects(availablePostPath(taken, 'posts', 'test'), /제목/);
  const free = { readFile: async p => p !== 'posts/test-49.md' };
  assert.equal(await availablePostPath(free, 'posts', 'test'), 'posts/test-49.md');
});

for (const changed of [true, false]) {
  test('ref retry with ' + (changed ? 'same post changed' : 'unrelated change'), async t => {
    let patches = 0;
    const refs = [];
    t.mock.method(globalThis, 'fetch', async (url, { method }) => {
      const { pathname, searchParams } = new URL(url);
      if (method === 'PATCH') return new Response(null, { status: ++patches === 1 ? 409 : 200 });
      if (pathname.includes('/ref/')) return Response.json({ object: { sha: patches ? 'second' : 'first' } });
      if (pathname.includes('/contents/')) {
        refs.push(searchParams.get('ref'));
        return Response.json({ type: 'file', sha: changed && patches ? 'new' : 'old', content: 'YQ==', encoding: 'base64' });
      }
      return Response.json({ tree: { sha: 'tree' }, sha: 'result' });
    });
    const saving = store.commit({ put: [{ path, base64: 'Yg==' }], delete: [], expected: { path, sha: 'old' } }, 'edit', author);
    if (changed) await assert.rejects(saving, /바뀌었습니다/);
    else assert.equal((await saving).sha, 'result');
    assert.deepEqual(refs, ['first', 'second']);
    assert.equal(patches, changed ? 1 : 2);
  });
}

test('a concurrent creation or stale delete is rejected before writing', async t => {
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    assert.equal(method, 'GET');
    return Response.json(url.includes('/ref/') ? { object: { sha: 'head' } }
      : { type: 'file', sha: 'new', content: 'YQ==', encoding: 'base64' });
  });
  for (const sha of [null, 'old']) {
    await assert.rejects(store.commit({ put: [], delete: sha ? [path] : [], expected: { path, sha } }, 'change', author), /바뀌었습니다/);
  }
});

test('deployment requires the saved commit or its descendant, even for an earlier save time', async t => {
  const saved = 'a'.repeat(40), build = 'b'.repeat(40);
  const latest = { commit_sha: saved, created_at: '2026-01-01T00:00:00Z' };
  const index = { sha: build, builtAt: '2026-01-02T00:00:00Z' };
  let status = 'behind';
  const mock = t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.includes('/compare/' + saved + '...' + build));
    return status ? Response.json({ status }) : new Response(null, { status: 503 });
  });
  assert.equal((await deployState({ ...index, sha: saved }, latest)).tone, 'success');
  assert.equal(mock.mock.callCount(), 0);
  assert.equal((await deployState(index, latest)).tone, 'warning');
  status = 'ahead';
  assert.equal((await deployState(index, latest)).tone, 'success');
  status = null;
  assert.equal((await deployState(index, latest)).tone, 'secondary');
});
