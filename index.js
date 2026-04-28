const express    = require('express');
const bodyParser = require('body-parser');
const cors       = require('cors');
const crypto     = require('crypto');
const mongoose   = require('mongoose');
const Redis      = require('ioredis');
const path       = require('path');

const app  = express();
const PORT = process.env.PORT || 3001;

// ─── 环境配置 ────────────────────────────────────────────────────────────────
const MONGO_URI   = process.env.MONGO_URI   || 'mongodb://127.0.0.1:27017/jitsi_backend';
const REDIS_HOST  = process.env.REDIS_HOST  || '127.0.0.1';
const REDIS_PORT  = process.env.REDIS_PORT  || 6379;
const REDIS_PASS  = process.env.REDIS_PASS  || '';

// 邀请码验证：同一 IP 每分钟最多尝试 10 次
const RATE_LIMIT  = 10;
const RATE_WINDOW = 60; // 秒

// ─── 中间件 ──────────────────────────────────────────────────────────────────
app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── MongoDB 连接 ────────────────────────────────────────────────────────────
mongoose.connect(MONGO_URI).then(() => {
    console.log('✅ MongoDB connected');
}).catch(err => {
    console.error('❌ MongoDB connection failed:', err.message);
});

// ─── Redis 连接 ──────────────────────────────────────────────────────────────
// 优先使用 REDIS_URL（Railway 自动提供），否则用独立变量
const REDIS_URL = process.env.REDIS_URL || process.env.REDIS_PUBLIC_URL || '';

const redis = REDIS_URL
    ? new Redis(REDIS_URL, { lazyConnect: true })
    : new Redis({
        host:     REDIS_HOST,
        port:     Number(REDIS_PORT),
        password: REDIS_PASS || undefined,
        lazyConnect: true,
    });

redis.connect().then(() => {
    console.log('✅ Redis connected');
}).catch(err => {
    console.warn('⚠️  Redis not available, rate limiting disabled:', err.message);
});

// ─── Mongoose Models ─────────────────────────────────────────────────────────

const LineSchema = new mongoose.Schema({
    id:        { type: String, default: () => String(Date.now()) },
    label:     { type: String, required: true },
    url:       { type: String, required: true },
    createdAt: { type: Date,   default: Date.now },
});
const Line = mongoose.model('Line', LineSchema);

const InviteSchema = new mongoose.Schema({
    code:         { type: String, required: true, unique: true, uppercase: true },
    validFrom:    { type: Date,   default: null },
    validUntil:   { type: Date,   default: null },
    allowedLines: { type: [ String ], default: [] },
    maxUses:      { type: Number, default: null },
    uses:         { type: Number, default: 0 },
    createdAt:    { type: Date,   default: Date.now },
});
const Invite = mongoose.model('Invite', InviteSchema);

const SettingSchema = new mongoose.Schema({
    key:   { type: String, required: true, unique: true },
    value: mongoose.Schema.Types.Mixed,
});
const Setting = mongoose.model('Setting', SettingSchema);

const AdminSchema = new mongoose.Schema({
    password: { type: String, required: true },
    apiKey:   { type: String, required: true },
});
const Admin = mongoose.model('Admin', AdminSchema);

// ─── 轮询计数器 ──────────────────────────────────────────────────────────────
let pollingIndex = 0;

function pickLine(lines) {
    if (!lines || lines.length === 0) return null;
    const line = lines[pollingIndex % lines.length];
    pollingIndex++;
    return line;
}

// ─── 初始化默认数据 ───────────────────────────────────────────────────────────
async function initDB() {
    const admin = await Admin.findOne();
    if (!admin) {
        await Admin.create({
            password: 'admin123',
            apiKey:   crypto.randomBytes(16).toString('hex'),
        });
        console.log('🔑 Default admin created. Password: admin123');
    }

    const autoPolling = await Setting.findOne({ key: 'autoPolling' });
    if (!autoPolling) {
        await Setting.create({ key: 'autoPolling', value: false });
    }
}

