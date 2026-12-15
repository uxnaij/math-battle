import { NextRequest, NextResponse } from 'next/server';

// 五組六棒接力打怪獸：房間狀態 API
// 直接用 fetch 呼叫 Upstash REST API（不需要安裝 @upstash/redis 套件）
// 讀取環境變數 UPSTASH_REDIS_REST_URL 與 UPSTASH_REDIS_REST_TOKEN
export const dynamic = 'force-dynamic';

// ───────── Upstash REST 小工具 ─────────
function getRedisConfig() {
  const rawUrl = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  const match = rawUrl.match(/https:\/\/[^\s\]\[()"']+/);
  let url = '';
  try {
    url = new URL((match ? match[0] : rawUrl).replace(/\/+$/, '')).origin;
  } catch {
    url = '';
  }
  if (!rawUrl) throw new Error('缺少環境變數 UPSTASH_REDIS_REST_URL');
  if (!url) throw new Error('UPSTASH_REDIS_REST_URL 格式不正確');
  if (!token) throw new Error('缺少環境變數 UPSTASH_REDIS_REST_TOKEN');
  return { url, token };
}

function parseJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

type RedisArg = string | number;
type RedisCmd = { args: RedisArg[]; parse?: (r: unknown) => unknown };

class Pipeline {
  private cmds: RedisCmd[] = [];
  get(key: string) {
    this.cmds.push({ args: ['GET', key], parse: parseJson });
    return this;
  }
  set(key: string, value: unknown, opts?: { ex?: number }) {
    const args: RedisArg[] = ['SET', key, JSON.stringify(value)];
    if (opts?.ex) args.push('EX', opts.ex);
    this.cmds.push({ args });
    return this;
  }
  del(key: string) {
    this.cmds.push({ args: ['DEL', key] });
    return this;
  }
  lrange(key: string, start: number, stop: number) {
    this.cmds.push({
      args: ['LRANGE', key, start, stop],
      parse: (r) => (Array.isArray(r) ? r.map(parseJson) : []),
    });
    return this;
  }
  rpush(key: string, value: string) {
    this.cmds.push({ args: ['RPUSH', key, value] });
    return this;
  }
  ltrim(key: string, start: number, stop: number) {
    this.cmds.push({ args: ['LTRIM', key, start, stop] });
    return this;
  }
  expire(key: string, seconds: number) {
    this.cmds.push({ args: ['EXPIRE', key, seconds] });
    return this;
  }
  async exec(): Promise<unknown[]> {
    if (!this.cmds.length) return [];
    const { url, token } = getRedisConfig();
    const res = await fetch(url + '/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(this.cmds.map((c) => c.args.map(String))),
      cache: 'no-store',
    });
    const text = await res.text();
    if (!res.ok) throw new Error('Upstash HTTP ' + res.status + '：' + text.slice(0, 200));
    const arr = JSON.parse(text) as Array<{ result?: unknown; error?: string }>;
    const failed = arr.find((x) => x && x.error);
    if (failed) throw new Error('Upstash 指令錯誤：' + failed.error);
    return arr.map((x, i) => {
      const parse = this.cmds[i].parse;
      return parse ? parse(x.result) : x.result;
    });
  }
}

const redis = {
  pipeline: () => new Pipeline(),
  set: (key: string, value: unknown, opts?: { ex?: number }) => new Pipeline().set(key, value, opts).exec(),
};

const ROOM_TTL_SECONDS = 60 * 60 * 6; // 房間資料保留 6 小時
const TEAM_COUNT = 5;
const DEFAULT_RUNNERS = 6;
const DEFAULT_MAX_HP = 10000;
const DEFAULT_MODE = '第七單元混和模式';
const MAX_WRONGS_PER_TEAM = 300;
const MAX_DAMAGE_PER_HIT = 5000;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

type Meta = {
  maxHp: number;
  started: boolean;
  paused: boolean;
  ended: boolean;
  questionMode: string;
  round: number;
  updatedAt: number;
};

type Question = Record<string, unknown>;
type OptionValue = string | number;

type LastHit = { stars: number; boss: boolean; damage: number; at: number };

type TeamState = {
  damage: number;
  correctCount: number;
  bossCorrect: number;
  lastHit: LastHit | null;
  combo: number;
  maxCombo: number;
  runner: number;
  runnerCount: number;
  question: Question | null;
  eliminatedOptions: OptionValue[];
  updatedAt: number;
};

type WrongAnswer = {
  id: string;
  category: string;
  text: string;
  chosen: OptionValue;
  answer: OptionValue;
  hint: string;
  stars: number;
  boss: boolean;
  runner: number;
  at: number;
};

// 資料拆成「房間設定」、「每組狀態」、「每組錯題清單」三種 key：
// 五台平板同時答題時只會各自寫自己那一組，不會互相覆蓋；
// 怪獸血量由「最大血量 − 各組總傷害」即時算出，也不會有搶寫問題。
const keys = {
  meta: (room: string) => `math-battle:v2:${room}:meta`,
  team: (room: string, i: number) => `math-battle:v2:${room}:team:${i}`,
  wrongs: (room: string, i: number) => `math-battle:v2:${room}:wrongs:${i}`,
};

function cleanRoomId(raw: unknown) {
  const s = String(raw ?? '').trim().replace(/[^\w-]/g, '').slice(0, 32);
  return s || '506';
}

function defaultMeta(): Meta {
  return {
    maxHp: DEFAULT_MAX_HP,
    started: false,
    paused: false,
    ended: false,
    questionMode: DEFAULT_MODE,
    round: 1,
    updatedAt: Date.now(),
  };
}

function defaultTeam(): TeamState {
  return {
    damage: 0,
    correctCount: 0,
    bossCorrect: 0,
    lastHit: null,
    combo: 0,
    maxCombo: 0,
    runner: 1,
    runnerCount: DEFAULT_RUNNERS,
    question: null,
    eliminatedOptions: [],
    updatedAt: 0,
  };
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
  });
}

