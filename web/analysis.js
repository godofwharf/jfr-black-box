import {methodName,methodLabels,count} from './format.js';

const times = `count(*) AS events, sum(duration_ns)/1e6 AS total_ms,
  avg(duration_ns)/1e6 AS avg_ms, max(duration_ns)/1e6 AS max_ms`;

const readBytes = `greatest(0,try_cast(fields['bytesRead'] AS BIGINT))`;
const writtenBytes = `greatest(0,try_cast(fields['bytesWritten'] AS BIGINT))`;
const ioTotals = `sum(${readBytes})::BIGINT AS read_bytes, sum(${writtenBytes})::BIGINT AS written_bytes`;
const io = {
  io:true,
  extraStats: ioTotals,
  metrics: s => [['Operations',s.n],['Bytes read',s.read_bytes ?? 0],['Bytes written',s.written_bytes ?? 0]],
  order:'total_ms',
};
const ioColumns = `sum(${readBytes}+${writtenBytes})::BIGINT AS transfer_bytes, ${times}, quantile_cont(duration_ns,0.95)/1e6 AS p95_ms`;
export const threadKey = `coalesce(fields['jfr.threadId'], concat('chunk:',chunk_id,':',
  coalesce(fields['sampledThread'], fields['eventThread'], '?')))`;
const samples = ['jdk.ExecutionSample','jdk.NativeMethodSample'];

// All expressions and group keys are fixed application SQL. Filters are applied before grouping.
export const views = {
  'CPU samples': {
    types:samples,methodColumn:'leaf_method',
    description:'Sample counts by leaf method. Select a frame to zoom in on its callers and callees.',
    select:`coalesce(split_part(stack_trace, chr(10), 1), '[no stack]') AS leaf_method, count(*) AS samples`,
    group:'1', order:'samples',
  },
  'Method Profiling': {
    types:samples,methodColumn:'method',
    description:'Self counts the leaf frame. Inclusive counts each method once per stack. Expand a method to follow its callers and callees.',
    extraStats:`count(stack_trace) AS stacked`,
    metrics:s=>[['Samples',s.n],['With stacks',s.stacked],['Named threads',s.threads]],
    search:'Method contains',order:'self_samples',
  },
  'Threads': {
    description:'Recorded activity by thread. Gaps indicate no matching events. Click a lane to zoom, or select its label to filter by name.',
    predicate:'thread_name IS NOT NULL',select:`thread_name, ${threadKey} AS thread_id, event_type, ${times}`,group:'1,2,3',order:'events',
  },
  'File I/O': {
    ...io,types:['jdk.FileRead','jdk.FileWrite','jdk.FileForce'],
    description:'Reads, writes and flushes by recorded file path. Byte counts exclude EOF and flushes.',
    select:`fields['path'] AS path, event_type, ${ioColumns}`,group:'1,2',
    search:'Path contains',match:`fields['path']`,
  },
  'Socket I/O': {
    ...io,types:['jdk.SocketRead','jdk.SocketWrite'],
    description:'Traffic and operation latency by remote endpoint. Both ends of a loopback transfer can be recorded.',
    select:`concat_ws(':',coalesce(nullif(fields['host'],''),fields['address']), fields['port']) AS endpoint,
      fields['address'] AS address, event_type, ${ioColumns}`,group:'1,2,3',
    search:'Endpoint contains',match:`concat_ws(':',fields['host'],fields['address'],fields['port'])`,
  },
  'Garbage collection': {
    types:['jdk.GarbageCollection'],
    description:'Collection durations include concurrent phases. They do not measure stop-the-world time.',
    select:`fields['name'] AS collector, fields['cause'] AS cause, ${times}`,
    group:'1,2', order:'total_ms',
  },
  'Allocations': {
    types:['jdk.ObjectAllocationSample','jdk.ObjectAllocationInNewTLAB','jdk.ObjectAllocationOutsideTLAB'],
    description:'Sample weights estimate allocation pressure. TLAB events show recorded object sizes separately.',
    select:`class_name, event_type, count(*) AS events,
      sum(try_cast(fields['weight'] AS BIGINT))::BIGINT AS sampled_bytes,
      sum(try_cast(fields['allocationSize'] AS BIGINT))::BIGINT AS object_bytes`,
    group:'1,2', order:'coalesce(sampled_bytes,object_bytes)',
  },
  'Locks & waits': {
    types:['jdk.JavaMonitorEnter','jdk.JavaMonitorWait','jdk.ThreadPark'],
    description:'Monitor contention, monitor waits and parks, separated by operation, class and thread.',
    select:`event_type, class_name, thread_name, ${times}`,group:'1,2,3',order:'total_ms',
  },
  'JIT compilation': {
    types:['jdk.Compilation'],methodColumn:'method_name',
    description:'Compilation cost by JVM method, compiler and tier.',
    select:`method_name, fields['compiler'] AS compiler, fields['compileLevel'] AS tier,
      sum(try_cast(fields['codeSize'] AS BIGINT))::BIGINT AS code_bytes, ${times}`,
    group:'1,2,3',order:'total_ms',
  },
  'Exceptions': {
    types:['jdk.JavaExceptionThrow','jdk.JavaErrorThrow'],methodColumn:'first_frame',
    description:'Recorded exceptions and errors by thrown class and first stack frame.',
    select:`class_name, event_type, split_part(stack_trace, chr(10), 1) AS first_frame, count(*) AS throws`,
    group:'1,2,3',order:'throws',search:'Class contains',match:'class_name',
  },
  'Class Loading': {
    types:['jdk.ClassLoad','jdk.ClassDefine','jdk.ClassUnload'],
    description:'Class loading, definition and unloading by class name. Only timed operations contribute to duration.',
    select:`class_name, event_type, ${times}`,group:'1,2',order:'events',search:'Class contains',match:'class_name',
  },
};

