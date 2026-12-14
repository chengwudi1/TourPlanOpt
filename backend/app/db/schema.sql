-- TourPlanOpt schema. Executed idempotently at startup (see app/db/database.py).
--
-- COORDINATE INVARIANT: every lng/lat stored here is GCJ-02, the native system of
-- both the Amap JS API and the Amap Web服务 API. Values read from Amap are stored
-- verbatim and NEVER converted. The only conversion boundary in the whole project is
-- navigator.geolocation (WGS-84) -> GCJ-02, in app/util/coords.py. If you ever render
-- on a non-Amap basemap you must apply the inverse transform at that point.
--
-- TIME INVARIANT: every *_min column is an INTEGER count of minutes since midnight,
-- never an "HH:MM" string. The schedule recurrence
--   next_start = prev_start + prev_duration + travel_min_before
-- is pure integer arithmetic; parsing strings at each step is a bug farm.
-- app/util/timefmt.py is display-only.
--
-- No migration tool. This is a fresh-database project; schema.sql is re-run on every
-- boot with IF NOT EXISTS. If a column ever needs to change, write a numbered
-- ALTER guarded by a schema_meta version bump.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS trips (
    id            TEXT PRIMARY KEY,           -- 8-char base32, URL-safe
    title         TEXT NOT NULL DEFAULT '',
    city          TEXT NOT NULL DEFAULT '',
    -- M36 行程封面。**只装用户亲手选或传的那一张**：自动来源一律不落这一列——「恢复默认封面」
    -- 这个动作要求「系统挑的」与「我挑的」能分开，而 M37 之后系统挑的那一张是前端打包的六张
    -- 风景照之一（按 trip_id 稳定散列），后端既不需要、也不该再抄一份挑法。
    -- 空串 = 没设过封面，海报头与首页各自去取那张内置默认图。
    cover_url     TEXT NOT NULL DEFAULT '',
    travel_mode   TEXT NOT NULL DEFAULT 'driving'
                  CHECK (travel_mode IN ('driving', 'walking', 'straight')),
    cost_model    TEXT NOT NULL DEFAULT 'haversine'
                  CHECK (cost_model IN ('haversine', 'amap')),
    day_start_min INTEGER NOT NULL DEFAULT 540,   -- 09:00
    seq           INTEGER NOT NULL DEFAULT 0,     -- monotonic broadcast counter; persisted
                                                  -- so it survives a restart and clients can
                                                  -- detect gaps across reconnects
    -- M22 行程状态。只存人手工改得动的三档；「X 天后出发」「已结束」由 days.date 现算，
    -- 存下来就是一份会过期的假事实（没有 cron 会去翻旧行程）。
    status        TEXT NOT NULL DEFAULT 'planning'
                  CHECK (status IN ('planning', 'finished', 'archived')),
    -- 钱一律以「分」为整数存：浮点累加几十笔之后会出现 1999.9999999999998，而预算条
    -- 正是靠逐笔相加得出的。0 = 还没设预算（不是「预算为零」，UI 要能分清这两件事）。
    budget_cents  INTEGER NOT NULL DEFAULT 0,
    created_by    TEXT,
    created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS days (
    id              TEXT PRIMARY KEY,
    trip_id         TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    day_index       INTEGER NOT NULL,             -- 0-based
    date            TEXT,                         -- 'YYYY-MM-DD' or NULL
    title           TEXT NOT NULL DEFAULT '',
    start_place_id  TEXT,                         -- optional hotel/anchor, not an FK: the
    end_place_id    TEXT,                         -- place may be deleted independently
    start_min       INTEGER,                      -- overrides trips.day_start_min when set
    travel_mode     TEXT CHECK (travel_mode IN ('driving', 'walking', 'straight')),
    rev             INTEGER NOT NULL DEFAULT 1,
    UNIQUE (trip_id, day_index)
);

CREATE TABLE IF NOT EXISTS places (
    id                TEXT PRIMARY KEY,
    day_id            TEXT NOT NULL REFERENCES days(id) ON DELETE CASCADE,
    trip_id           TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,  -- redundant on
                                                  -- purpose: a full snapshot is one WHERE
    sort_index        INTEGER NOT NULL,           -- dense 0..N-1, rewritten wholesale on reorder
    name              TEXT NOT NULL,
    amap_poi_id       TEXT NOT NULL DEFAULT '',
    address           TEXT NOT NULL DEFAULT '',
    lng               REAL NOT NULL,              -- GCJ-02
    lat               REAL NOT NULL,              -- GCJ-02
    duration_min      INTEGER NOT NULL DEFAULT 60,
    user_start_min    INTEGER,                    -- 用户自己填的时间：排程唯一当作"固定"的
                                                  -- 时间，NULL = 从没设过
    start_min         INTEGER,                    -- 全部由排程推导，只为了重启后不必重算
    arrive_min        INTEGER,                    -- （重算会花高德配额）而落库
    travel_min_before INTEGER,
    locked            INTEGER NOT NULL DEFAULT 0, -- 1 = 位置锚点；用户手填时间时一并置 1
    status            TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('confirmed', 'pending')),
    note              TEXT NOT NULL DEFAULT '',
    added_by          TEXT NOT NULL DEFAULT '',   -- client_id of whoever added it
    photo_url         TEXT NOT NULL DEFAULT '',   -- 首张实拍图（高德 CDN 直链，加地点时随
                                                  -- 搜索/详情拿，落库后零配额复用）
    rev               INTEGER NOT NULL DEFAULT 1, -- convergence stamp, NOT a rejecting CAS
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    UNIQUE (day_id, sort_index)
);

