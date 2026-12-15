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

// 一次送出多個指令（一個 HTTP 請求）；Upstash 依「指令數」計費，MGET 一次讀多個 key 只算 1 個指令
class Pipeline {
  private cmds: RedisCmd[] = [];
  mget(keys: string[]) {
    this.cmds.push({
      args: ['MGET', ...keys],
      parse: (r) => (Array.isArray(r) ? r.map(parseJson) : keys.map(() => null)),
    });
    return this;
  }
  set(key: string, value: unknown, opts?: { ex?: number }) {
    const args: RedisArg[] = ['SET', key, JSON.stringify(value)];
    if (opts?.ex) args.push('EX', opts.ex);
    this.cmds.push({ args });
    return this;
  }
  del(keys: string[]) {
    this.cmds.push({ args: ['DEL', ...keys] });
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

const redis = { pipeline: () => new Pipeline() };

const ROOM_TTL_SECONDS = 60 * 60 * 6; // 房間資料保留 6 小時
const TEAM_COUNT = 5;
const DEFAULT_RUNNERS = 6;
const DEFAULT_MAX_HP = 10000;
const DEFAULT_MODE = '第七單元混和模式';
const MAX_WRONGS_PER_TEAM = 200;
const MAX_DAMAGE_PER_HIT = 5000;
const MAX_USED_IDS = 500;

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

// 每組一個 key，錯題也存在同一個 key 裡：
// 讀取整個房間只要 1 個 MGET 指令；每組只會被自己那台平板寫入，五組同時答題不會互相覆蓋。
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
  wrongAnswers: WrongAnswer[];
  usedIds: string[]; // 本回合本組已答對過的題目（平板用來避免重複出題）
  updatedAt: number;
};

const keys = {
  meta: (room: string) => `math-battle:v3:${room}:meta`,
  team: (room: string, i: number) => `math-battle:v3:${room}:team:${i}`,
  all: (room: string) => [keys.meta(room), ...Array.from({ length: TEAM_COUNT }, (_, i) => keys.team(room, i))],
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
    wrongAnswers: [],
    usedIds: [],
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

async function loadRoom(room: string) {
  const [values] = (await redis.pipeline().mget(keys.all(room)).exec()) as [unknown[]];
  const rawMeta = values[0] as Partial<Meta> | null;
  const meta: Meta = { ...defaultMeta(), ...(rawMeta && typeof rawMeta === 'object' ? rawMeta : {}) };
  const teams: TeamState[] = [];
  for (let i = 0; i < TEAM_COUNT; i++) {
    const raw = values[1 + i] as Partial<TeamState> | null;
    const t: TeamState = { ...defaultTeam(), ...(raw && typeof raw === 'object' ? raw : {}) };
    if (!Array.isArray(t.wrongAnswers)) t.wrongAnswers = [];
    if (!Array.isArray(t.usedIds)) t.usedIds = [];
    teams.push(t);
  }
  return { meta, teams, isNew: !rawMeta };
}

function computeHp(meta: Meta, teams: TeamState[]) {
  const total = teams.reduce((sum, t) => sum + Number(t.damage || 0), 0);
  return Math.max(0, meta.maxHp - total);
}

// view：大屏拿完整資料；平板（tabletTeam 有值）只拿自己那組的題目與錯題明細，其他組只給分數與次數
function buildPayload(
  room: string,
  meta: Meta,
  teams: TeamState[],
  tabletTeam: number | null,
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
    teams: teams.map((t, i) => {
      const full = tabletTeam === null || tabletTeam === i;
      return {
        index: i,
        damage: t.damage,
        correctCount: t.correctCount,
        wrongCount: t.wrongAnswers.length,
        combo: t.combo,
        maxCombo: t.maxCombo,
        bossCorrect: t.bossCorrect || 0,
        bossWrong: t.wrongAnswers.filter((w) => Boolean(w.boss)).length,
        lastHit: t.lastHit || null,
        runner: t.runner,
        runnerCount: t.runnerCount,
        question: full ? t.question : null,
        eliminatedOptions: full ? t.eliminatedOptions : [],
        wrongAnswers: full ? t.wrongAnswers : undefined,
        usedIds: tabletTeam === i ? t.usedIds : undefined,
      };
    }),
    updatedAt: meta.updatedAt,
    ...extra,
  };
}

function parseTabletTeam(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n < TEAM_COUNT ? n : null;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders });
}

// GET /api/battle-room?room=506            → 大屏（完整資料）
// GET /api/battle-room?room=506&team=2     → 平板（只含第 3 組的題目與錯題明細）
export async function GET(req: NextRequest) {
  try {
    const sp = new URL(req.url).searchParams;
    const room = cleanRoomId(sp.get('room'));
    const { meta, teams, isNew } = await loadRoom(room);
    if (isNew) {
      await redis.pipeline().set(keys.meta(room), meta, { ex: ROOM_TTL_SECONDS }).exec();
    }
    return json(buildPayload(room, meta, teams, parseTabletTeam(sp.get('team'))));
  } catch (error) {
    console.error('[GET /api/battle-room] Error:', error);
    return json({ error: 'Failed to fetch room state', detail: String(error) }, 500);
  }
}