// Collapse identical stacks before expanding frames. Percentage denominators include
// only samples with a stack and stay unchanged when searching the resulting methods.
const stacks = from => `WITH stacks AS (
  SELECT string_split(stack_trace,chr(10)) AS frames, count(*) AS n ${from}
  AND stack_trace IS NOT NULL GROUP BY stack_trace
)`;

export function methodQuery(from, match) {
  return `${stacks(from)}, expanded AS (
    SELECT unnest(list_distinct(frames)) AS method, frames[1] AS leaf, n, sum(n) OVER () AS total FROM stacks
  ) SELECT method, sum(if(leaf=method,n,0))::BIGINT AS self_samples,
    round(100*sum(if(leaf=method,n,0))/max(total),2) AS self_pct,
    sum(n)::BIGINT AS inclusive_samples, round(100*sum(n)/max(total),2) AS inclusive_pct
    FROM expanded WHERE method NOT IN ('[truncated]','[unknown]') ${match}
    GROUP BY method`;
}

// Compute the label before LIMIT/OFFSET, keeping the full JVM signature as the key.
export function withMethodLabels(query, column) {
  const path=`split_part(${column}, '(', 1)`;
  return `SELECT *, count(DISTINCT ${path}) OVER (
    PARTITION BY regexp_extract(${path}, '[^.]+$')
  ) > 1 AS __qualify, count(DISTINCT ${column}) OVER (PARTITION BY ${path}) > 1 AS __overload
  FROM (${query}) AS profile`;
}

// Stacks are leaf-first. Anchor recursive methods at the occurrence closest to
// the leaf, then follow the exact sequence of signatures selected in this branch.
export function neighborsQuery(from, path, direction) {
  const depth = path.length;
  function edges(side) {
    const caller = side === 'Caller';
    const frame = i => `frames[pos${caller ? '+' : '-'}${i}]`;
    const matches = path.slice(1).map((method,i)=>`${frame(i+1)} = ${method}`);
    // Negative DuckDB list indices would wrap around to the opposite end.
    const next = caller ? frame(depth+1) : `if(pos>${depth+1},${frame(depth+1)},NULL)`;
    return `SELECT '${side}' AS relation, ${frame(depth)} AS neighbor, ${next} AS next_frame, n
      FROM positions WHERE ${[caller ? 'pos>0' : `pos>${depth}`,...matches].join(' AND ')}`;
  }
  return `${stacks(from)}, positions AS (
    SELECT frames, n, list_position(frames,${path[0]}) AS pos FROM stacks
  ), edges AS (
    ${(direction ? [direction] : ['Caller','Callee']).map(edges).join(' UNION ALL ')}
  ), counts AS (
    SELECT relation, neighbor, sum(n)::BIGINT AS samples,
      bool_or(next_frame IS NOT NULL AND next_frame NOT IN ('[truncated]','[unknown]')) AS expandable FROM edges
    WHERE neighbor IS NOT NULL AND neighbor NOT IN ('[truncated]','[unknown]') GROUP BY 1,2
  ) SELECT * FROM counts QUALIFY row_number() OVER (PARTITION BY relation ORDER BY samples DESC,neighbor)<=10
    ORDER BY samples DESC, neighbor`;
}

export function flameGraph(container, traces) {
  container.replaceChildren();
  const root = {name:'All sampled stacks', count:0, children:new Map()};
  const methods = new Set();
  for (const trace of traces) {
    let node = root;
    const count = Number(trace.samples);
    node.count += count;
    for (const name of trace.stack_trace.split('\n').reverse()) {
      methods.add(name);
      if (!node.children.has(name)) node.children.set(name,{name,count:0,children:new Map()});
      node = node.children.get(name);
      node.count += count;
    }
  }
  if (!root.count) { container.textContent = 'No sampled stacks in this selection.'; return; }
  const label = methodLabels(methods);
  const caption = document.createElement('p');
  const reset = document.createElement('button');
  reset.textContent = 'Reset zoom';
  reset.onclick = () => draw(root);
  const graph = document.createElement('div');
  graph.className = 'flame';
  const viewport = document.createElement('div');
  viewport.className = 'flame-viewport';
  viewport.append(graph);
  container.append(reset,caption,viewport);
  function draw(focus) {
    graph.replaceChildren();
    reset.disabled = focus === root;
    caption.textContent = `${label(focus.name)} · ${count(focus.count)} of ${count(root.count)} samples · ${count(traces.length)} most frequent stacks`;
    caption.title = methodName(focus.name,true);
    let levels = 0;
    const pending = [{node:focus,x:0,y:0}];
    while (pending.length) {
      const {node,x,y} = pending.pop();
      const width = node.count/focus.count;
      if (width < 0.001) continue;
      levels = Math.max(levels,y+1);
      const frame = document.createElement('button');
      frame.textContent = label(node.name);
      frame.title = `${methodName(node.name,true)} · ${count(node.count)} samples (${(100*width).toFixed(1)}%)`;
      Object.assign(frame.style,{left:`${100*x}%`,bottom:`${22*y}px`,width:`${100*width}%`,
        background:`hsl(${18+(node.name.length*11)%34} 89% ${68+y%5*3}%)`});
      frame.onclick = () => draw(node);
      graph.append(frame);
      let left = x;
      for (const child of node.children.values()) {
        pending.push({node:child,x:left,y:y+1});
        left += child.count/focus.count;
      }
    }
    graph.style.height = `${levels*22}px`;
    graph.parentElement.scrollTop = graph.scrollHeight;
  }
  draw(root);
}
