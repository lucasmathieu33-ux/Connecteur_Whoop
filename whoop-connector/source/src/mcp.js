// Stateless MCP server (Streamable HTTP, JSON responses).
import { get, list, WhoopError } from './whoop.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const DAY = 86400000;
const round = (v, d = 0) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const hours = (ms) => (ms == null ? null : round(ms / 3600000, 2));
const minutes = (ms) => (ms == null ? null : round(ms / 60000));
const mean = (values, d = 0) => {
  const v = values.filter((x) => x != null);
  return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, d) : null;
};

function offsetMs(tz) {
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(tz || '');
  return m ? (m[1] === '-' ? -1 : 1) * (m[2] * 60 + +m[3]) * 60000 : 0;
}
const local = (iso, tz) => (iso ? new Date(Date.parse(iso) + offsetMs(tz)).toISOString().slice(0, 16).replace('T', ' ') : null);

const asleep = (s) => {
  const t = s?.score?.stage_summary;
  return t ? t.total_light_sleep_time_milli + t.total_slow_wave_sleep_time_milli + t.total_rem_sleep_time_milli : null;
};
const needed = (s) => {
  const n = s?.score?.sleep_needed;
  return n ? n.baseline_milli + n.need_from_sleep_debt_milli + n.need_from_recent_strain_milli + n.need_from_recent_nap_milli : null;
};

async function summary(env, { days: count }) {
  const start = new Date(Date.now() - count * DAY);
  const [cycles, recoveries, sleeps] = await Promise.all([
    list(env, '/v2/cycle', start),
    list(env, '/v2/recovery', start),
    list(env, '/v2/activity/sleep', start),
  ]);
  const recByCycle = new Map(recoveries.map((r) => [r.cycle_id, r]));
  const sleepById = new Map(sleeps.map((s) => [s.id, s]));
  const days = cycles.map((c) => {
    const r = recByCycle.get(c.id);
    const s = sleepById.get(r?.sleep_id) || sleeps.find((x) => x.cycle_id === c.id && !x.nap);
    // A cycle starts when you fall asleep: its day is the wake-up day.
    const day = s ? local(s.end, s.timezone_offset) : local(new Date(Date.parse(c.start) + 6 * 3600000).toISOString(), c.timezone_offset);
    return {
      date: day.slice(0, 10),
      in_progress: !c.end,
      recovery_pct: round(r?.score?.recovery_score),
      hrv_ms: round(r?.score?.hrv_rmssd_milli, 1),
      resting_hr: round(r?.score?.resting_heart_rate),
      spo2_pct: round(r?.score?.spo2_percentage, 1),
      skin_temp_c: round(r?.score?.skin_temp_celsius, 1),
      ...(r?.score?.user_calibrating ? { calibrating: true } : {}),
      sleep_h: hours(asleep(s)),
      sleep_needed_h: hours(needed(s)),
      sleep_performance_pct: round(s?.score?.sleep_performance_percentage),
      strain: round(c.score?.strain, 1),
      energy_kcal: round(c.score?.kilojoule == null ? null : c.score.kilojoule / 4.184),
    };
  });
  const done = days.filter((d) => !d.in_progress);
  return {
    days,
    averages: {
      recovery_pct: mean(days.map((d) => d.recovery_pct)),
      hrv_ms: mean(days.map((d) => d.hrv_ms), 1),
      resting_hr: mean(days.map((d) => d.resting_hr), 1),
      sleep_h: mean(days.map((d) => d.sleep_h), 2),
      strain_completed_days: mean(done.map((d) => d.strain), 1),
    },
  };
}

async function sleepDetail(env, { days }) {
  const rows = await list(env, '/v2/activity/sleep', new Date(Date.now() - days * DAY));
  return {
    nights: rows.map((s) => {
      const t = s.score?.stage_summary;
      return {
        start: local(s.start, s.timezone_offset),
        end: local(s.end, s.timezone_offset),
        nap: !!s.nap,
        state: s.score_state,
        sleep_h: hours(asleep(s)),
        needed_h: hours(needed(s)),
        in_bed_h: hours(t?.total_in_bed_time_milli),
        light_h: hours(t?.total_light_sleep_time_milli),
        deep_h: hours(t?.total_slow_wave_sleep_time_milli),
        rem_h: hours(t?.total_rem_sleep_time_milli),
        awake_min: minutes(t?.total_awake_time_milli),
        cycles: t?.sleep_cycle_count ?? null,
        disturbances: t?.disturbance_count ?? null,
        debt_h: hours(s.score?.sleep_needed?.need_from_sleep_debt_milli),
        performance_pct: round(s.score?.sleep_performance_percentage),
        consistency_pct: round(s.score?.sleep_consistency_percentage),
        efficiency_pct: round(s.score?.sleep_efficiency_percentage),
        breaths_per_min: round(s.score?.respiratory_rate, 1),
      };
    }),
  };
}

