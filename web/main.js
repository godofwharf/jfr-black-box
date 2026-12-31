import * as duckdb from '@duckdb/duckdb-wasm';
import engine from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import {views,flameGraph,methodQuery,neighborsQuery,withMethodLabels} from './analysis.js';
import {swimlanes} from './swimlanes.js';
import {wasmResponse} from './modules.js';
import {labels,display,fieldName,methodName,methodLabel,methodLabels,eventName,timestamp,duration,bytes} from './format.js';

const $ = selector => document.querySelector(selector);
function el(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text ?? '—';
  return node;
}
const format = n => Number(n).toLocaleString('en-US');
const quote = s => `'${s.replaceAll("'", "''")}'`;
let db, conn, ready = false, busy = false, generation = 0;
let page = 'Summary', offset = 0, sort = '', desc = false;
let eventTypes = [];
const limit = 100;

function ingest(file) {
  const parser = new Worker(new URL('./parser.js', import.meta.url), {type:'module'});
  let count = 0;
  return new Promise((resolve, reject) => {
    parser.onerror = e => reject(Error(e.message));
    parser.onmessage = async ({data: msg}) => {
      try {
        if (msg.error) throw Error(msg.error);
        if (msg.done) return resolve();
        await conn.insertArrowFromIPCStream(msg.data, {name:'events', create:false});
        count += msg.count;
        $('#status').textContent = `Reading chunk ${msg.chunk} · ${format(count)} events`;
        parser.postMessage('next');
      } catch (err) { reject(err); }
    };
    parser.postMessage(file);
  }).finally(() => parser.terminate());
}

async function load(file) {
  if (!file || busy) return;
  busy = true;
  ready = false;
  generation++;
  $('#welcome').hidden = $('#workspace').hidden = true;
  $('#filename').textContent = file.name;
  $('#status').textContent = 'Opening recording…';
  try {
    if (db) await db.terminate();
    db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
    const moduleURL=URL.createObjectURL(await (await wasmResponse(engine)).blob());
    try { await db.instantiate(moduleURL); }
    finally { URL.revokeObjectURL(moduleURL); }
    await db.open({query:{castBigIntToDouble:false}});
    conn = await db.connect();
    await conn.query(`SET enable_external_access=false;
      CREATE TABLE events(chunk_id INTEGER, event_type VARCHAR, start_ns BIGINT,
        duration_ns BIGINT, thread_name VARCHAR, size_bytes INTEGER, fields MAP(VARCHAR,VARCHAR),
        class_name VARCHAR, method_name VARCHAR, stack_trace VARCHAR)`);
    await ingest(file);
    const types = await conn.query('SELECT DISTINCT event_type FROM events ORDER BY 1');
    eventTypes = types.toArray().map(r => r.event_type);
    populateTypes();
    ready = true;
    $('#workspace').hidden = false;
    reset();
  } catch (err) { $('#status').textContent = err.message; }
  finally { busy = false; }
}

function populateTypes() {
  const allowed = views[page]?.types;
  const previous = $('#type').value;
  const names = eventTypes.filter(t=>!allowed || allowed.includes(t));
  $('#type').replaceChildren(new Option('All event types',''), ...names.map(t=>new Option(eventName(t),t)));
  if (names.includes(previous)) $('#type').value = previous;
}

function filters() {
  const clauses = [];
  const view = views[page];
  if (view?.types) clauses.push(`event_type IN (${view.types.map(quote).join(',')})`);
  if (view?.predicate) clauses.push(view.predicate);
  if (view?.match && $('#search').value) clauses.push(`contains(lower(${view.match}),lower(${quote($('#search').value)}))`);
  if ($('#type').value) clauses.push(`event_type = ${quote($('#type').value)}`);
  if ($('#thread').value) clauses.push(`contains(lower(thread_name), lower(${quote($('#thread').value)}))`);
  const ms = $('#min').valueAsNumber;
  if (ms >= 0) clauses.push(`duration_ns >= ${ms} * 1e6`);
  return clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
}