CREATE INDEX IF NOT EXISTS idx_places_trip ON places(trip_id, sort_index);

-- Persistent roster: name and colour stay stable across reconnects.
-- Presence ("who is online right now") is deliberately NOT a table -- it lives in
-- TripHub's memory. Persisting presence means zombie rows after a crash.
CREATE TABLE IF NOT EXISTS participants (
    trip_id   TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    name      TEXT NOT NULL,
    color     TEXT NOT NULL DEFAULT '',
    joined_at TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (trip_id, client_id)
);

-- Keyed on round(coord * 1e5) integers (~1.1 m), NOT raw floats: with float keys a
-- marker nudged 30 cm misses the cache and burns quota. The rounded coordinates are
-- also what we send to Amap -- 1.1 m is far below routing noise.
-- ok=0 is a NEGATIVE cache entry: it stops us re-requesting a permanently unreachable
-- pair (walking beyond 5 km, no road network) on every optimize.
CREATE TABLE IF NOT EXISTS amap_distance_cache (
    o_lng_r    INTEGER NOT NULL,
    o_lat_r    INTEGER NOT NULL,
    d_lng_r    INTEGER NOT NULL,
    d_lat_r    INTEGER NOT NULL,
    mode       INTEGER NOT NULL,   -- 0 straight | 1 driving | 3 walking (Amap /v3/distance type)
    distance_m INTEGER,
    duration_s INTEGER,
    ok         INTEGER NOT NULL DEFAULT 1,
    infocode   TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (o_lng_r, o_lat_r, d_lng_r, d_lat_r, mode)
);

CREATE TABLE IF NOT EXISTS schema_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- -- M10: accounts, sessions, trip history, city recommendation cache ----------------

CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,           -- 8-char base32
    name          TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,              -- pbkdf2_hmac: salt$hash (hex)
    -- 个人偏好整块 JSON（主题/字号/动效/底图/精灵）。刻意只开一列而不是逐项加列：
    -- 加设置项不该再动 schema。键与取值由 app/auth/accounts.py 的白名单管，库里不兜。
    -- 这是「我自己的界面」，绝不进 trips、绝不进 op——否则我一翻深色，同行的人跟着翻。
    prefs         TEXT NOT NULL DEFAULT '{}',
    created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,              -- 32-byte hex, cookie value
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,                 -- ISO timestamp
    created_at TEXT NOT NULL
);

-- 历史足迹：按"最近打开过"排序我的行程。created_by 是所有者，visit 是访客。
CREATE TABLE IF NOT EXISTS trip_visits (
    trip_id   TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (trip_id, user_id)
);

-- 推荐缓存：按 (city, category, sort) 存整页结果，24h TTL——同一城市一天最多烧一次配额。
CREATE TABLE IF NOT EXISTS city_poi_cache (
    city       TEXT NOT NULL,
    category   TEXT NOT NULL,
    sort       TEXT NOT NULL,                  -- 'composite' | 'hot'
    payload    TEXT NOT NULL,                 -- JSON array of PoiOut
    fetched_at TEXT NOT NULL,
    -- 'distance' 不在这一列里：它不查上游，拿 composite 那份自己算直线距离重排。
    PRIMARY KEY (city, category, sort)
);

