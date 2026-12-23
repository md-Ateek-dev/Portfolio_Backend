import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { rateLimit } from 'express-rate-limit';
import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import { Admin, Skill, Stats, Project } from './models.js';

dotenv.config();

// Secrets come from the host's environment variables (Render → Environment);
// .env is only for local development and is not in git. Without a database URL
// the API cannot work, so stop here: the host then marks the deploy as failed
// and keeps the previous version running instead of serving a broken API.
if (!process.env.MONGO_URI) {
    console.error('❌ MONGO_URI is not set. Add it under Render → Environment (or in .env locally).');
    process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 5000;

// ─── Config ───────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://ateek.netlify.app,http://localhost:5173,http://localhost:4173')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    JWT_SECRET = crypto.randomBytes(48).toString('hex');
    console.warn('⚠️  JWT_SECRET is not set – using a temporary secret. Admin sessions will end whenever the server restarts.');
}
const TOKEN_TTL = '12h';

// ─── Middleware ───────────────────────────────────────────────────────────────
app.set('trust proxy', 1); // correct client IPs behind Render/Railway/Heroku proxies
app.disable('x-powered-by');

// Public GET requests are open to any origin; anything that changes data
// (and its preflight) is only accepted from the allowed origins.
app.use(cors((req, callback) => {
    const origin = req.header('Origin');
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const allowed = !origin || isRead || ALLOWED_ORIGINS.includes(origin);
    callback(null, { origin: allowed ? (origin || true) : false });
}));
app.use(express.json({ limit: '100kb' }));

// ─── MongoDB Connection ───────────────────────────────────────────────────────
mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000,
})
    .then(() => console.log('✅ MongoDB connected'))
    .catch((err) => console.error('❌ MongoDB connection failed:', err.message));

// ─── Default seed data (only used when the collections are empty) ─────────────
const defaultSkills = [
    { iconName: 'FaHtml5', name: 'HTML5', category: 'Frontend' },
    { iconName: 'FaCss3Alt', name: 'CSS3', category: 'Frontend' },
    { iconName: 'FaJsSquare', name: 'JavaScript', category: 'Frontend' },
    { iconName: 'FaReact', name: 'React', category: 'Frontend' },
    { iconName: 'FaBootstrap', name: 'Bootstrap', category: 'Frontend' },
    { iconName: 'FaNodeJs', name: 'Node.js', category: 'Backend' },
    { iconName: 'SiExpress', name: 'Express', category: 'Backend' },
    { iconName: 'SiMongodb', name: 'MongoDB', category: 'Database' },
];

// Placeholder projects that older versions of this server seeded into an empty
// database. Matched on exact title + description so real projects are never touched.
const LEGACY_DEMO_PROJECTS = [
    { title: 'Mobile Banking App', description: 'Secure banking application with biometric authentication' },
    { title: 'E-Commerce Platform', description: 'Modern e-commerce solution with React & Node.js' },
];

const isBcryptHash = (value) => typeof value === 'string' && /^\$2[aby]\$\d{2}\$/.test(value);

async function setupOnConnect() {
    // ── Admin account ──
    const { ADMIN_USER, ADMIN_PASSWORD } = process.env;
    if (ADMIN_USER && ADMIN_PASSWORD) {
        const password = await bcrypt.hash(ADMIN_PASSWORD, 12);
        await Admin.findOneAndUpdate({}, { username: ADMIN_USER, password }, { upsert: true, returnDocument: 'after' });
        await Admin.deleteMany({ username: { $ne: ADMIN_USER } });
        console.log('✅ Admin credentials synced from environment');
    } else {
        // One-time migration: hash any legacy plain-text password left in the DB
        const admins = await Admin.find();
        for (const admin of admins) {
            if (!isBcryptHash(admin.password)) {
                admin.password = await bcrypt.hash(admin.password, 12);
                await admin.save();
                console.log(`🔐 Migrated admin "${admin.username}" to a hashed password`);
            }
        }
        console.warn('⚠️  ADMIN_USER / ADMIN_PASSWORD are not set – using the existing admin account. Set them to change the login.');
    }

    // ── Clean up placeholder content that older versions seeded ──
    const { deletedCount } = await Project.deleteMany({ $or: LEGACY_DEMO_PROJECTS });
    if (deletedCount) console.log(`🧹 Removed ${deletedCount} placeholder demo project(s)`);
    await Stats.updateMany({ clients: 'Pending..' }, { $set: { clients: '' } });

    // ── Seed ──
    if (await Skill.countDocuments() === 0) await Skill.insertMany(defaultSkills);
    if (await Stats.countDocuments() === 0) await Stats.create({ experience: '1+', projects: '5+', clients: '' });
    console.log('✅ Startup checks complete');
}

