// Evaluate with agent-browser after import. Report only layout and counts, never event data.
(async () => {
  const $ = selector => document.querySelector(selector);
  function settled() {
    return new Promise(resolve => {
      const observer=new MutationObserver(check);
      observer.observe($('#status'),{childList:true});
      function check() {
        if (!$('#status').textContent.startsWith('Running')) {
          observer.disconnect();
          resolve();
        }
      }
      check();
    });
  }
  const pages={};
  for (const button of document.querySelectorAll('nav button')) {
    const name=button.dataset.page;
    button.click();
    await settled();
    const status=$('#status').textContent;
    if (status.startsWith('No ') && status.includes('in this recording')) {
      pages[name]='No events recorded';
      continue;
    }
    if (status || $('#results').hidden) throw Error(`${name} failed`);
    const rows=[...document.querySelectorAll('tbody tr')];
    const widths=$('#scroll');
    const overflow=widths.scrollWidth-widths.clientWidth;
    if (document.documentElement.scrollWidth>innerWidth) throw Error(`${name}: page overflow`);
    if (name!=='SQL console' && $('table').firstChild.textContent.includes('_')) throw Error(`${name}: raw headings`);
    if (name==='Event explorer' && rows.length) {
      $('tbody tr td:last-child button').click();
      if (!$('#inspect').open || !$('#inspectBody dd')) throw Error('Missing event details');
      $('#inspect button').click();
    }
    if (name==='Method Profiling') {
      const methods=[...document.querySelectorAll('td.method button')];
      if (methods.some(b=>/\[|;/.test(b.textContent.replaceAll('[]','')))) throw Error('Raw JVM descriptor');
      pages.methodLabels={qualified:methods.filter(b=>b.textContent.includes('.')).length,
        withArguments:methods.filter(b=>b.textContent.includes('(')).length};
    }
    pages[name]=[rows.length,overflow,Math.max(0,...rows.map(row=>row.offsetHeight))];
  }
  return pages;
})()