-- 暂存区（想去清单）：先丢想法，再择日排进行程。与 places 分表——
-- 暂存项不参与优化/排程，混进 places 会污染排序与时间线。
CREATE TABLE IF NOT EXISTS stash (
    id          TEXT PRIMARY KEY,
    trip_id     TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    address     TEXT NOT NULL DEFAULT '',
    lng         REAL NOT NULL,
    lat         REAL NOT NULL,
    amap_poi_id TEXT NOT NULL DEFAULT '',
    added_by    TEXT NOT NULL DEFAULT '',
    photo_url   TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stash_trip ON stash(trip_id, created_at);

-- -- M22: 旅行清单、费用分摊 ------------------------------------------------------------

-- 出行清单：打包要带什么、出发前要办什么。与 places/stash 无关（那些是有坐标的点子，
-- 这一张只是待办），也不参与优化与排程，所以单独一张表、单独一份 sort_index。
CREATE TABLE IF NOT EXISTS checklist_items (
    id         TEXT PRIMARY KEY,
    trip_id    TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    sort_index INTEGER NOT NULL,                  -- 稠密 0..N-1，按行程整体排序
    text       TEXT NOT NULL,
    done       INTEGER NOT NULL DEFAULT 0,
    added_by   TEXT NOT NULL DEFAULT '',
    rev        INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checklist_trip ON checklist_items(trip_id, sort_index);

-- 费用：一笔一笔记，AA 靠 split_ids 算。分摊人存**创建当下解析好的 client_id 列表**，
-- 不存「全体」这种引用——名册是活的，今天 AA 给 3 个人，明天有人退出行程，回头再看
-- 那笔账不该自动变成 2 个人摊。名单写在行上，账就定格在记下的那一刻。
CREATE TABLE IF NOT EXISTS expenses (
    id           TEXT PRIMARY KEY,
    trip_id      TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    category     TEXT NOT NULL DEFAULT 'other',   -- transport|lodging|food|ticket|shopping|other
    paid_by      TEXT NOT NULL DEFAULT '',        -- client_id
    paid_by_name TEXT NOT NULL DEFAULT '',        -- 名字快照：成员改名/退出不影响历史账
    split_ids    TEXT NOT NULL DEFAULT '[]',      -- JSON 数组，至少 1 人
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    rev          INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_expenses_trip ON expenses(trip_id, created_at);

-- -- M30: 同行聊天 ---------------------------------------------------------------------

-- 一句留言一行。与 expenses 恰好相反：**这里不存昵称快照**（`client_id` 是唯一身份），
-- 因为账要定格在记下的那一刻，而话要认得出现在那个人——同伴改了昵称，历史气泡上的名字
-- 跟着变才是对的；落一份 `from_name` 就成了没人负责改对的第二个真相源。
-- 锚点同样只存 id：改名跟着变，那张卡被删掉时读成「这一站已不在行程里」并停止跳转。
-- 软删（`deleted_at`）而不是硬删：**聊天的位置就是语义**，撤销必须回到原处，
-- 而放回末尾会让「那家馆子换成早上去吧」接不上它上面那句。
CREATE TABLE IF NOT EXISTS messages (
    id           TEXT PRIMARY KEY,
    trip_id      TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    client_id    TEXT NOT NULL DEFAULT '',        -- 谁说的；只存 id
    text         TEXT NOT NULL,
    ref_place_id TEXT NOT NULL DEFAULT '',        -- 可空（空串 = 不挂锚点）
    ref_day_id   TEXT NOT NULL DEFAULT '',        -- 与 ref_place_id 互斥，最多挂一个
    created_at   TEXT NOT NULL,
    deleted_at   TEXT                             -- 非空 = 已删；撤销就是把它清回 NULL
);
-- 只按 trip_id 建索引：rowid 不许出现在索引定义里（SQLite 直接报 no such column），
-- 而「一个行程的最近 N 句」本来就是过滤完再按 rowid 倒着数，剩不了几行。
CREATE INDEX IF NOT EXISTS idx_messages_trip ON messages(trip_id);

-- -- 日头天气：两张各自过期的缓存 -------------------------------------------------------

-- 天气接口只认 6 位 adcode，而 trips.city 存的是中文名，所以每次看天气要先换一次 adcode。
-- 行政区划几乎不变，命中给 30 天；查无此城也存（ok=0，1 小时），否则每次开页都重问一遍。
CREATE TABLE IF NOT EXISTS city_adcode_cache (
    city       TEXT PRIMARY KEY,
    adcode     TEXT NOT NULL DEFAULT '',
    ok         INTEGER NOT NULL DEFAULT 1,
    fetched_at TEXT NOT NULL
);

-- 预报本身几小时才刷一次，命中给 6 小时。**按城市存一条，不按天存**：一趟 5 天的行程
-- 共用这一份，绝不会出现「为每一天各发一次请求」。ok=0（上游失败/返回空）只顶 5 分钟，
-- 免得一次偶发的限流把这座城市的天气冻死半天。
CREATE TABLE IF NOT EXISTS weather_cache (
    adcode     TEXT PRIMARY KEY,
    payload    TEXT NOT NULL,                  -- JSON array of WeatherCast
    ok         INTEGER NOT NULL DEFAULT 1,
    fetched_at TEXT NOT NULL
);