// Each toggle owns its subtree. Collapsing hides it without losing expanded
// descendants, and loading one branch never invalidates a sibling's query.
function expansion(button, createPanel, path, direction) {
  const token = generation;
  button.setAttribute('aria-expanded','false');
  let panel, loaded = false;
  button.onclick = async () => {
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded',String(open));
    panel ??= createPanel();
    const container = direction ? panel : panel.closest('tr');
    container.hidden = !open;
    if (!open || loaded || panel.hasAttribute('aria-busy')) return;
    panel.setAttribute('aria-busy','true');
    panel.textContent='Loading frames…';
    try {
      const query = neighborsQuery(` FROM events${filters()}`,path.map(quote),direction);
      const result = await conn.query(query);
      if (generation!==token || !panel.isConnected) return;
      const rows = result.toArray();
      const label = methodLabels([...path,...rows.map(r=>r.neighbor)]);
      panel.replaceChildren();
      if (direction) {
        panel.append(frameList(rows,path,label));
      } else {
        const signature=el('details','');
        signature.append(el('summary','Full method signature'),el('code',methodName(path[0],true)));
        const grid=el('div','');
        grid.className='relations';
        for (const side of ['Caller','Callee']) {
          const column=el('div','');
          column.append(el('h3',`${side}s`),frameList(rows.filter(r=>r.relation===side),path,label));
          grid.append(column);
        }
        panel.append(signature,el('p','Top 10 per branch · Counts include only samples matching the expanded path.'),grid);
      }
      loaded=true;
    } catch (err) {
      panel.textContent=`${err.message} Collapse and expand to retry.`;
    } finally { panel.removeAttribute('aria-busy'); }
  };
}

function frameList(rows,path,label) {
  if (!rows.length) return el('p','No adjacent frames recorded');
  const list=el('ul','');
  for (const {neighbor,relation,samples,expandable} of rows) {
    const item=el('li','');
    const frame=el(expandable?'button':'div','');
    frame.className='frame';
    frame.title=methodName(neighbor,true);
    frame.append(el('span',label(neighbor)),el('b',format(samples)));
    if (expandable) expansion(frame,()=>{
      const children=el('div','');
      item.append(children);
      return children;
    },[...path,neighbor],relation);
    item.append(frame);
    list.append(item);
  }
  return list;
}

function inspect(row) {
  $('#inspectTitle').textContent = eventName(row.event_type);
  const list = el('dl','');
  const add = (name,value) => list.append(el('dt',name),el('dd',value));
  add('Event type',row.event_type);
  if (row.start_ns!=null) add('Start',timestamp(row.start_ns,true));
  if (row.duration_ms!=null) add('Duration',`${duration(row.duration_ms)} (${format(Math.round(row.duration_ms*1e6))} ns)`);
  if (row.thread_name) add('Thread',row.thread_name);
  add('Size',`${format(row.size_bytes)} bytes`);
  for (const [k,v] of row.fields ?? []) add(fieldName(k),v);
  $('#inspectBody').replaceChildren(list);
  if (row.stack_trace) {
    const stack = el('ol','');
    const frames=row.stack_trace.split('\n');
    const label=methodLabels(frames);
    for (const raw of frames) {
      const item = el('li','');
      const details = el('details','');
      details.append(el('summary',label(raw)),el('code',methodName(raw,true)));
      item.append(details);
      stack.append(item);
    }
    $('#inspectBody').append(el('h3','Stack trace · leaf first'),stack);
  }
  $('#inspect').showModal();
  $('#inspect').scrollTop=0;
}

const methodColumns = ['method','method_name','leaf_method','first_frame'];
const numbers = ['events','samples','self_samples','inclusive_samples','throws','bytes','tier'];
function numeric(name) {
  return numbers.includes(name) || /_(ms|bytes|pct)$/.test(name);
}

