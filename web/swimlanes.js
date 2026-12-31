import {threadKey} from './analysis.js';

const colors = {
  Other:'#9caec0', Compilation:'#8b7dce', Sleep:'#4978ba', Park:'#8a5bad',
  Monitor:'#df8752', File:'#078979', Socket:'#038bc5', Sample:'#d04c67',
};
const buckets = 640, pageSize = 20;
const category = `CASE
  WHEN event_type IN ('jdk.ExecutionSample','jdk.NativeMethodSample') THEN 'Sample'
  WHEN event_type IN ('jdk.FileRead','jdk.FileWrite','jdk.FileForce') THEN 'File'
  WHEN event_type IN ('jdk.SocketRead','jdk.SocketWrite') THEN 'Socket'
  WHEN event_type IN ('jdk.JavaMonitorEnter','jdk.JavaMonitorWait') THEN 'Monitor'
  WHEN event_type='jdk.ThreadPark' THEN 'Park'
  WHEN event_type='jdk.ThreadSleep' THEN 'Sleep'
  WHEN event_type='jdk.Compilation' THEN 'Compilation'
  ELSE 'Other' END`;

function node(tag, text, cls) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (cls) element.className = cls;
  return element;
}

function button(text, click, disabled=false) {
  const btn = node('button',text);
  btn.onclick = click;
  btn.disabled = disabled;
  return btn;
}

function elapsed(ns) {
  const n = Number(ns);
  if (n >= 1e9) return `${+(n/1e9).toFixed(3)} s`;
  if (n >= 1e6) return `${+(n/1e6).toFixed(3)} ms`;
  if (n >= 1e3) return `${+(n/1e3).toFixed(2)} µs`;
  return `${n} ns`;
}

// Fetch a bounded set of tracks, grouping starts at the same horizontal position.
// Requery on zoom so a long wait that began before the visible window stays visible.
export async function swimlanes(container, conn, from, stats, active, selectThread) {
  const origin = stats.first_ns;
  const duration = stats.last_end - origin + 1n;
  let offset = 0, left = 0n, width = duration, revision = 0;

  async function draw() {
    const request = ++revision;
    const start = origin+left, end = start+width;
    const query = `WITH activity AS (
      SELECT thread_name, ${threadKey} AS tid, ${category} AS kind, start_ns,
        start_ns + greatest(duration_ns,0) AS finish ${from} AND start_ns IS NOT NULL
    ), selected AS (
      SELECT thread_name,tid,count(*) AS n, count(*) OVER () AS total
      FROM activity GROUP BY 1,2 ORDER BY n DESC,thread_name,tid LIMIT ${pageSize} OFFSET ${offset}
    ), spans AS (
      SELECT thread_name,tid,kind,
        floor((greatest(start_ns,${start}) - (${start})) * ${buckets}.0 / ${width})::INTEGER AS x,
        ceil((least(max(finish),${end}) - (${start})) * ${buckets}.0 / ${width})::INTEGER AS x2,
        count(*) AS hits FROM activity JOIN selected USING(thread_name,tid)
      WHERE start_ns < ${end} AND finish >= ${start} GROUP BY 1,2,3,4
    ) SELECT * FROM selected LEFT JOIN spans USING(thread_name,tid) ORDER BY n DESC,thread_name,tid,x`;
    const result = await conn.query(query);
    if (!active() || request !== revision) return;
    const tracks = new Map();
    for (const row of result.toArray()) {
      const key = JSON.stringify([row.thread_name,row.tid]);
      if (!tracks.has(key)) tracks.set(key,{row,spans:[]});
      if (row.kind) tracks.get(key).spans.push(row);
    }
    if (!tracks.size) return;
    const total = Number(result.get(0).total);
    const head = node('div',null,'lane-tools');
    const update = () => draw().catch(err => { if (active()) container.textContent = err.message; });
    function zoom(fraction) {
      const center = left + BigInt(Math.floor(Number(width)*fraction));
      width = width > 4n ? width/4n : 1n;
      left = center - width/2n;
      if (left < 0n) left = 0n;
      if (left+width > duration) left = duration-width;
      update();
    }
    head.append(node('h3','Thread swimlanes'),
      button('Zoom in',()=>zoom(0.5),width===1n),
      button('Reset zoom',()=>{ left=0n; width=duration; update(); },width===duration),
      button('←',()=>{offset-=pageSize;update();},!offset),
      node('span',`${offset+1}–${offset+tracks.size} of ${total}`),
      button('→',()=>{offset+=pageSize;update();},offset+tracks.size>=total));
    const legend = node('div',null,'legend');
    for (const [kind,color] of Object.entries(colors)) {
      const item = node('span',kind);
      item.style.setProperty('--key',color);
      legend.append(item);
    }
    const grid = node('div',null,'tracks');
    const axis = node('div',null,'lane-axis');
    for (let i=0n;i<=4n;i++) axis.append(node('span',elapsed(left+width*i/4n)));
    grid.append(node('small','ELAPSED'),axis);
    const info = node('p','Hover over a span for event counts. Narrow spans share a time bucket.','lane-info');
    for (const {row,spans} of tracks.values()) {
      const label = button(row.thread_name,()=>selectThread(row.thread_name));
      label.title = `${row.thread_name} · ${row.tid} · ${row.n} events`;
      label.append(node('small',row.tid));
      const canvas = node('canvas');
      canvas.width=buckets*2;
      canvas.height=56;
      canvas.setAttribute('aria-label',label.title);
      const ctx=canvas.getContext('2d');
      for (const span of spans) {
        ctx.fillStyle=colors[span.kind];
        const y = span.kind==='Sample' ? 2 : span.kind==='Other' ? 36 : 15;
        ctx.fillRect(span.x*2,y,Math.max(3,(span.x2-span.x)*2),span.kind==='Other'?12:20);
      }
      const position = e => e.offsetX/canvas.clientWidth;
      canvas.onmousemove = e => {
        const x = position(e)*buckets;
        const hits=spans.filter(s=>s.x<=x && Math.max(s.x+1.5,s.x2)>x);
        info.textContent = `${row.thread_name} · +${elapsed(left+BigInt(Math.floor(position(e)*Number(width))))} · `+
          (hits.map(s=>`${s.kind} × ${s.hits}`).join(', ') || 'No recorded activity');
      };
      canvas.onclick=e=>zoom(position(e));
      grid.append(label,canvas);
    }
    container.replaceChildren(head,legend,info,grid);
    container.hidden = false;
  }
  await draw();
}
