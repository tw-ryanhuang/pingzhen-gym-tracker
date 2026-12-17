import {analyseHistory} from './history.js';
import {EFFECTIVE_SAMPLES} from './readings.js';
import {statisticsConfig} from './statistics-config.js';

const minute = 60000;
const day = 1440 * minute;
const halfHour = 30 * minute;
const localTime = ms => new Date(ms + 8 * 60 * minute);
const localDate = ms => localTime(ms).toISOString().slice(0, 10);
const closedDates = env => (env.CLOSED_DATES || '').split(',').map(s => s.trim());
const bucket = '(hour*2+CAST(minute/30 AS INTEGER))';
const clockMinute = '(hour*60+minute)';
const closeness = 10;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function scoreboard(db, issue) {
  return db.prepare(`SELECT count(*) AS n, count(DISTINCT local_date) AS days,
    avg(abs(candidate-actual)) AS candidate_mae, avg(abs(historical-actual)) AS historical_mae,
    avg(candidate-actual) AS candidate_bias, avg(historical-actual) AS historical_bias,
    avg(abs(candidate-actual)<=?) AS candidate_confidence,
    avg(abs(historical-actual)<=?) AS historical_confidence
    FROM forecast_trial WHERE issue_ms>=? AND issue_ms<? AND actual IS NOT NULL AND candidate IS NOT NULL`)
    .bind(closeness, closeness, issue - 28 * day, issue);
}

async function grade(db, issue, today) {
  await db.prepare(EFFECTIVE_SAMPLES + `
    , outcomes AS (
      SELECT local_date, ${bucket}*30 AS target_minute, avg(effective_count) AS actual
      FROM effective_samples WHERE local_date BETWEEN ? AND ?
      AND hour>=6 AND hour<22 AND effective_status='ok' AND effective_count>0
      GROUP BY local_date, target_minute HAVING count(*)>=5
    )
    UPDATE forecast_trial SET actual=outcomes.actual FROM outcomes
    WHERE forecast_trial.local_date=outcomes.local_date
    AND forecast_trial.target_minute=outcomes.target_minute
    AND forecast_trial.issue_ms>=? AND forecast_trial.issue_ms<=?
    AND forecast_trial.actual IS NULL`)
    .bind(localDate(issue - 3 * day), today, issue - 3 * day, issue - 70 * minute).run();
}

export async function runForecast(env, scheduledTime, now = Date.now()) {
  const cronSlot = 5 * minute;
  const issue = Math.floor(scheduledTime / cronSlot) * cronSlot;
  // Keep one immutable issue per half-hour; delayed invocations do not reconstruct a live forecast.
  if (issue % halfHour !== 0 || now < issue || now - issue > 4 * minute) return;
  const local = localTime(issue), today = localDate(issue);
  const current = local.getUTCHours()*60 + local.getUTCMinutes();
  const target = current + 30;
  if (current < 330 || current > 1350) return;
  const db = env.DB;
  await grade(db, issue, today);
  if (target >= 1320 || closedDates(env).includes(today)) return;

  const since = localDate(issue - 55 * day);
  const [daily, points, result, fallback] = await db.batch([
    db.prepare(EFFECTIVE_SAMPLES + ` SELECT local_date,${bucket} AS bucket,avg(effective_count) AS mean
      FROM effective_samples WHERE local_date>=? AND local_date<? AND hour>=6 AND hour<22
      AND effective_status='ok' AND effective_count>0 GROUP BY local_date,bucket HAVING count(*)>=5`).bind(since, today),
    db.prepare(EFFECTIVE_SAMPLES + ` SELECT local_date,${clockMinute} AS minute,effective_count AS count,effective_at AS available
      FROM effective_samples WHERE local_date BETWEEN ? AND ? AND weekday=? AND hour>=6 AND hour<22
      AND ${clockMinute}>=? AND ${clockMinute}<? AND effective_status='ok' AND effective_count>0`)
      .bind(since, today, local.getUTCDay(), current-15, current),
    scoreboard(db, issue),
    db.prepare('SELECT 1 FROM forecast_trial WHERE rolled_back=1 LIMIT 1'),
  ]);
  const accepted = analyseHistory(daily.results, {now:issue, start:360, end:1320, closedDates:closedDates(env), ...statisticsConfig})
    .baseline.filter(row => row.weekday === local.getUTCDay());
  const reference = accepted.filter(row => row.bucket === target/30).map(row => row.mean);
  if (reference.length < 3) return;
  const historical = median(reference);
  const residuals = [];
  for (const live of points.results) {
    if (live.local_date !== today) continue;
    const available = Date.parse(live.available);
    if (!Number.isFinite(available) || available < issue-15*minute || available > issue) continue;
    const days = new Set(accepted.filter(r => r.bucket===Math.floor(live.minute/30)).map(r => r.local_date));
    const normals = points.results.filter(r => r.minute===live.minute && days.has(r.local_date)).map(r => r.count);
    if (normals.length>=3) residuals.push(live.count - median(normals));
  }
  const candidate = residuals.length>=2 ? Math.max(0,historical+0.5*median(residuals)) : null;
  const score = result.results[0];
  const improves = score.candidate_mae < score.historical_mae;
  const rolledBack = fallback.results.length>0 || (score.days>=14 && score.n>=100 && !improves);
  const mode = !rolledBack && candidate!==null ? 'trial' : 'historical';
  // The paired calibration set has live inputs. Show coverage only for comparable cases.
  const confidence = score.days>=5 && score.n>=30 && candidate!==null
    ? (mode==='trial' ? score.candidate_confidence : score.historical_confidence) : null;
  await db.prepare(`INSERT INTO forecast_trial
    (issue_ms,local_date,target_minute,historical,candidate,mode,confidence,confidence_n,rolled_back)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(issue_ms) DO NOTHING`)
    .bind(issue,today,target,historical,candidate,mode,confidence,score.n,Number(rolledBack)).run();
}

export async function readForecast(env, now) {
  if (closedDates(env).includes(localDate(now))) return null;
  const db = env.DB;
  const issue = Math.floor(now / halfHour) * halfHour;
  const [current, review] = await db.batch([
    db.prepare('SELECT * FROM forecast_trial WHERE issue_ms=?').bind(issue),
    scoreboard(db, now),
  ]);
  return {current:current.results[0] ?? null, review:review.results[0] ?? null, closeness};
}