function table(result, sql) {
  const head = document.createElement('tr');
  const body = document.createElement('tbody');
  const names = result.schema.fields.map(f => f.name).filter(name=>sql || !['stack_trace','__qualify','__overload'].includes(name));
  $('table').className=sql?'raw':'readable';
  for (const name of names) {
    const title=sql ? name : labels[name] ?? fieldName(name);
    const cell = el('th',title);
    cell.scope='col';
    if (!sql && numeric(name)) cell.classList.add('numeric');
    if (!sql && name!=='fields') {
      const button=el('button',title);
      cell.setAttribute('aria-sort',sort===name ? (desc?'descending':'ascending') : 'none');
      button.title=`Sort by ${title}`;
      button.onclick = () => {
        desc = sort === name ? !desc : numeric(name);
        sort = name;
        offset = 0;
        render();
      };
      cell.replaceChildren(button);
    }
    head.append(cell);
  }
  const rows = result.toArray().slice(0, sql ? 500 : limit);
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const name of names) {
      const raw=row[name];
      const cell = el('td','');
      if (sql) {
        cell.textContent=raw==null?'NULL':String(raw);
        tr.append(cell);
        continue;
      }
      cell.dataset.label=labels[name] ?? fieldName(name);
      if (numeric(name)) cell.classList.add('numeric');
      const text=name==='fields' ? 'View details' : methodColumns.includes(name) && raw ? methodLabel(raw,row.__qualify,row.__overload) : display(name,raw);
      cell.textContent=text;
      if (raw!=null && name!=='fields') {
        if (methodColumns.includes(name)) cell.title=methodName(raw,true);
        else if (name==='start_ns') cell.title=timestamp(raw,true);
        else if (name.endsWith('_ms')) cell.title=`${raw} ms`;
        else if (name.endsWith('_bytes') || name==='bytes') cell.title=`${format(raw)} bytes`;
        else cell.title=String(raw);
      }
      if (page==='Method Profiling' && name==='method') {
        const link=el('button',text);
        expansion(link,()=>{
          const detail=el('tr','');
          detail.className='method-detail';
          const content=el('td','');
          content.colSpan=names.length;
          const panel=el('div','');
          content.append(panel);
          detail.append(content);
          tr.after(detail);
          return panel;
        },[row.method]);
        cell.replaceChildren(link);
        cell.className='method';
      }
      if (page==='Method Profiling' && name.endsWith('_pct')) {
        cell.classList.add('percent');
        cell.style.setProperty('--pct',`${row[name]}%`);
      }
      if (['thread_name','path','address','endpoint','class_name','method_name','first_frame','leaf_method'].includes(name)) cell.classList.add('resource');
      if (name==='fields') {
        const link=el('button',text);
        link.onclick=()=>inspect(row);
        cell.replaceChildren(link);
      }
      if (name === 'event_type' && page !== 'Event explorer') {
        const link = el('button',text);
        link.onclick = () => { $('#type').value = row[name]; $('#group').value = ''; navigate('Event explorer'); };
        cell.replaceChildren(link);
      }
      tr.append(cell);
    }
    body.append(tr);
  }
  $('table').replaceChildren(head, body);
  $('#scroll').scrollTop = 0;
  $('#scroll').scrollLeft = 0;
  $('#pager span').textContent = rows.length ? `Rows ${format(offset+1)}–${format(offset+rows.length)}` : sql ? 'No rows returned' : 'No matching events';
  $('#prev').disabled = sql || !offset;
  $('#next').disabled = sql || result.numRows <= limit;
}

function chart(rows, origin, width, io) {
  const bars = el('div','');
  bars.className = 'bars';
  const bins = Array.from({length:80},()=>[0,0]);
  for (const row of rows) bins[Number(row.bucket)] = io ? [Number(row.read_bytes),Number(row.written_bytes)] : [Number(row.n),0];
  const max = Math.max(...bins.map(([a,b])=>a+b),1);
  bins.forEach(([a,b],i) => {
    const bar = el('div','');
    bar.style.height = `${100*(a+b)/max}%`;
    if (b) {
      const writes=el('div','');
      writes.style.height=`${100*b/(a+b)}%`;
      bar.append(writes);
    }
    bar.title = `+${duration(i*width/1e6)} · ` + (io ? `${bytes(a)} read · ${bytes(b)} written` : `${format(a)} events`);
    bars.append(bar);
  });
  const title = el('h3',io ? 'Bytes by operation start time' : 'Event starts over time');
  if (io) {
    const legend = el('span','');
    legend.className='legend io-key';
    legend.append(el('span','Read'),el('span','Written'));
    title.append(legend);
  }
  const axis=el('div','');
  axis.className='lane-axis';
  for(let i=0;i<=80;i+=20) axis.append(el('span',`+${duration(i*width/1e6)}`));
  $('#chart').replaceChildren(title, bars,axis,
    el('p', `${timestamp(origin,true,3)} · ${duration(width/1e6)} per bar · Peak ${io ? bytes(max) : `${format(max)} events`}`));
}

