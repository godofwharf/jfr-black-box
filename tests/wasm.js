import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {tableFromIPC} from 'apache-arrow';

const {instance} = await WebAssembly.instantiate(readFileSync('web/public/jfr_black_box.wasm'));
const wasm = instance.exports;
const file = readFileSync(process.argv[2]);
const decoder = new TextDecoder();
let pos = 0, chunks = 0;
while (pos < file.length) {
  const size = Number(file.readBigUInt64BE(pos+8));
  const ptr = wasm.allocate(size);
  new Uint8Array(wasm.memory.buffer, ptr, size).set(file.subarray(pos, pos+size));
  let count = 0, total = 0;
  while (true) {
    const n = wasm.next_batch(chunks+1);
    if (!n) break;
    const data = new Uint8Array(wasm.memory.buffer, wasm.output(), wasm.output_len()).slice();
    if (n < 0) throw Error(decoder.decode(data));
    const rows = tableFromIPC(data);
    assert.equal(rows.numRows,n);
    for (const row of rows) {
      assert.equal(row.chunk_id,chunks+1);
      if (row.event_type !== 'example.Order') continue;
      assert.match(row.stack_trace,/Fixture\.main/);
      assert.equal(row.thread_name, 'main');
      assert.ok(BigInt(row.start_ns) > 0n);
      total += Number(row.fields.amount);
      count++;
    }
  }
  assert.equal(count, 10000);
  assert.equal(total, 49995000);
  pos += size;
  chunks++;
}
assert.equal(chunks, Number(process.argv[3]));
console.log(`Wasm: ${chunks} chunks matched`);
