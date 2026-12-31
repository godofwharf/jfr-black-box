// Ship a single compressed copy of each module, even on plain static servers.
import {readdir,readFile,writeFile,unlink} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';

const dist = new URL('../dist/',import.meta.url);
for (const name of await readdir(dist,{recursive:true})) {
  if (!name.endsWith('.wasm')) continue;
  const path = new URL(name,dist);
  const data = gzipSync(await readFile(path),{level:9});
  await writeFile(new URL(`${name}.gz`,dist),data);
  await unlink(path);
  console.log(`${name}.gz: ${data.length.toLocaleString('en-US')} bytes`);
}