mongoose.connection.once('open', () => {
    setupOnConnect().catch((err) => console.error('❌ Startup setup failed:', err.message));
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined).map((k) => [k, obj[k]]));
const SKILL_FIELDS = ['iconName', 'name', 'category', 'percent', 'color'];
const STATS_FIELDS = ['experience', 'projects', 'clients'];
const PROJECT_FIELDS = ['w_imag', 'title', 'category', 'description', 'technologies', 'year', 'link', 'github'];

const fail = (res, status, message, err) => {
    if (err) console.error(`❌ ${message}:`, err.message);
    return res.status(status).json({ error: message });
};

/** Rebuild the static (prerendered) frontend after content changes – debounced. */
let rebuildTimer = null;
function scheduleSiteRebuild() {
    const hook = process.env.NETLIFY_BUILD_HOOK;
    if (!hook) return;
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
        fetch(hook, { method: 'POST' })
            .then((r) => console.log(`🔁 Netlify rebuild triggered (${r.status})`))
            .catch((err) => console.error('❌ Netlify rebuild hook failed:', err.message));
    }, 60_000);
}

// ─── Auth ─────────────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
    const header = req.get('Authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return fail(res, 401, 'Authentication required');
    try {
        req.admin = jwt.verify(token, JWT_SECRET);
        return next();
    } catch {
        return fail(res, 401, 'Session expired or invalid – please log in again');
    }
}

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
});

// Used to keep response time similar when the username does not exist
const DUMMY_HASH = bcrypt.hashSync('not-the-password', 10);

app.post('/api/auth/login', loginLimiter, async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
        return fail(res, 400, 'Username and password are required');
    }
    try {
        const admin = await Admin.findOne({ username });
        const ok = await bcrypt.compare(password, admin?.password && isBcryptHash(admin.password) ? admin.password : DUMMY_HASH);
        if (!admin || !ok) return fail(res, 401, 'Invalid username or password');

        const token = jwt.sign({ sub: String(admin._id), username: admin.username }, JWT_SECRET, { expiresIn: TOKEN_TTL });
        return res.json({ token, expiresIn: TOKEN_TTL });
    } catch (err) {
        return fail(res, 500, 'Server error during authentication', err);
    }
});

// ─── Combined portfolio (single request for faster load) ──────────────────────
app.get('/api/portfolio', async (req, res) => {
    try {
        const [skills, stats, projects] = await Promise.all([
            Skill.find().sort({ createdAt: 1 }).lean(),
            Stats.findOne().lean(),
            Project.find().sort({ createdAt: -1 }).lean(),
        ]);
        res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        res.json({ skills, stats, projects });
    } catch (err) {
        fail(res, 500, 'Could not load portfolio data', err);
    }
});

// ─── Skills ───────────────────────────────────────────────────────────────────
app.get('/api/skills', async (req, res) => {
    try {
        const skills = await Skill.find().sort({ createdAt: 1 }).lean();
        res.set('Cache-Control', 'public, max-age=60');
        res.json(skills);
    } catch (err) {
        fail(res, 500, 'Could not load skills', err);
    }
});

app.post('/api/skills', requireAuth, async (req, res) => {
    try {
        const skill = await Skill.create(pick(req.body, SKILL_FIELDS));
        scheduleSiteRebuild();
        res.status(201).json(skill);
    } catch (err) {
        fail(res, 400, 'Invalid skill data', err);
    }
});

app.put('/api/skills/:id', requireAuth, async (req, res) => {
    try {
        const skill = await Skill.findByIdAndUpdate(req.params.id, pick(req.body, SKILL_FIELDS), { returnDocument: 'after', runValidators: true });
        if (!skill) return res.status(404).json({ error: 'Skill not found' });
        scheduleSiteRebuild();
        res.json(skill);
    } catch (err) {
        fail(res, 400, 'Invalid skill data', err);
    }
});