async function workouts(env, { days }) {
  const rows = await list(env, '/v2/activity/workout', new Date(Date.now() - days * DAY));
  return {
    workouts: rows.map((w) => {
      const z = w.score?.zone_durations;
      return {
        start: local(w.start, w.timezone_offset),
        duration_min: minutes(Date.parse(w.end) - Date.parse(w.start)),
        sport: w.sport_name,
        state: w.score_state,
        strain: round(w.score?.strain, 1),
        avg_hr: w.score?.average_heart_rate ?? null,
        max_hr: w.score?.max_heart_rate ?? null,
        distance_km: w.score?.distance_meter == null ? null : round(w.score.distance_meter / 1000, 2),
        elevation_gain_m: round(w.score?.altitude_gain_meter),
        energy_kcal: round(w.score?.kilojoule == null ? null : w.score.kilojoule / 4.184),
        minutes_in_zones_0_to_5: z
          ? [z.zone_zero_milli, z.zone_one_milli, z.zone_two_milli, z.zone_three_milli, z.zone_four_milli, z.zone_five_milli].map(minutes)
          : null,
      };
    }),
  };
}

async function measurements(env) {
  const b = await get(env, '/v2/user/measurement/body');
  return { height_m: b.height_meter, weight_kg: round(b.weight_kilogram, 1), max_hr: b.max_heart_rate };
}

const period = (def) => ({
  type: 'object',
  properties: { days: { type: 'integer', minimum: 1, maximum: 90, default: def, description: 'Number of days to look back from now.' } },
  additionalProperties: false,
});
const TOOLS = [
  {
    name: 'whoop_summary',
    title: 'Day-by-day summary',
    description:
      'One row per day with recovery (%), HRV (RMSSD, ms), resting heart rate, sleep and strain, plus averages for the period. Use it first to judge readiness or adjust training. The date is the wake-up day. Strain for the day in progress is provisional. A null value was not measured.',
    inputSchema: period(14),
    run: summary,
    def: 14,
  },
  {
    name: 'whoop_sleep',
    title: 'Sleep details',
    description: 'Details of each night and nap: time in each stage, debt, disturbances, efficiency, consistency, breathing. Local times.',
    inputSchema: period(7),
    run: sleepDetail,
    def: 7,
  },
  {
    name: 'whoop_workouts',
    title: 'Workouts',
    description: 'Activities recorded by Whoop: sport, duration, strain, heart rate, minutes in each zone (0 to 5), distance when available. Local times.',
    inputSchema: period(14),
    run: workouts,
    def: 14,
  },
  {
    name: 'whoop_measurements',
    title: 'Body measurements',
    description: 'Height, weight and maximum heart rate stored in Whoop.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: measurements,
  },
];

async function callTool(env, params) {
  const tool = TOOLS.find((t) => t.name === params?.name);
  if (!tool) return { rpcError: { code: -32602, message: 'Unknown tool' } };
  const days = params.arguments?.days ?? tool.def;
  const fail = (text) => ({ result: { content: [{ type: 'text', text }], isError: true } });
  if (tool.def && !(Number.isInteger(days) && days >= 1 && days <= 90)) return fail('days must be a whole number from 1 to 90.');
  try {
    const data = await tool.run(env, { days });
    return { result: { content: [{ type: 'text', text: JSON.stringify(data) }] } };
  } catch (e) {
    if (!(e instanceof WhoopError)) console.error(e?.message);
    return fail(e instanceof WhoopError ? e.publicMessage : 'Reading the Whoop data failed. Try again in a few minutes.');
  }
}

export async function handleMcp(req, env) {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const reply = (body, status = 200) => Response.json({ jsonrpc: '2.0', ...body }, { status });
  let m;
  try {
    m = await req.json();
  } catch {
    return reply({ id: null, error: { code: -32700, message: 'Invalid JSON' } }, 400);
  }
  if (!m || Array.isArray(m) || m.jsonrpc !== '2.0') return reply({ id: null, error: { code: -32600, message: 'Invalid request' } }, 400);
  if (m.id === undefined || !m.method) return new Response(null, { status: 202 });
  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion;
      return reply({
        id: m.id,
        result: {
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'personal-whoop', title: 'Whoop', version: '1.0.0' },
        },
      });
    }
    case 'ping':
      return reply({ id: m.id, result: {} });
    case 'tools/list':
      return reply({
        id: m.id,
        result: {
          tools: TOOLS.map(({ name, title, description, inputSchema }) => ({
            name, title, description, inputSchema,
            annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          })),
        },
      });
    case 'tools/call': {
      const { result, rpcError } = await callTool(env, m.params);
      return reply(rpcError ? { id: m.id, error: rpcError } : { id: m.id, result });
    }
    default:
      return reply({ id: m.id, error: { code: -32601, message: 'Unknown method' } });
  }
}
