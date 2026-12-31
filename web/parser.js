import {wasmResponse} from './modules.js';

// Require acknowledgement so slow database inserts bound the queue to one batch.
function send(data, count, chunk) {
  return new Promise(resolve => {
    self.onmessage = resolve;
    postMessage({data, chunk, count}, [data.buffer]);
  });
}

async function parse(file) {
  const {instance} = await WebAssembly.instantiateStreaming(wasmResponse('/jfr_black_box.wasm'));
  const wasm = instance.exports;
  const decoder = new TextDecoder();
  let pos = 0, chunk = 0;
  if (!file.size) throw Error('Empty recording');
  while (pos < file.size) {
    const header = new DataView(await file.slice(pos, pos+68).arrayBuffer());
    if (header.byteLength !== 68 || header.getUint32(0) !== 0x464c5200) throw Error(`Invalid JFR header at byte ${pos}`);
    const size = Number(header.getBigUint64(8));
    if (size < 68 || size > file.size-pos || size > 256*1024*1024) throw Error(`Invalid, truncated or oversized chunk at byte ${pos}`);
    const ptr = wasm.allocate(size);
    const bytes = await file.slice(pos, pos+size).arrayBuffer();
    new Uint8Array(wasm.memory.buffer, ptr, size).set(new Uint8Array(bytes));
    chunk++;
    while (true) {
      const count = wasm.next_batch(chunk);
      if (!count) break;
      const data = new Uint8Array(wasm.memory.buffer, wasm.output(), wasm.output_len()).slice();
      if (count < 0) throw Error(decoder.decode(data));
      await send(data, count, chunk);
    }
    pos += size;
  }
  postMessage({done:true});
}
self.onmessage = ({data}) => parse(data)
  .catch(e => postMessage({error:e.message || String(e)}));