async function render() {
  if (!ready) return;
  const token = ++generation;
  const sql = page === 'SQL console', timeline = page === 'Timeline';
  const view = views[page];
  $('#searchLabel').hidden = !view?.search;
  $('#searchLabel span').textContent = view?.search || '';
  $('#description').textContent = view?.description || '';
  $('#filters').hidden = sql;
  $('#groupLabel').hidden = page !== 'Event explorer';
  $('#sql').hidden = !sql;
  $('#chart').hidden = $('#results').hidden = true;
  $('#metrics').replaceChildren();
  $('#status').textContent = 'Running query…';
  try {
    let query;
    if (sql) {
      const text = $('textarea').value.trim().replace(/;\s*$/, '');
      query = `SELECT * FROM (${text}\n) AS result LIMIT 500`;
    } else {
      const from = ` FROM events${filters()}`;
      const extra = page==='Threads' ? 'max(start_ns + greatest(duration_ns,0)) AS last_end' : view?.extraStats;
      const stats = (await conn.query(`SELECT count(*) AS n, count(distinct event_type) AS types,
        count(distinct thread_name) AS threads, min(start_ns) AS first_ns, max(start_ns) AS last_ns
        ${extra ? `, ${extra}` : ''} ${from}`)).get(0);
      if (token !== generation) return;
      for (const [label,n] of view?.metrics?.(stats) ?? [['Events',stats.n],['Event types',stats.types],['Thread names',stats.threads]]) {
        const metric = el('section','');
        const isBytes=label.startsWith('Bytes ');
        const value=el('b',isBytes?bytes(n):format(n));
        if (isBytes) value.title=`${format(n)} bytes`;
        metric.append(el('small',isBytes?fieldName(label.slice(6)):label),value);
        $('#metrics').append(metric);
      }
      if (view?.types && !view.types.some(t=>eventTypes.includes(t))) {
        $('#status').textContent = `No ${page} events in this recording. Record ${view.types.join(', ')} to populate this view.`;
        return;
      }
      if (page==='Threads' && stats.first_ns!=null) {
        await swimlanes($('#chart'),conn,from,stats,()=>token===generation,name=>{
          $('#thread').value=name;
          refresh();
        });
        if (token!==generation) return;
      }
      if ((timeline || (view?.io && (stats.read_bytes || stats.written_bytes))) && stats.first_ns != null) {
        const width = Math.max(1,Math.ceil(Number(stats.last_ns-stats.first_ns+1n)/80));
        const bins = await conn.query(`SELECT (start_ns::HUGEINT - (${stats.first_ns}::HUGEINT)) // ${width} AS bucket,
          ${view?.io ? view.extraStats : 'count(*) AS n'} ${from} GROUP BY 1 HAVING bucket IS NOT NULL ORDER BY 1`);
        if (token !== generation) return;
        chart(bins.toArray(),stats.first_ns,width,view?.io);
        $('#chart').hidden = false;
      }
      if (page === 'CPU samples') {
        const traces = await conn.query(`SELECT stack_trace, count(*) AS samples ${from}
          AND stack_trace IS NOT NULL GROUP BY 1 ORDER BY samples DESC, 1 LIMIT 2000`);
        if (token !== generation) return;
        $('#chart').hidden = false;
        flameGraph($('#chart'),traces.toArray());
      }
      const group = page === 'Summary' ? 'event_type' : timeline ? '' : $('#group').value;
      const order = sort ? `"${sort}" ${desc ? 'DESC' : 'ASC'}` : view ? `${view.order} DESC` : group ? 'events DESC' : 'start_ns';
      const methodMatch = $('#search').value ? `AND contains(lower(method),lower(${quote($('#search').value)}))` : '';
      if (view) {
        const profiling = page==='Method Profiling';
        query = profiling ? methodQuery(from,methodMatch) : `SELECT ${view.select} ${from} GROUP BY ${view.group}`;
        if (view.methodColumn) query=withMethodLabels(query,view.methodColumn);
        query += ` ORDER BY ${order}, ${profiling?'inclusive_samples DESC, method':view.group}`;
      } else query =
        group ? `SELECT ${group}, count(*) AS events, sum(size_bytes)::BIGINT AS bytes,
        avg(duration_ns)/1e6 AS avg_ms, max(duration_ns)/1e6 AS max_ms
        ${from} GROUP BY 1 ORDER BY ${order}, 1` :
        `SELECT event_type, start_ns, duration_ns/1e6 AS duration_ms, thread_name, size_bytes, fields, stack_trace
        ${from} ORDER BY ${order}, rowid`;
      query += ` LIMIT ${limit+1} OFFSET ${offset}`;
    }
    const result = await conn.query(query);
    if (token !== generation) return;
    table(result,sql);
    $('#results').hidden = false;
    $('#status').textContent = '';
  } catch (err) { if (token === generation) $('#status').textContent = err.message; }
}

