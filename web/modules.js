// Fetch decodes HTTP Content-Encoding automatically. Otherwise inflate the
// packaged gzip asset here, without requiring custom web server configuration.
export async function wasmResponse(url) {
  const response=await fetch(import.meta.env.PROD ? `${url}.gz` : url);
  if (!response.ok) throw Error(`Could not load ${url} (${response.status})`);
  const stream = import.meta.env.PROD && response.headers.get('content-encoding')!=='gzip'
    ? response.body.pipeThrough(new DecompressionStream('gzip')) : response.body;
  return new Response(stream,{headers:{'Content-Type':'application/wasm'}});
}