// POST /api/battle-room
// 大屏：reset / start / pause / end / setQuestionMode
// 平板：hit（答對）/ wrong（答錯）/ syncQuestion（同步目前題目），帶 viewTeam 只回傳自己那組的明細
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
    const { meta, teams } = await loadRoom(room);
    const viewTeam = parseTabletTeam(body.viewTeam);

    const teamIndex = Number(body.teamIndex);
    const hasTeam = Number.isInteger(teamIndex) && teamIndex >= 0 && teamIndex < TEAM_COUNT;
    const isActive = () => meta.started && !meta.paused && !meta.ended && computeHp(meta, teams) > 0;
    // 平板送來的回合編號若和伺服器不同（老師剛開了新回合），這筆作答不計，避免舊分數蓋回新回合
    const staleRound = body.round !== undefined && body.round !== null && Number(body.round) !== Number(meta.round);

    const reply = (extra: Record<string, unknown> = {}) =>
      json(buildPayload(room, meta, teams, viewTeam, extra));
    const saveMeta = (p: Pipeline) => p.set(keys.meta(room), meta, { ex: ROOM_TTL_SECONDS });
    const saveTeam = (p: Pipeline, i: number) => p.set(keys.team(room, i), teams[i], { ex: ROOM_TTL_SECONDS });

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
      for (let i = 0; i < TEAM_COUNT; i++) teams[i] = defaultTeam();
      const p = redis.pipeline();
      saveMeta(p).del(keys.all(room).slice(1));
      await p.exec();
    };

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
          await saveMeta(redis.pipeline()).exec();
        }
        break;
      }

      case 'pause': {
        meta.paused = Boolean(body.paused);
        meta.updatedAt = now;
        await saveMeta(redis.pipeline()).exec();
        break;
      }

      case 'end': {
        Object.assign(meta, { ended: true, paused: false, updatedAt: now });
        await saveMeta(redis.pipeline()).exec();
        break;
      }

      case 'setQuestionMode': {
        // 只改房間設定；各台平板會自己檢查目前題目是否屬於新範圍並換題，不需要動到各組資料
        meta.questionMode = str(body.questionMode, 40) || DEFAULT_MODE;
        meta.updatedAt = now;
        await saveMeta(redis.pipeline()).exec();
        break;
      }

      case 'hit': {
        if (!hasTeam) return json({ error: 'Invalid teamIndex' }, 400);
        if (staleRound) return reply({ rejected: 'stale-round' });
        if (!isActive()) return reply({ rejected: 'not-active' });
        const team = teams[teamIndex];
        const hpBefore = computeHp(meta, teams);
        const requested = Math.round(Number(body.damage) || 0);
        const dmg = Math.min(hpBefore, Math.max(0, Math.min(MAX_DAMAGE_PER_HIT, requested)));
        const stars = Math.min(5, Math.max(1, Math.round(Number(body.stars) || 1)));
        const boss = Boolean(body.boss);
        team.damage += dmg;
        team.correctCount += 1;
        if (boss) team.bossCorrect = (team.bossCorrect || 0) + 1;
        team.lastHit = { stars, boss, damage: dmg, at: now };
        team.combo += 1;
        team.maxCombo = Math.max(team.maxCombo, team.combo);
        team.runner = (team.runner % Math.max(1, team.runnerCount)) + 1;
        // 記錄答對過的題目；平板出完一輪會帶 clearUsed，重新洗牌
        const answeredId = str(body.answeredId, 40);
        if (body.clearUsed) team.usedIds = [];
        if (answeredId && !team.usedIds.includes(answeredId)) {
          team.usedIds = [...team.usedIds, answeredId].slice(-MAX_USED_IDS);
        }
        team.question = sanitizeQuestion(body.question);
        team.eliminatedOptions = [];
        team.updatedAt = now;
        const p = redis.pipeline();
        saveTeam(p, teamIndex);
        if (hpBefore - dmg <= 0) {
          meta.ended = true;
          meta.updatedAt = now;
          saveMeta(p);
        }
        await p.exec();
        return reply({ appliedDamage: dmg });
      }

      case 'wrong': {
        if (!hasTeam) return json({ error: 'Invalid teamIndex' }, 400);
        if (staleRound) return reply({ rejected: 'stale-round' });
        if (!isActive()) return reply({ rejected: 'not-active' });
        const team = teams[teamIndex];
        const w = (body.wrong && typeof body.wrong === 'object' ? body.wrong : {}) as Record<string, unknown>;
        team.wrongAnswers = [
          ...team.wrongAnswers,
          {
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
          },
        ].slice(-MAX_WRONGS_PER_TEAM);
        team.combo = 0;
        team.eliminatedOptions = sanitizeOptions(body.eliminatedOptions);
        team.updatedAt = now;
        await saveTeam(redis.pipeline(), teamIndex).exec();
        break;
      }

      case 'syncQuestion': {
        if (!hasTeam) return json({ error: 'Invalid teamIndex' }, 400);
        if (staleRound) return reply({ rejected: 'stale-round' });
        const team = teams[teamIndex];
        team.question = sanitizeQuestion(body.question);
        if (Array.isArray(body.eliminatedOptions)) {
          team.eliminatedOptions = sanitizeOptions(body.eliminatedOptions);
        }
        team.updatedAt = now;
        await saveTeam(redis.pipeline(), teamIndex).exec();
        break;
      }

      default:
        return json({ error: `Unknown action: ${action}` }, 400);
    }

    return reply();
  } catch (error) {
    console.error('[POST /api/battle-room] Error:', error);
    return json({ error: 'Failed to update room state', detail: String(error) }, 500);
  }
}