function refresh() { offset = 0; sort = ''; render(); }
function reset() {
  for (const input of document.querySelectorAll('#filters input,#filters select')) input.value = '';
  refresh();
}
function navigate(name) {
  $('#search').value='';
  page = name;
  populateTypes();
  $('h1').textContent = name;
  for (const btn of document.querySelectorAll('nav button')) {
    btn.classList.toggle('active',btn.dataset.page === page);
    if (btn.dataset.page===page) btn.setAttribute('aria-current','page');
    else btn.removeAttribute('aria-current');
  }
  refresh();
}
for (const name of Object.keys(views)) {
  const button = el('button',name);
  button.dataset.page = name;
  $('#analysis').append(button);
}
const icons = {
  Summary:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  'Event explorer':'M3 5h18M3 11h8M3 17h6 M19 15a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M18 18l4 4',
  Timeline:'M3 5v14h18 M7 8v6 M11 5v10 M15 10v3 M19 6v10',
  'SQL console':'M3 6l6 6-6 6 M12 18h9',
  'CPU samples':'M2 12h5l3-8 4 16 3-8h5',
  'Method Profiling':'M3 5h7v5H3z M14 14h7v5h-7z M6 10v6h8 M17 5h4 M17 8h4',
  Threads:'M3 5h10 M16 5h5 M3 12h4 M10 12h11 M3 19h14 M20 19h1',
  'File I/O':'M5 3h9l5 5v13H5z M14 3v6h5 M9 13h6 M9 17h4',
  'Socket I/O':'M3 7h18l-4-4 M21 17H3l4 4 M3 7v3 M21 17v-3',
  'Garbage collection':'M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',
  Allocations:'M12 2l10 5-10 5L2 7z M2 12l10 5 10-5 M2 17l10 5 10-5',
  'Locks & waits':'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3 M12 14v3',
  'JIT compilation':'M14 2L4 14h7l-1 8 10-12h-7z',
  Exceptions:'M12 3L2 21h20z M12 9v5 M12 17v.3',
  'Class Loading':'M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',
};
for (const btn of document.querySelectorAll('nav button')) {
  const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
  icon.setAttribute('viewBox','0 0 24 24');
  icon.setAttribute('aria-hidden','true');
  const line=document.createElementNS(icon.namespaceURI,'path');
  line.setAttribute('d',icons[btn.dataset.page]);
  icon.append(line);
  btn.prepend(icon);
  btn.onclick = () => navigate(btn.dataset.page);
}
$('#file').onchange = e => { load(e.target.files[0]); e.target.value = ''; };
document.ondragover = e => e.preventDefault();
document.ondrop = e => { e.preventDefault(); load(e.dataTransfer.files[0]); };
$('#filters').oninput = e => { if (e.target.tagName === 'INPUT') refresh(); };
$('#filters').onchange = e => { if (e.target.tagName === 'SELECT') refresh(); };
$('#reset').onclick = reset;
$('#prev').onclick = () => { offset -= limit; render(); };
$('#next').onclick = () => { offset += limit; render(); };
$('#run').onclick = refresh;

const params = new URLSearchParams(location.search);
if (params.has('example')) {
  const requested = params.get('view');
  navigate(Object.hasOwn(views,requested) ? requested : 'SQL console');
  $('textarea').value = `SELECT fields['region'] AS region, count(*) AS orders,
       sum(fields['amount']::BIGINT)::BIGINT AS total_amount
FROM events WHERE event_type = 'example.Order'
GROUP BY region ORDER BY region`;
  fetch('/example.jfr').then(async response => {
    if (!response.ok) throw Error('Example recording unavailable');
    if (!busy && !ready) await load(new File([await response.blob()], 'example.jfr'));
  }).catch(err => { $('#status').textContent = err.message; });
}
