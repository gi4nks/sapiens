import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildAdminHtml } from '../src/admin-ui.js';

function adminRuntime() {
  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { value: '', checked: false, textContent: '', dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, showModal() {}, close() {} });
    return elements.get(id)!;
  };
  const context = createContext({ document: { getElementById: element, querySelectorAll: () => [] }, sessionStorage: { getItem: () => '' } });
  const script = buildAdminHtml().match(/<script>([\s\S]*?)<\/script>/)![1]!;
  runInContext(script, context);
  runInContext('globalThis.calls = []; runItemAction = (work) => globalThis.pending = work(); refreshAll = async () => {}; api = async (path, options) => { calls.push({path, options}); };', context);
  return { context, element, run: (code: string) => runInContext(code, context) };
}

describe('admin observed revision binding', () => {
  it('uses the revision captured when the edit dialog opened', async () => {
    const runtime = adminRuntime();
    runtime.run("openEdit({id:'synthetic',revision:4,content:'Initial content',horizon:'long',topic:'topic',confidence:1}); state.visibleItems=[{id:'synthetic',revision:9}];");
    runtime.element('edit-content').value = 'Corrected content';
    await runtime.run("$('edit-form').onsubmit({preventDefault(){}})");
    expect(runtime.context.calls).toMatchObject([{ options: { method: 'PATCH', headers: { 'If-Match': '"revision-4"' } } }]);
  });

  it('freezes every selected approval revision before the first asynchronous request', async () => {
    const runtime = adminRuntime();
    runtime.run("state.visibleItems=[{id:'a',revision:2,content:'A'},{id:'b',revision:7,content:'B'}]; state.selectedIds=new Set(['a','b']); api=async(path,options)=>{calls.push({path,options});state.visibleItems[1].revision=99;}; $('bulk-confirm').onclick(); globalThis.batchPreview=$('batch-review-preview').textContent; globalThis.pending=$('batch-review-confirm').onclick();");
    await runtime.context.pending;
    expect(runtime.context.batchPreview).toContain('"revision": 2');
    expect(runtime.context.batchPreview).toContain('"revision": 7');
    expect(runtime.context.calls).toMatchObject([
      { path: '/v1/memories/a/confirm', options: { headers: { 'If-Match': '"revision-2"' } } },
      { path: '/v1/memories/b/confirm', options: { headers: { 'If-Match': '"revision-7"' } } },
    ]);
  });

  it('reports batch failures per memory instead of showing an all-success result', async () => {
    const runtime = adminRuntime();
    runtime.run("state.visibleItems=[{id:'ok-id',revision:2,content:'A'},{id:'stale-id',revision:7,content:'B'}]; state.selectedIds=new Set(['ok-id','stale-id']); api=async(path,options)=>{calls.push({path,options});if(path.includes('stale-id'))throw new Error('memory_revision_conflict');}; $('bulk-confirm').onclick(); globalThis.preview=$('batch-review-preview').textContent; globalThis.pending=$('batch-review-confirm').onclick();");
    await runtime.context.pending;
    expect(runtime.context.preview).toContain('"revision": 2');
    expect(runtime.context.preview).toContain('"revision": 7');
    expect(runtime.element('status-msg').textContent).toContain('1 riuscite, 1 fallite.');
    expect(runtime.element('status-msg').textContent).toContain('stale-id: La memoria è cambiata.');
  });
});
