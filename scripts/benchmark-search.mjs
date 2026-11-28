import { Client } from 'pg';

const databaseUrl = process.env.SAPIENS_TEST_DATABASE_URL;
const parsedUrl = databaseUrl ? new URL(databaseUrl) : undefined;
const databaseName = parsedUrl?.pathname.slice(1) ?? '';
if (process.env.NODE_ENV !== 'test' || !databaseUrl || !['db', 'localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)
    || !/^sapiens_test_[a-z0-9_]+$/.test(databaseName)) {
  throw new Error('Benchmark requires NODE_ENV=test and an isolated local sapiens_test_* database; writes are refused otherwise.');
}

const client = new Client({ connectionString: databaseUrl, application_name: 'sapiens-isolated-search-benchmark' });
const queryTexts = ['istruzione sfera', 'memoria sintetica', 'inesistente'];
const query = `SELECT id, scope FROM bench_memory m
  WHERE m.status='confirmed' AND m.scope=ANY($2::text[]) AND m.valid_from <= now()
    AND (m.valid_until IS NULL OR m.valid_until > now())
    AND (m.search_vector @@ websearch_to_tsquery('simple',$1) OR m.content ILIKE '%' || $1 || '%')
  ORDER BY ts_rank(m.search_vector,websearch_to_tsquery('simple',$1)) DESC,m.created_at DESC LIMIT 20`;
const vectorQuery = `SELECT id,scope FROM bench_memory m
  WHERE m.status='confirmed' AND m.scope=ANY($2::text[]) AND m.valid_from <= now()
    AND (m.valid_until IS NULL OR m.valid_until > now())
  ORDER BY m.embedding <=> $1::vector LIMIT 20`;
const chunkQuery = `SELECT id,scope FROM bench_chunks c WHERE c.scope=ANY($2::text[])
  AND (c.search_vector @@ websearch_to_tsquery('simple',$1) OR c.text_content ILIKE '%' || $1 || '%')
  ORDER BY ts_rank(c.search_vector,websearch_to_tsquery('simple',$1)) DESC,c.ordinal LIMIT 20`;

async function measure(label) {
  const explain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, [queryTexts[0], ['personal']]);
  const durations = [];
  const perQuery = {};
  const ids = {};
  for (const text of queryTexts) {
    const samples = [];
    let prior;
    for (let i = 0; i < 32; i++) {
      const started = performance.now();
      const result = await client.query(query, [text, ['personal']]);
      const elapsed = performance.now() - started;
      durations.push(elapsed);
      samples.push(elapsed);
      const current = result.rows.map((row) => row.id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(current)) throw new Error('non_deterministic_result_order');
      prior = current;
    }
    ids[text] = prior;
    samples.sort((a, b) => a - b);
    perQuery[text] = { p50Ms: Number(samples[15].toFixed(3)), p95Ms: Number(samples[30].toFixed(3)), resultCount: prior.length };
  }
  durations.sort((a, b) => a - b);
  const root = explain.rows[0]['QUERY PLAN'][0];
  const sizes = await client.query(`SELECT coalesce(sum(pg_relation_size(indexrelid)),0)::bigint AS index_bytes
    FROM pg_index WHERE indrelid='bench_memory'::regclass`);
  return { label, p50Ms: Number(durations[Math.floor((durations.length - 1) * 0.5)].toFixed(3)), p95Ms: Number(durations[Math.floor((durations.length - 1) * 0.95)].toFixed(3)),
    explainExecutionMs: root['Execution Time'], sharedHitBlocks: root.Plan['Shared Hit Blocks'] ?? null,
    sharedReadBlocks: root.Plan['Shared Read Blocks'] ?? null, indexBytes: Number(sizes.rows[0].index_bytes), perQuery, ids };
}