// ─── 管理员鉴权中间件 ─────────────────────────────────────────────────────────
async function adminAuth(req, res, next) {
    const token = req.headers['x-admin-token'] || req.query.token;
    const admin = await Admin.findOne();
    if (!admin || !token || token !== admin.apiKey) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    next();
}

// ─── IP 频率限制（Redis） ─────────────────────────────────────────────────────
async function rateLimit(req, res, next) {
    try {
        const ip  = req.ip || req.connection.remoteAddress || 'unknown';
        const key = `rl:verify:${ip}`;
        const cnt = await redis.incr(key);
        if (cnt === 1) await redis.expire(key, RATE_WINDOW);
        if (cnt > RATE_LIMIT) {
            return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
        }
    } catch {
        // Redis 不可用时跳过限流，不影响主流程
    }
    next();
}

// ════════════════════════════════════════════════════════════════════════════
// PUBLIC ROUTES
// ════════════════════════════════════════════════════════════════════════════

// 验证邀请码 → 返回会议地址
app.post('/api/verify-invite', rateLimit, async (req, res) => {
    try {
        const { code, room } = req.body || {};
        if (!code) return res.status(400).json({ error: '请输入邀请码' });

        // 优先从 Redis 缓存查邀请码
        let invite = null;
        try {
            const cached = await redis.get(`invite:${code.trim().toUpperCase()}`);
            if (cached) invite = JSON.parse(cached);
        } catch {}

        if (!invite) {
            invite = await Invite.findOne({ code: code.trim().toUpperCase() });
            if (invite) {
                // 写入 Redis 缓存 60 秒
                try {
                    await redis.setex(
                        `invite:${invite.code}`,
                        60,
                        JSON.stringify(invite.toObject())
                    );
                } catch {}
            }
        }

        if (!invite) return res.status(404).json({ error: '邀请码不存在' });

        const now = new Date();
        if (invite.validFrom && new Date(invite.validFrom) > now) {
            return res.status(403).json({ error: '邀请码尚未生效' });
        }
        if (invite.validUntil && new Date(invite.validUntil) < now) {
            return res.status(403).json({ error: '邀请码已过期' });
        }
        if (invite.maxUses !== null && invite.maxUses !== undefined && invite.uses >= invite.maxUses) {
            return res.status(403).json({ error: '邀请码已达到最大使用次数' });
        }

        // 使用次数 +1（写 MongoDB）
        await Invite.findOneAndUpdate(
            { code: invite.code },
            { $inc: { uses: 1 } }
        );
        // 清除 Redis 缓存，下次重新读取
        try { await redis.del(`invite:${invite.code}`); } catch {}

        // 选线路
        const allLines  = await Line.find();
        const settings  = await Setting.findOne({ key: 'autoPolling' });
        const autoPolling = settings?.value || false;
        let lineURL   = '';
        let lineLabel = '';

        if (invite.allowedLines && invite.allowedLines.length > 0) {
            const pool   = allLines.filter(l => invite.allowedLines.includes(l.id));
            const chosen = pickLine(pool);
            if (chosen) { lineURL = chosen.url; lineLabel = chosen.label; }
        } else if (autoPolling && allLines.length > 0) {
            const chosen = pickLine(allLines);
            if (chosen) { lineURL = chosen.url; lineLabel = chosen.label; }
        }

        if (!lineURL) return res.status(500).json({ error: '暂无可用线路，请联系管理员' });

        const roomName     = (room || '').trim() || ('room-' + crypto.randomBytes(4).toString('hex'));
        const conferenceURL = lineURL.replace(/\/$/, '') + '/' + encodeURIComponent(roomName);

        res.json({ ok: true, conferenceURL, lineLabel, roomName });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 获取线路列表（公开只读）
app.get('/api/lines', async (req, res) => {
    try {
        const lines = await Line.find().sort({ createdAt: 1 });
        res.json(lines);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

// 获取设置（公开只读，不含敏感信息）
app.get('/api/settings', async (req, res) => {
    try {
        const settings = await Setting.find();
        const obj = {};
        settings.forEach(s => { obj[s.key] = s.value; });
        res.json(obj);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

// ════════════════════════════════════════════════════════════════════════════
// ADMIN AUTH
// ════════════════════════════════════════════════════════════════════════════

app.post('/api/admin/login', async (req, res) => {
    try {
        const { password } = req.body || {};
        const admin = await Admin.findOne();
        if (!admin || password !== admin.password) {
            return res.status(401).json({ error: '密码错误' });
        }
        res.json({ token: admin.apiKey });
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

app.post('/api/admin/change-password', adminAuth, async (req, res) => {
    try {
        const { newPassword } = req.body || {};
        if (!newPassword || newPassword.length < 6) {
            return res.status(400).json({ error: '密码至少 6 位' });
        }
        await Admin.findOneAndUpdate({}, { password: newPassword });
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

// ════════════════════════════════════════════════════════════════════════════
// ADMIN: LINES CRUD
// ════════════════════════════════════════════════════════════════════════════

app.post('/api/lines', adminAuth, async (req, res) => {
    try {
        const { label, url } = req.body || {};
        if (!label || !url) return res.status(400).json({ error: 'label 和 url 必填' });
        const line = await Line.create({ id: String(Date.now()), label, url });
        res.json(line);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

app.put('/api/lines/:id', adminAuth, async (req, res) => {
    try {
        const { label, url } = req.body || {};
        const line = await Line.findOneAndUpdate(
            { id: req.params.id },
            { ...(label && { label }), ...(url && { url }) },
            { new: true }
        );
        if (!line) return res.status(404).json({ error: '线路不存在' });
        res.json(line);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

app.delete('/api/lines/:id', adminAuth, async (req, res) => {
    try {
        await Line.findOneAndDelete({ id: req.params.id });
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

// ════════════════════════════════════════════════════════════════════════════
// ADMIN: SETTINGS
// ════════════════════════════════════════════════════════════════════════════

app.post('/api/settings', adminAuth, async (req, res) => {
    try {
        const updates = req.body || {};
        for (const [key, value] of Object.entries(updates)) {
            await Setting.findOneAndUpdate(
                { key },
                { value },
                { upsert: true }
            );
        }
        const settings = await Setting.find();
        const obj = {};
        settings.forEach(s => { obj[s.key] = s.value; });
        res.json(obj);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

// ════════════════════════════════════════════════════════════════════════════
// ADMIN: INVITE CODES CRUD
// ════════════════════════════════════════════════════════════════════════════

app.get('/api/invites', adminAuth, async (req, res) => {
    try {
        const invites = await Invite.find().sort({ createdAt: -1 });
        res.json(invites);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

app.post('/api/invites', adminAuth, async (req, res) => {
    try {
        const { code, validFrom, validUntil, allowedLines, maxUses } = req.body || {};
        const finalCode = code
            ? code.trim().toUpperCase()
            : crypto.randomBytes(4).toString('hex').toUpperCase();

        const exists = await Invite.findOne({ code: finalCode });
        if (exists) return res.status(400).json({ error: '邀请码已存在' });

        const invite = await Invite.create({
            code:         finalCode,
            validFrom:    validFrom  || null,
            validUntil:   validUntil || null,
            allowedLines: Array.isArray(allowedLines) ? allowedLines : [],
            maxUses:      (maxUses !== undefined && maxUses !== '') ? Number(maxUses) : null,
        });
        res.json(invite);
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

app.delete('/api/invites/:code', adminAuth, async (req, res) => {
    try {
        await Invite.findOneAndDelete({ code: req.params.code.toUpperCase() });
        try { await redis.del(`invite:${req.params.code.toUpperCase()}`); } catch {}
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: '服务器错误' });
    }
});

// ─── 启动 ─────────────────────────────────────────────────────────────────────
mongoose.connection.once('open', async () => {
    await initDB();
    app.listen(PORT, () => {
        console.log(`\n🚀 Backend listening on port ${PORT}`);
        console.log(`   Admin panel : http://localhost:${PORT}/`);
        console.log(`   Invite page : http://localhost:${PORT}/invite.html`);
        console.log(`   MongoDB     : ${MONGO_URI}`);
        console.log(`   Redis       : ${REDIS_HOST}:${REDIS_PORT}\n`);
    });
});
