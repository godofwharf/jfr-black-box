// Run via agent-browser eval on the loaded /?example recording.
(async () => {
  const $ = selector => document.querySelector(selector);
  const check = (condition, message) => { if (!condition) throw Error(message); };
  function waitFor(predicate) {
    return new Promise((resolve,reject) => {
      const watcher = new MutationObserver(checkState);
      function checkState() {
        if (predicate()) {
          watcher.disconnect();
          resolve();
        } else if ($('#status').textContent && !$('#status').textContent.startsWith('Running')) {
          watcher.disconnect();
          reject(Error($('#status').textContent));
        }
      }
      watcher.observe($('main'),{subtree:true,childList:true,attributes:true});
      checkState();
    });
  }
  async function open(page) {
    $(`[data-page="${page}"]`).click();
    await waitFor(()=>!$('#results').hidden && !$('#status').textContent);
    check(document.documentElement.scrollWidth<=innerWidth,`${page} overflow`);
  }
  for (const [page,amount] of [['File I/O',65536],['Socket I/O',18432]]) {
    await open(page);
    const totals = [...document.querySelectorAll('#metrics b')].map(b=>Number((b.title||b.textContent).replaceAll(',','').split(' ')[0]));
    check(totals[1]===amount && totals[2]===amount,`${page} byte counts: ${totals}`);
    check(!$('#chart').hidden && $('.bars>div>div'),`${page} missing chart`);
    $('#type').value = page==='File I/O' ? 'jdk.FileRead' : 'jdk.SocketRead';
    $('#type').dispatchEvent(new Event('change',{bubbles:true}));
    await waitFor(()=>!$('#results').hidden);
    check($('#metrics section:last-child b').textContent==='0 B',`${page} read filter`);
  }
  await open('Method Profiling');
  check($('.method button'),'No sampled method');
  const root=$('.method button');
  const scroll=$('#scroll').scrollTop;
  root.click();
  await waitFor(()=>!!$('.relations'));
  const detail=root.closest('tr').nextElementSibling;
  check(detail.classList.contains('method-detail') && $('#chart').hidden,'Expansion must be inline');
  const branch=detail.querySelector('button.frame');
  check(branch,'Missing expandable frames');
  branch.click();
  await waitFor(()=>!detail.querySelector('[aria-busy]'));
  const child=branch.nextElementSibling.querySelector('.frame');
  check(child && root.isConnected && branch.isConnected,'Lost a previous frame');
  check($('#scroll').scrollTop===scroll,'Expansion moved the table');
  branch.click();
  check(branch.nextElementSibling.hidden,'Branch did not collapse');
  branch.click();
  root.click();
  check(detail.hidden,'Root did not collapse');
  root.click();
  check(!detail.hidden && child.getClientRects().length,'Branch was not restored');
  await open('Exceptions');
  check($('table').textContent.includes('IllegalArgumentException'),'Missing exception');
  await open('Class Loading');
  check($('tbody tr'),'Missing class load');
  await open('Threads');
  const tracks = [...document.querySelectorAll('.tracks canvas')];
  check(tracks.some(c=>c.getAttribute('aria-label').includes('demo-file-worker')),'Missing file worker');
  check(tracks.some(c=>c.getAttribute('aria-label').includes('demo-socket-worker')),'Missing socket worker');
  const before = $('.lane-axis').textContent;
  $('.lane-tools button').click();
  await waitFor(()=>$('.lane-axis').textContent!==before);
  return 'I/O, filters, methods, exceptions, classes and swimlane zoom passed';
})()