function str(v: unknown, max = 300) {
  return String(v ?? '').slice(0, max);
}

function scalar(v: unknown): OptionValue {
  return typeof v === 'number' && Number.isFinite(v) ? v : str(v, 100);
}

function sanitizeOptions(arr: unknown): OptionValue[] {
  return Array.isArray(arr) ? arr.slice(0, 8).map(scalar) : [];
}

function sanitizeQuestion(q: unknown): Question | null {
  if (!q || typeof q !== 'object') return null;
  const src = q as Record<string, unknown>;
  if (!src.text) return null;
  const out: Question = {
    id: str(src.id, 40),
    category: str(src.category, 40),
    tier: str(src.tier, 20),
    text: str(src.text, 400),
    options: sanitizeOptions(src.options),
    answer: scalar(src.answer),
    hint: str(src.hint, 400),
    stars: Number(src.stars) || 1,
    isWordProblem: Boolean(src.isWordProblem),
    startedAt: Number(src.startedAt) || Date.now(),
  };
  if (Number(src.baseScore) > 0) out.baseScore = Math.min(1000, Number(src.baseScore));
  if (src.boss) out.boss = true;
  if (src.title) out.title = str(src.title, 60);
  return out;
}

function parseWrong(v: unknown): WrongAnswer | null {
  let obj = v;
  if (typeof v === 'string') {
    try {
      obj = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return obj && typeof obj === 'object' ? (obj as WrongAnswer) : null;
}

async function loadRoom(room: string) {
  const p = redis.pipeline();
  p.get(keys.meta(room));
  for (let i = 0; i < TEAM_COUNT; i++) p.get(keys.team(room, i));
  for (let i = 0; i < TEAM_COUNT; i++) p.lrange(keys.wrongs(room, i), 0, -1);
  const res = (await p.exec()) as unknown[];

  const rawMeta = res[0] as Partial<Meta> | null;
  const meta: Meta = { ...defaultMeta(), ...(rawMeta ?? {}) };
  const teams: TeamState[] = [];
  const wrongs: WrongAnswer[][] = [];
  for (let i = 0; i < TEAM_COUNT; i++) {
    const rawTeam = res[1 + i] as Partial<TeamState> | null;
    teams.push({ ...defaultTeam(), ...(rawTeam ?? {}) });
    const rawList = (res[1 + TEAM_COUNT + i] as unknown[] | null) ?? [];
    wrongs.push(rawList.map(parseWrong).filter((w): w is WrongAnswer => Boolean(w)));
  }
  return { meta, teams, wrongs, isNew: !rawMeta };
}

function computeHp(meta: Meta, teams: TeamState[]) {
  const total = teams.reduce((sum, t) => sum + Number(t.damage || 0), 0);
  return Math.max(0, meta.maxHp - total);
}

function buildPayload(
  room: string,
  meta: Meta,
  teams: TeamState[],
  wrongs: WrongAnswer[][],
  extra: Record<string, unknown> = {}
) {
  const hp = computeHp(meta, teams);
  return {
    room,
    round: meta.round,
    maxHp: meta.maxHp,
    hp,
    started: meta.started,
    paused: meta.paused,
    ended: meta.ended || (meta.started && hp <= 0),
    questionMode: meta.questionMode,
    teams: teams.map((t, i) => ({
      index: i,
      damage: t.damage,
      correctCount: t.correctCount,
      wrongCount: wrongs[i].length,
      bossCorrect: t.bossCorrect || 0,
      bossWrong: wrongs[i].filter((w) => Boolean(w.boss)).length,
      lastHit: t.lastHit || null,
      combo: t.combo,
      maxCombo: t.maxCombo,
      runner: t.runner,
      runnerCount: t.runnerCount,
      question: t.question,
      eliminatedOptions: t.eliminatedOptions,
      wrongAnswers: wrongs[i],
    })),
    updatedAt: meta.updatedAt,
    ...extra,
  };
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}

// GET /api/battle-room?room=506
export async function GET(req: NextRequest) {
  try {
    const room = cleanRoomId(new URL(req.url).searchParams.get('room'));
    const { meta, teams, wrongs, isNew } = await loadRoom(room);
    if (isNew) {
      await redis.set(keys.meta(room), meta, { ex: ROOM_TTL_SECONDS });
    }
    return json(buildPayload(room, meta, teams, wrongs));
  } catch (error) {
    console.error('[GET /api/battle-room] Error:', error);
    return json({ error: 'Failed to fetch room state', detail: String(error) }, 500);
  }
}

// POST /api/battle-room
// 大屏：reset / start / pause / end / setQuestionMode
// 平板：hit（答對）/ wrong（答錯）/ syncQuestion（同步目前題目）
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  try {
    const room = cleanRoomId(body.room ?? body.roomId);
    const action = String(body.action || '');
    const now = Date.now();
    const { meta, teams, wrongs } = await loadRoom(room);

    const teamIndex = Number(body.teamIndex);
    const hasTeam = Number.isInteger(teamIndex) && teamIndex >= 0 && teamIndex < TEAM_COUNT;
    const isActive = () => meta.started && !meta.paused && !meta.ended && computeHp(meta, teams) > 0;

    const saveMeta = () => redis.set(keys.meta(room), meta, { ex: ROOM_TTL_SECONDS });
    const saveTeam = (i: number) => redis.set(keys.team(room, i), teams[i], { ex: ROOM_TTL_SECONDS });

    const resetRoom = async (maxHpInput: unknown, started: boolean) => {
      const maxHp = Math.min(1_000_000, Math.max(500, Math.round(Number(maxHpInput) || meta.maxHp || DEFAULT_MAX_HP)));
      Object.assign(meta, {
        maxHp,
        started,
        paused: false,
        ended: false,
        questionMode: body.questionMode ? str(body.questionMode, 40) : meta.questionMode,
        round: (Number(meta.round) || 0) + 1,
        updatedAt: now,
      });
      const p = redis.pipeline();
      p.set(keys.meta(room), meta, { ex: ROOM_TTL_SECONDS });
      for (let i = 0; i < TEAM_COUNT; i++) {
        p.del(keys.team(room, i));
        p.del(keys.wrongs(room, i));
        teams[i] = defaultTeam();
        wrongs[i] = [];
      }
      await p.exec();
    };

    const notActive = () =>
      json(buildPayload(room, meta, teams, wrongs, { rejected: 'not-active' }));

    switch (action) {
      case 'reset': {
        await resetRoom(body.maxHp, body.started !== false);
        break;
      }

      case 'start': {
        if (computeHp(meta, teams) <= 0) {
          await resetRoom(meta.maxHp, true);
        } else {
          Object.assign(meta, { started: true, paused: false, ended: false, updatedAt: now });
          await saveMeta();
        }
        break;
      }

      case 'pause': {
        meta.paused = Boolean(body.paused);
        meta.updatedAt = now;
        await saveMeta();
        break;
      }

      case 'end': {
        Object.assign(meta, { ended: true, paused: false, updatedAt: now });
        await saveMeta();
        break;
      }

      case 'setQuestionMode': {
        meta.questionMode = str(body.questionMode, 40) || DEFAULT_MODE;
        meta.updatedAt = now;
        const p = redis.pipeline();
        p.set(keys.meta(room), meta, { ex: ROOM_TTL_SECONDS });
        // 清掉各組目前題目，讓平板依新模式重新抽題
        teams.forEach((t, i) => {
          t.question = null;
          t.eliminatedOptions = [];
          t.updatedAt = now;
          p.set(keys.team(room, i), t, { ex: ROOM_TTL_SECONDS });
        });
        await p.exec();
        break;
      }

      case 'hit': {
        if (!hasTeam) return json({ error: 'Invalid teamIndex' }, 400);
        if (!isActive()) return notActive();
        const team = teams[teamIndex];
        const hpBefore = computeHp(meta, teams);
        const requested = Math.round(Number(body.damage) || 0);
        const dmg = Math.min(hpBefore, Math.max(0, Math.min(MAX_DAMAGE_PER_HIT, requested)));
        const stars = Math.min(5, Math.max(1, Math.round(Number(body.stars) || 1)));
        team.damage += dmg;
        team.correctCount += 1;
        const boss = Boolean(body.boss);
        if (boss) team.bossCorrect = (team.bossCorrect || 0) + 1;
        team.lastHit = { stars, boss, damage: dmg, at: now };
        team.combo += 1;
        team.maxCombo = Math.max(team.maxCombo, team.combo);
        team.runner = (team.runner % Math.max(1, team.runnerCount)) + 1;
        team.question = sanitizeQuestion(body.question);
        team.eliminatedOptions = [];
        team.updatedAt = now;
        await saveTeam(teamIndex);
        if (hpBefore - dmg <= 0) {
          meta.ended = true;
          meta.updatedAt = now;
          await saveMeta();
        }
        return json(buildPayload(room, meta, teams, wrongs, { appliedDamage: dmg }));
      }

      case 'wrong': {
        if (!hasTeam) return json({ error: 'Invalid teamIndex' }, 400);
        if (!isActive()) return notActive();
        const team = teams[teamIndex];
        const w = (body.wrong && typeof body.wrong === 'object' ? body.wrong : {}) as Record<string, unknown>;
        const entry: WrongAnswer = {
          id: str(w.id, 40),
          category: str(w.category, 40),
          text: str(w.text, 400),
          chosen: scalar(w.chosen),
          answer: scalar(w.answer),
          hint: str(w.hint, 400),
          stars: Math.min(5, Math.max(1, Math.round(Number(w.stars) || 1))),
          boss: Boolean(w.boss),
          runner: team.runner,
          at: now,
        };
        team.combo = 0;
        team.eliminatedOptions = sanitizeOptions(body.eliminatedOptions);
        team.updatedAt = now;

        const listKey = keys.wrongs(room, teamIndex);
        const p = redis.pipeline();
        p.set(keys.team(room, teamIndex), team, { ex: ROOM_TTL_SECONDS });
        p.rpush(listKey, JSON.stringify(entry));
        p.ltrim(listKey, -MAX_WRONGS_PER_TEAM, -1);
        p.expire(listKey, ROOM_TTL_SECONDS);
        await p.exec();

        wrongs[teamIndex] = [...wrongs[teamIndex], entry].slice(-MAX_WRONGS_PER_TEAM);
        break;
      }

      case 'syncQuestion': {
        if (!hasTeam) return json({ error: 'Invalid teamIndex' }, 400);
        const team = teams[teamIndex];
        team.question = sanitizeQuestion(body.question);
        if (Array.isArray(body.eliminatedOptions)) {
          team.eliminatedOptions = sanitizeOptions(body.eliminatedOptions);
        }
        team.updatedAt = now;
        await saveTeam(teamIndex);
        break;
      }

      default:
        return json({ error: `Unknown action: ${action}` }, 400);
    }

    return json(buildPayload(room, meta, teams, wrongs));
  } catch (error) {
    console.error('[POST /api/battle-room] Error:', error);
    return json({ error: 'Failed to update room state', detail: String(error) }, 500);
  }
}
