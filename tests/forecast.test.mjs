import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {readForecast,runForecast} from '../src/forecast.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`CREATE TABLE samples(slot TEXT PRIMARY KEY,fetched_at TEXT,local_date TEXT,
  weekday INTEGER,hour INTEGER,minute INTEGER,count INTEGER,status TEXT,detail TEXT);`);
const schema=readFileSync(new URL('../migrations/0001_forecast_trial.sql',import.meta.url),'utf8');
sqlite.exec(schema);
sqlite.exec(schema);
const DB={
 prepare(sql){
  return {all:()=>({results:sqlite.prepare(sql).all()}),bind(...args){return {
   all:()=>({results:sqlite.prepare(sql).all(...args)}),
   run:()=>sqlite.prepare(sql).run(...args),
  };}};
 },
 batch:async statements=>statements.map(s=>s.all()),
};
const env={DB}, minute=60000, day=1440*minute;
const at=(date,h,m)=>Date.parse(date+'T00:00:00+08:00')+(h*60+m)*minute;
const today='2026-12-16', issue=at(today,14,0);
const put=sqlite.prepare('INSERT INTO samples VALUES(?,?,?,?,?,?,?,?,NULL)');
function sample(date,h,m,value,delay=20,status='ok'){
 const t=at(date,h,m);
 put.run(new Date(t).toISOString(),new Date(t+delay*1000).toISOString(),date,new Date(date+'T12:00:00Z').getUTCDay(),h,m,value,status);
}
for (const date of ['2026-11-25','2026-12-02','2026-12-09']){
 for (const m of [30,35,40,45,50,55]){
  sample(date,13,m,20);
  sample(date,14,m,30);
 }
}
sample(today,13,45,40,20*60); // Available after issue; excluded.
sample(today,13,50,36);
sample(today,13,55,44);
sample(today,14,0,100);
assert.equal(await readForecast(env,issue).then(r=>r.current),null);
await runForecast(env,issue,issue+5*minute); // Delayed beyond the publication window.
assert.equal(await readForecast(env,issue).then(r=>r.current),null);
await runForecast(env,issue,issue);
await runForecast(env,issue,issue+minute);
let forecast=(await readForecast(env,issue)).current;
assert.equal(forecast.historical,30);
assert.equal(forecast.candidate,40);
assert.equal(forecast.mode,'trial');
assert.equal(forecast.confidence,null);
assert.equal(sqlite.prepare('SELECT count(*) AS n FROM forecast_trial').get().n,1);
for(const m of [30,35,40,45,50,55])sample(today,14,m,m===55?null:42,20,m===55?'unavailable':'ok');
await runForecast(env,issue+60*minute,issue+60*minute);
assert.equal((await readForecast(env,issue)).current.actual,null);
await runForecast(env,issue+90*minute,issue+90*minute);
assert.equal((await readForecast(env,issue)).current.actual,42);
assert.equal((await readForecast(env,issue+90*minute)).review.candidate_mae,2);
assert.equal(await readForecast({DB,CLOSED_DATES:today},issue),null);

// Simulate a completed trial where the original model has lower MAE.
sqlite.prepare('DELETE FROM forecast_trial').run();
const seed=sqlite.prepare(`INSERT INTO forecast_trial VALUES(?,?,870,30,50,'trial',31,NULL,0,0)`);
for(let offset=1;offset<=14;offset++){
 const date=new Date(issue-offset*day+8*60*minute).toISOString().slice(0,10);
 for(let n=0;n<8;n++)seed.run(issue-offset*day+n*30*minute,date);
}
await runForecast(env,issue,issue);
forecast=(await readForecast(env,issue)).current;
assert.equal(forecast.mode,'historical');
assert.equal(forecast.rolled_back,1);
assert.equal(forecast.confidence,1);
assert.equal(forecast.confidence_n,112);
assert.equal(forecast.candidate,40);
assert.equal((await readForecast(env,issue+30*minute)).current,null);
console.log('PASS: live forecast, publication cutoff, confidence, delayed grading, shadow comparison and rollback');
