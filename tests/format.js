import test from 'node:test';
import assert from 'node:assert/strict';
import {methodLabels,methodName,className,bytes,duration,timestamp} from '../web/format.js';

test('method names use the least qualification needed',()=>{
  const signatures=[
    'org.app.Client.fetch(Ljava/lang/String;)V',
    'java.io.FileInputStream.read()I',
    'java.io.FileInputStream.read([BII)I',
    'java.io.InputStream.read()I',
    'org.app.Task.run()V',
    'org.app.Task.run(Ljava/lang/String;[[I[Ljava/util/Map;)V',
    'org.app.Worker.waitFor(J)V',
    'org.app.Worker.waitFor(J)V',
  ];
  assert.deepEqual(signatures.map(methodLabels(signatures)),[
    'fetch','FileInputStream.read()','FileInputStream.read(byte[], int, int)','InputStream.read',
    'run()','run(String, int[][], Map[])','waitFor','waitFor',
  ]);
  assert.equal(methodName('org.app.Parser.parse(Ljava/lang/String;Z)[Ljava/lang/Object;',true),
    'org.app.Parser.parse(java.lang.String, boolean) → java.lang.Object[]');
  assert.equal(methodName('[unknown]'),'[unknown]');
  assert.equal(className('[[Ljava.lang.String;'),'String[][]');
});

test('duration and size units',()=>{
  assert.equal(bytes(65536n),'64 KiB');
  assert.equal(duration(0.000042),'42 ns');
  assert.equal(duration(0.023),'23 µs');
  assert.equal(duration(1500),'1.5 s');
});

test('timestamps use system local time, including fractional offsets and daylight saving',()=>{
  const previous=process.env.TZ;
  try {
    const ns=1300000000123456789n;
    process.env.TZ='Asia/Kolkata';
    assert.equal(timestamp(ns),'12:36:40.123456');
    assert.equal(timestamp(ns,true),'2011-03-13 12:36:40.123456789 UTC+05:30');
    assert.equal(timestamp(ns,true,3),'2011-03-13 12:36:40.123 UTC+05:30');
    process.env.TZ='America/New_York';
    assert.equal(timestamp(ns-600000000000n,true),'2011-03-13 01:56:40.123456789 UTC-05:00');
    assert.equal(timestamp(ns,true),'2011-03-13 03:06:40.123456789 UTC-04:00');
    assert.equal(timestamp(0n,true),'1969-12-31 19:00:00.000000000 UTC-05:00');
  } finally {
    if (previous===undefined) delete process.env.TZ;
    else process.env.TZ=previous;
  }
});
