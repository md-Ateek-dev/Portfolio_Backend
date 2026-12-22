import mongoose from 'mongoose';

// ─── Admin Schema ────────────────────────────────────────────────────────────
// `password` always holds a bcrypt hash (never plain text).
const adminSchema = new mongoose.Schema({
    username: { type: String, required: true, trim: true },
    password: { type: String, required: true },
}, { timestamps: true });

// ─── Skills Schema ────────────────────────────────────────────────────────────
const skillSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 60 },
    iconName: { type: String, default: 'FaCode', trim: true, maxlength: 60 },
    category: {
        type: String,
        enum: ['Frontend', 'Backend', 'Database', 'Tools', ''],
        default: '',
    },
    // Legacy fields – kept optional so old records still load
    percent: { type: Number, min: 0, max: 100 },
    color: { type: String },
}, { timestamps: true });

// ─── Stats Schema ─────────────────────────────────────────────────────────────
const statsSchema = new mongoose.Schema({
    experience: { type: String, default: '1+', trim: true, maxlength: 20 },
    projects: { type: String, default: '5+', trim: true, maxlength: 20 },
    clients: { type: String, default: '', trim: true, maxlength: 20 },
}, { timestamps: true });

// ─── Project Schema ───────────────────────────────────────────────────────────
const projectSchema = new mongoose.Schema({
    w_imag: { type: String, default: '', trim: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    category: { type: String, default: '', trim: true, maxlength: 60 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    technologies: { type: [String], default: [] },
    year: { type: String, default: '', trim: true, maxlength: 10 },
    link: { type: String, default: '', trim: true },
    github: { type: String, default: '', trim: true },
}, { timestamps: true });

export const Admin = mongoose.model('Admin', adminSchema);
export const Skill = mongoose.model('Skill', skillSchema);
export const Stats = mongoose.model('Stats', statsSchema);
export const Project = mongoose.model('Project', projectSchema);
