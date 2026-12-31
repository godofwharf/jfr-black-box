// Presentation only: grouping, filters and sorting keep the original DuckDB values.
export const labels = {
  event_type:'Event type', events:'Events', bytes:'Recorded size', size_bytes:'Size',
  start_ns:'Start (local)', duration_ms:'Duration', total_ms:'Total time', avg_ms:'Average',
  max_ms:'Longest', p95_ms:'95th percentile', thread_name:'Thread', thread_id:'Thread ID',
  fields:'Details', stack_trace:'Stack trace', leaf_method:'Leaf method', method_name:'Compiled method',
  class_name:'Class', sampled_bytes:'Estimated size', object_bytes:'Object size', code_bytes:'Code size',
  self_samples:'Self samples', self_pct:'Self %', inclusive_samples:'Inclusive samples',
  inclusive_pct:'Inclusive %', first_frame:'First frame', throws:'Throws', transfer_bytes:'Transferred',
  endpoint:'Remote endpoint', path:'File path', tier:'Tier',
};

const number = new Intl.NumberFormat('en-US',{maximumFractionDigits:2});
export const count = n => number.format(n);
export function bytes(value) {
  let n = Number(value), i = 0;
  const units = ['B','KiB','MiB','GiB','TiB','PiB','EiB'];
  while (Math.abs(n)>=1024 && i<units.length-1) { n/=1024; i++; }
  return `${count(n)} ${units[i]}`;
}
export function duration(ms) {
  const n = Number(ms), a = Math.abs(n);
  if (a >= 60000) return `${count(n/60000)} min`;
  if (a >= 1000) return `${count(n/1000)} s`;
  if (a >= 1 || a===0) return `${count(n)} ms`;
  if (a >= 0.001) return `${count(n*1000)} µs`;
  return `${count(n*1e6)} ns`;
}
export function timestamp(ns,full=false,precision=full?9:6) {
  const ticks = BigInt(ns);
  const fraction = ((ticks % 1000000000n)+1000000000n)%1000000000n;
  // Date supplies the system-local clock and the offset at the recorded instant.
  // Keep the subsecond part in BigInt so Date's millisecond precision loses nothing.
  const date = new Date(Number((ticks-fraction)/1000000n));
  const pad = n => String(n).padStart(2,'0');
  const clock = [date.getHours(),date.getMinutes(),date.getSeconds()].map(pad).join(':');
  const time = `${clock}.${String(fraction).padStart(9,'0').slice(0,precision)}`;
  if (!full) return time;
  const day = `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}`;
  const offset = -date.getTimezoneOffset();
  const zone = `UTC${offset<0?'-':'+'}${pad(Math.floor(Math.abs(offset)/60))}:${pad(Math.abs(offset)%60)}`;
  return `${day} ${time} ${zone}`;
}

const types = {Z:'boolean',B:'byte',S:'short',C:'char',I:'int',J:'long',F:'float',D:'double',V:'void'};
function descriptor(text,qualified=false) {
  const result = [];
  let i=0;
  while (i<text.length) {
    const start=i;
    while (text[i]==='[') i++;
    const dimensions=i-start;
    const code=text[i++];
    let name=types[code];
    if (code==='L') {
      const end=text.indexOf(';',i);
      if (end<0) return null;
      const type = text.slice(i,end).replaceAll('/','.');
      name=qualified ? type : type.split('.').pop();
      i=end+1;
    }
    if (!name) return null;
    result.push(name+'[]'.repeat(dimensions));
  }
  return result;
}
export function className(raw) {
  if (raw.startsWith('[')) return descriptor(raw)?.[0] ?? raw;
  return raw.replace(/[./]0x[0-9a-f]+$/i,'').split(/[/.]/).pop() || raw;
}
export function methodName(raw,full=false) {
  const open=raw.indexOf('(');
  const path=open<0 ? raw : raw.slice(0,open);
  const dot=path.lastIndexOf('.');
  if (!full) return path.slice(dot+1);
  if (open<0) return path;
  const close=raw.indexOf(')',open);
  const args=close<0 ? null : descriptor(raw.slice(open+1,close),true);
  const result=close<0 ? null : descriptor(raw.slice(close+1),true);
  if (!args || !result?.length) return raw;
  return `${path}(${args.join(', ')}) → ${result[0]}`;
}
export function methodLabel(raw,qualify=false,overloaded=false) {
  const path=raw.split('(',1)[0];
  const dot=path.lastIndexOf('.');
  const owner=qualify && dot>=0 ? `${className(path.slice(0,dot))}.` : '';
  const name=owner+methodName(raw);
  if (!overloaded || raw.length===path.length) return name;
  const close=raw.indexOf(')',path.length);
  const args=close<0 ? null : descriptor(raw.slice(path.length+1,close));
  return args ? `${name}(${args.join(', ')})` : name;
}

// Repeated observations of the same signature do not create a name collision.
export function methodLabels(methods) {
  const owners = new Map(), signatures = new Map(), duplicates = new Set(), overloads = new Set();
  for (const raw of methods) {
    const name=methodName(raw), path=raw.split('(',1)[0];
    if (owners.has(name) && owners.get(name)!==path) duplicates.add(name);
    if (signatures.has(path) && signatures.get(path)!==raw) overloads.add(path);
    owners.set(name,path);
    signatures.set(path,raw);
  }
  return raw=>methodLabel(raw,duplicates.has(methodName(raw)),overloads.has(raw.split('(',1)[0]));
}
export function eventName(raw) {
  if (!raw.startsWith('jdk.')) return raw;
  return raw.slice(4).replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2').replace(/([a-z\d])([A-Z])/g,'$1 $2');
}
export function fieldName(raw) {
  return raw.replaceAll('_',' ').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/^./,s=>s.toUpperCase());
}
export function display(name,value) {
  if (value==null) return '—';
  if (name==='event_type') return eventName(value);
  if (name==='start_ns') return timestamp(value);
  if (name==='thread_id') return value.replace(/^java:/,'Java #').replace(/^os:/,'OS #');
  if (name==='class_name') return className(value);
  if (['method','method_name','leaf_method','first_frame'].includes(name)) return methodName(value);
  if (name.endsWith('_ms')) return duration(value);
  if (name.endsWith('_pct')) return `${count(value)}%`;
  if (name.endsWith('_bytes') || name==='bytes') return bytes(value);
  if (typeof value==='bigint' || typeof value==='number') return count(value);
  return String(value);
}