app.delete('/api/skills/:id', requireAuth, async (req, res) => {
    try {
        await Skill.findByIdAndDelete(req.params.id);
        scheduleSiteRebuild();
        res.json({ message: 'Skill deleted' });
    } catch (err) {
        fail(res, 500, 'Could not delete skill', err);
    }
});

// ─── Stats ────────────────────────────────────────────────────────────────────
app.get('/api/stats', async (req, res) => {
    try {
        const stats = await Stats.findOne().lean();
        res.set('Cache-Control', 'public, max-age=60');
        res.json(stats);
    } catch (err) {
        fail(res, 500, 'Could not load stats', err);
    }
});

app.put('/api/stats', requireAuth, async (req, res) => {
    try {
        const stats = await Stats.findOneAndUpdate({}, pick(req.body, STATS_FIELDS), { returnDocument: 'after', upsert: true, runValidators: true });
        scheduleSiteRebuild();
        res.json(stats);
    } catch (err) {
        fail(res, 400, 'Invalid stats data', err);
    }
});

// ─── Projects ─────────────────────────────────────────────────────────────────
app.get('/api/projects', async (req, res) => {
    try {
        const projects = await Project.find().sort({ createdAt: -1 }).lean();
        res.set('Cache-Control', 'public, max-age=60');
        res.json(projects);
    } catch (err) {
        fail(res, 500, 'Could not load projects', err);
    }
});

app.post('/api/projects', requireAuth, async (req, res) => {
    try {
        const project = await Project.create(pick(req.body, PROJECT_FIELDS));
        scheduleSiteRebuild();
        res.status(201).json(project);
    } catch (err) {
        fail(res, 400, 'Invalid project data', err);
    }
});

app.put('/api/projects/:id', requireAuth, async (req, res) => {
    try {
        const project = await Project.findByIdAndUpdate(req.params.id, pick(req.body, PROJECT_FIELDS), { returnDocument: 'after', runValidators: true });
        if (!project) return res.status(404).json({ error: 'Project not found' });
        scheduleSiteRebuild();
        res.json(project);
    } catch (err) {
        fail(res, 400, 'Invalid project data', err);
    }
});

app.delete('/api/projects/:id', requireAuth, async (req, res) => {
    try {
        await Project.findByIdAndDelete(req.params.id);
        scheduleSiteRebuild();
        res.json({ message: 'Project deleted' });
    } catch (err) {
        fail(res, 500, 'Could not delete project', err);
    }
});

// ─── Image upload (Cloudinary) ────────────────────────────────────────────────
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
});

const CLOUDINARY_KEYS = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
const missingCloudinaryKeys = CLOUDINARY_KEYS.filter((key) => !process.env[key]);
if (missingCloudinaryKeys.length) {
    console.warn(`⚠️  ${missingCloudinaryKeys.join(', ')} not set – image uploads will fail. Add them under Render → Environment.`);
}

// The file is held in memory (max 5 MB) and streamed straight to Cloudinary.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
});

function uploadToCloudinary(buffer) {
    return new Promise((resolve, reject) => {
        cloudinary.uploader
            .upload_stream(
                {
                    folder: 'portfolio_projects',
                    resource_type: 'image',
                    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
                },
                (err, result) => (err ? reject(err) : resolve(result)),
            )
            .end(buffer);
    });
}

app.post('/api/upload', requireAuth, (req, res) => {
    if (missingCloudinaryKeys.length) {
        return fail(res, 503, 'Image uploads are not set up on the server: Cloudinary keys are missing in its environment variables');
    }
    upload.single('image')(req, res, async (err) => {
        if (err?.code === 'LIMIT_FILE_SIZE') return fail(res, 400, 'Image must be 5 MB or smaller', err);
        if (err) return fail(res, 400, 'Image upload failed', err);
        if (!req.file) return fail(res, 400, 'Please choose a JPG, PNG or WebP image');
        try {
            const result = await uploadToCloudinary(req.file.buffer);
            return res.status(201).json({ w_imag: result.secure_url });
        } catch (uploadErr) {
            if (uploadErr?.http_code === 401) {
                return fail(res, 502, "Image upload failed: Cloudinary rejected the server's API key/secret – check them in the server's environment variables", uploadErr);
            }
            return fail(res, 400, 'Image upload failed', uploadErr);
        }
    });
});

// ─── Health check & fallbacks ─────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'Portfolio API running 🚀' }));
app.use('/api', (req, res) => fail(res, 404, 'Not found'));

app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