async function measureVector(label) {
  const vector = '[0.25,0.5,0.75]';
  const explain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${vectorQuery}`, [vector, ['personal']]);
  const durations = [];
  let ids = [];
  for (let i = 0; i < 32; i++) {
    const started = performance.now();
    const result = await client.query(vectorQuery, [vector, ['personal']]);
    durations.push(performance.now() - started);
    if (i === 0) ids = result.rows.map((row) => row.id);
    else if (JSON.stringify(ids) !== JSON.stringify(result.rows.map((row) => row.id))) throw new Error('non_deterministic_vector_order');
  }
  durations.sort((a, b) => a - b);
  const root = explain.rows[0]['QUERY PLAN'][0];
  const nodes = [];
  const visit = (node) => { nodes.push({ type: node['Node Type'], index: node['Index Name'] ?? null }); for (const child of node.Plans ?? []) visit(child); };
  visit(root.Plan);
  return { label, p50Ms: Number(durations[Math.floor((durations.length - 1) * 0.5)].toFixed(3)), p95Ms: Number(durations[Math.floor((durations.length - 1) * 0.95)].toFixed(3)),
    explainExecutionMs: root['Execution Time'], planNodes: nodes, ids };
}

async function measureChunks(label) {
  const explain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${chunkQuery}`, [queryTexts[0], ['personal']]);
  const durations = [];
  const perQuery = {};
  const ids = {};
  for (const text of queryTexts) {
    const samples = [];
    let prior;
    for (let i = 0; i < 32; i++) {
      const started = performance.now();
      const result = await client.query(chunkQuery, [text, ['personal']]);
      const elapsed = performance.now() - started;
      durations.push(elapsed);
      samples.push(elapsed);
      const current = result.rows.map((row) => row.id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(current)) throw new Error('non_deterministic_chunk_order');
      prior = current;
    }
    ids[text] = prior;
    samples.sort((a, b) => a - b);
    perQuery[text] = { p50Ms: Number(samples[15].toFixed(3)), p95Ms: Number(samples[30].toFixed(3)), resultCount: prior.length };
  }
  durations.sort((a, b) => a - b);
  const root = explain.rows[0]['QUERY PLAN'][0];
  const bytes = await client.query(`SELECT coalesce(sum(pg_relation_size(indexrelid)),0)::bigint AS n FROM pg_index WHERE indrelid='bench_chunks'::regclass`);
  return { label, p50Ms: Number(durations[Math.floor((durations.length - 1) * 0.5)].toFixed(3)), p95Ms: Number(durations[Math.floor((durations.length - 1) * 0.95)].toFixed(3)),
    explainExecutionMs: root['Execution Time'], indexBytes: Number(bytes.rows[0].n), perQuery, ids };
}

await client.connect();
try {
  await client.query('CREATE EXTENSION IF NOT EXISTS vector');
  await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  await client.query(`CREATE TEMP TABLE bench_memory (
    id integer PRIMARY KEY, content text NOT NULL, scope text NOT NULL, status text NOT NULL,
    valid_from timestamptz NOT NULL, valid_until timestamptz, created_at timestamptz NOT NULL,
    embedding vector(3) NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple',content)) STORED
  ) ON COMMIT PRESERVE ROWS`);
  await client.query(`INSERT INTO bench_memory(id,content,scope,status,valid_from,valid_until,created_at,embedding)
    SELECT i,
      CASE WHEN i % 997 = 0 THEN 'istruzione sfera con dettaglio raro ' || i
           ELSE 'memoria sintetica progetto ricerca e contesto numero ' || i END,
      CASE WHEN i % 10 = 0 THEN 'personal' ELSE 'other-' || (i % 9)::text END,
      CASE WHEN i % 4 = 0 THEN 'proposed' ELSE 'confirmed' END,
      CASE WHEN i % 101 = 0 THEN now() + interval '1 day' ELSE now() - interval '30 days' END,
      CASE WHEN i % 103 = 0 THEN now() - interval '1 day' ELSE NULL END,
      now() - (i || ' seconds')::interval,
      ARRAY[((i%997)::real/997),(((i*17)%997)::real/997),(((i*31)%997)::real/997)]::vector(3)
    FROM generate_series(1,50000) i`);
  await client.query('CREATE INDEX bench_memory_search_idx ON bench_memory USING gin(search_vector)');
  await client.query('CREATE INDEX bench_memory_lifecycle_idx ON bench_memory(scope,status,valid_until,created_at DESC)');
  await client.query('ANALYZE bench_memory');
  const before = await measure('baseline');
  await client.query('CREATE INDEX bench_memory_content_trgm_idx ON bench_memory USING gin(content gin_trgm_ops)');
  await client.query('ANALYZE bench_memory');
  const afterTrgm = await measure('trigram');
  await client.query('CREATE INDEX bench_memory_scope_valid_idx ON bench_memory(scope,valid_from,created_at DESC) WHERE status=\'confirmed\'');
  await client.query('ANALYZE bench_memory');
  const afterBoth = await measure('trigram+scope');
  await client.query(`CREATE TEMP TABLE bench_chunks(id integer PRIMARY KEY,scope text NOT NULL,ordinal integer NOT NULL,
    text_content text NOT NULL,search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple',text_content)) STORED) ON COMMIT PRESERVE ROWS`);
  await client.query(`INSERT INTO bench_chunks(id,scope,ordinal,text_content)
    SELECT i,CASE WHEN i%10=0 THEN 'personal' ELSE 'other-'||(i%9)::text END,i,
      CASE WHEN i%997=0 THEN 'istruzione sfera con dettaglio raro '||i ELSE 'testo sintetico documento e contesto numero '||i END
    FROM generate_series(1,50000) i`);
  await client.query('CREATE INDEX bench_chunks_search_idx ON bench_chunks USING gin(search_vector)');
  await client.query('ANALYZE bench_chunks');
  const chunksBefore = await measureChunks('document-chunks-baseline');
  await client.query('CREATE INDEX bench_chunks_trgm_idx ON bench_chunks USING gin(text_content gin_trgm_ops)');
  await client.query('ANALYZE bench_chunks');
  const chunksAfter = await measureChunks('document-chunks-trigram');
  await client.query('SET enable_indexscan=off');
  await client.query('SET enable_bitmapscan=off');
  const exactVector = await measureVector('exact-vector');
  await client.query('RESET enable_indexscan');
  await client.query('RESET enable_bitmapscan');
  await client.query('SET hnsw.ef_search=200');
  const hnswTrials = [];
  for (let i = 0; i < 3; i++) {
    if (i) await client.query('DROP INDEX bench_memory_hnsw_idx');
    await client.query("CREATE INDEX bench_memory_hnsw_idx ON bench_memory USING hnsw (embedding vector_cosine_ops) WHERE status='confirmed'");
    await client.query('ANALYZE bench_memory');
    hnswTrials.push(await measureVector(`hnsw-experiment-${i + 1}`));
  }
  const hnswVector = hnswTrials[0];
  const beforeIds = Object.values(before.ids).flat();
  const leakage = await client.query(`SELECT count(*)::int AS count FROM bench_memory WHERE id=ANY($1::int[]) AND scope <> 'personal'`, [beforeIds]);
  const eligible = await client.query(`SELECT count(*)::int AS n FROM bench_memory WHERE scope='personal' AND status='confirmed' AND valid_from<=now() AND (valid_until IS NULL OR valid_until>now())`);
  const countByQuery = (result) => Object.fromEntries(Object.entries(result.ids).map(([text, ids]) => [text, ids.length]));
  const resultIdentical = (left, right) => JSON.stringify(left.ids) === JSON.stringify(right.ids);
  const response = {
    database: 'ephemeral_sapiens_test_*', dataset: { rows: 50000, authorizedScope: 'personal', rowsInScope: 5000,
      confirmedAndCurrentlyValid: eligible.rows[0].n, repetitionsPerQueryAndStage: 32, queryLimit: 20 },
    queries: queryTexts, resultCounts: { baseline: countByQuery(before), trigram: countByQuery(afterTrgm), trigramAndScope: countByQuery(afterBoth) },
    sameOrderedResults: resultIdentical(before, afterTrgm) && resultIdentical(before, afterBoth),
    crossScopeLeakCount: leakage.rows[0].count,
    measurements: [before, afterTrgm, afterBoth].map(({ ids: _ids, ...measurement }) => measurement),
    documentChunks: {
      sameOrderedResults: resultIdentical(chunksBefore, chunksAfter),
      resultCounts: countByQuery(chunksBefore),
      crossScopeLeakCount: (await client.query(`SELECT count(*)::int AS count FROM bench_chunks WHERE id=ANY($1::int[]) AND scope <> 'personal'`, [Object.values(chunksAfter.ids).flat()])).rows[0].count,
      measurements: [chunksBefore, chunksAfter].map(({ ids: _ids, ...measurement }) => measurement),
    },
    vector: {
      queries: [vectorQuery.replace(/\s+/g, ' ').trim()],
      exact: (({ ids: _ids, ...measurement }) => measurement)(exactVector),
      hnsw: (({ ids: _ids, ...measurement }) => measurement)(hnswVector),
      recallAt20ByBuild: hnswTrials.map((trial) => Number((exactVector.ids.filter((id) => trial.ids.includes(id)).length / exactVector.ids.length).toFixed(3))),
      recallAt20Mean: Number((hnswTrials.reduce((sum, trial) => sum + exactVector.ids.filter((id) => trial.ids.includes(id)).length / exactVector.ids.length, 0) / hnswTrials.length).toFixed(3)),
      exactResultCount: exactVector.ids.length,
      hnswResultCounts: hnswTrials.map((trial) => trial.ids.length),
      hnswCrossScopeLeakCount: (await client.query(`SELECT count(*)::int AS count FROM bench_memory WHERE id=ANY($1::int[]) AND scope <> 'personal'`, [hnswTrials.flatMap((trial) => trial.ids)])).rows[0].count,
    },
  };
  process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
} finally {
  await client.end();
}
