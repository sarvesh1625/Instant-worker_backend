const mongoose = require('mongoose');
const Job  = require('../models/Job');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const PlatformSettings   = require('../models/PlatformSettings');
const UserSubscription   = require('../models/UserSubscription');
const { createNotification } = require('./notificationController');
const { processJobStages, stagesForRadius } = require('../services/jobNotifier');
const { getPostingBlock, startPaymentOnComplete, recordWalletEntries } = require('./paymentController');
const { startCodeRequired, checkStartCode, clearStartCode } = require('./startCodeController');

const RADII_KM = [6, 15, 30, 50, 100];

// How far (km) a poster lets a job reach workers: 5 to 100. Not sent / not a number = 25 (the old fixed behaviour).
const cleanRadius = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(100, Math.max(5, n)) : 25; };

const CITY_COORDS = {
  Hyderabad:      { lat: 17.3850, lng: 78.4867 },
  Visakhapatnam:  { lat: 17.6868, lng: 83.2185 },
  Vijayawada:     { lat: 16.5062, lng: 80.6480 },
  Warangal:       { lat: 17.9689, lng: 79.5941 },
  Tirupati:       { lat: 13.6288, lng: 79.4192 },
  Bengaluru:      { lat: 12.9716, lng: 77.5946 },
  Chennai:        { lat: 13.0827, lng: 80.2707 },
  Mumbai:         { lat: 19.0760, lng: 72.8777 },
  Delhi:          { lat: 28.7041, lng: 77.1025 },
  Pune:           { lat: 18.5204, lng: 73.8567 },
};

// ── Subscription-gated early access — UNCHANGED from your original ─────────
const hasActiveSubscription = async (userId) => {
  // 'cancelled' still counts until the paid period ends
  const sub = await UserSubscription.findOne({ user: userId, $or: [{ status: 'active' }, { status: 'cancelled', currentPeriodEnd: { $gt: new Date() } }] });
  return !!sub;
};

const getEarlyAccessContext = async (userId) => {
  const settings = await PlatformSettings.getSettings();
  if (!settings.subscriptionsEnabled) {
    return { enabled: false, delayMinutes: 0, isSubscribed: false };
  }
  const isSubscribed = await hasActiveSubscription(userId);
  return { enabled: true, delayMinutes: settings.earlyAccessMinutes, isSubscribed };
};

// ── Start time must not be in the past ─────────────────────────────────────
// India only, so times are read as Indian time (UTC+5:30) whatever time zone the server runs in.
// The app sends "Wed, 18 Nov" + "6:00 AM", the website sends "2026-11-18" + "06:00". Anything we
// cannot read is let through (the apps check it too), so an odd typed value never blocks posting.
const IST_MS = 330 * 60 * 1000;
const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const parseStartIST = (startDate, startTime) => {
  const ds = String(startDate || '').trim();
  if (!ds) return null;
  const nowIst = Date.now() + IST_MS;
  let y, mo, day;
  let m = ds.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) { y = +m[1]; mo = +m[2] - 1; day = +m[3]; }
  else {
    m = ds.match(/(\d{1,2})\s*([A-Za-z]{3})/);
    if (!m) return null;
    mo = MONTHS.indexOf(m[2].toLowerCase());
    if (mo < 0) return null;
    day = +m[1];
    y = new Date(nowIst).getUTCFullYear();
    // a day and month with no year that is long past means next year (e.g. "2 Jan" typed in December)
    if (Date.UTC(y, mo, day) < nowIst - 180 * 86400000) y += 1;
  }
  let h = 0, mi = 0, hasTime = false;
  const ts = String(startTime || '').trim();
  let tm = ts.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?$/i);
  if (tm) { h = (+tm[1]) % 12 + (/p/i.test(tm[3]) ? 12 : 0); mi = +(tm[2] || 0); hasTime = true; }
  else if ((tm = ts.match(/^(\d{1,2}):(\d{2})$/))) { h = +tm[1]; mi = +tm[2]; hasTime = true; }
  return { at: Date.UTC(y, mo, day, h, mi), dayStart: Date.UTC(y, mo, day), hasTime };
};
const startIsPast = (startDate, startTime) => {
  const st = parseStartIST(startDate, startTime);
  if (!st) return false;
  const nowIst = Date.now() + IST_MS;
  const todayStart = Math.floor(nowIst / 86400000) * 86400000;
  return st.hasTime ? st.at < nowIst - 10 * 60 * 1000 : st.dayStart < todayStart;   // 10 minutes of grace
};

const createJob = async (req, res) => {
  try {
    // Payment rule: a poster with an unconfirmed worker payment cannot post.
    const block = await getPostingBlock(req.user);
    if (block.blocked) {
      return res.status(403).json({
        success: false,
        code: 'PAYMENT_PENDING',
        pending: block.pending,
        message: 'You have reached the limit of 4 new posts while a worker code is still not entered. Enter the worker\'s code to post more.',
      });
    }

    const { title, skill, description, city, area, wage, workersNeeded, duration, startDate, startTime, jobType, urgentWithinHours, lat, lng, radiusKm } = req.body;

    if ((jobType || 'regular') !== 'urgent' && startIsPast(startDate, startTime)) {
      return res.status(400).json({ success: false, message: 'That start time has already passed. Please choose a later time.' });
    }

    const location = { city, area };
    const latNum = parseFloat(lat);
    const lngNum = parseFloat(lng);

    if (!isNaN(latNum) && !isNaN(lngNum)) {
      location.lat = latNum;
      location.lng = lngNum;
      location.point = { type: 'Point', coordinates: [lngNum, latNum] };
    } else if (CITY_COORDS[city]) {
      const c = CITY_COORDS[city];
      location.lat = c.lat;
      location.lng = c.lng;
      location.point = { type: 'Point', coordinates: [c.lng, c.lat] };
    }

    const job = await Job.create({
      postedBy: req.user._id, title, skill, description, location,
      wage, workersNeeded, duration, startDate, startTime, jobType: jobType || 'regular',
      urgentWithinHours: urgentWithinHours || 2,
      radiusKm: cleanRadius(radiusKm),
      notifyStages: stagesForRadius(cleanRadius(radiusKm)).length,
    });

    try {
      await User.findByIdAndUpdate(req.user._id, { $inc: { 'poster.totalJobsPosted': 1 } });
    } catch (e) {}

    // Start the nearby-worker notification flow (6 km now, 15 km at 10 min,
    // 25 km at 15 min — see services/jobNotifier.js). Not awaited: posting
    // the job never waits on, or fails because of, notifications.
    processJobStages(job._id).catch(err => console.error('Job notify error:', err.message));

    res.status(201).json({ success: true, job });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// A poster can fix a new post for the first 2 minutes, and only until someone has applied
// (workers who applied must not see the pay or the place change under them).
const EDIT_WINDOW_MS = 2 * 60 * 1000;

const updateJob = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    if (job.postedBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }
    if (Date.now() - new Date(job.createdAt).getTime() > EDIT_WINDOW_MS) {
      return res.status(400).json({ success: false, code: 'EDIT_EXPIRED', message: 'A post can be edited only in the first 2 minutes.' });
    }
    if (job.status !== 'open') {
      return res.status(400).json({ success: false, message: 'This job is no longer open.' });
    }
    if ((job.applicants || []).length > 0) {
      return res.status(400).json({ success: false, code: 'EDIT_HAS_APPLICANTS', message: 'Someone has already applied, so this post can no longer be edited.' });
    }

    const b = req.body || {};
    const next = {
      title: b.title !== undefined ? cleanText(b.title, 120) : job.title,
      skill: b.skill !== undefined ? cleanText(b.skill, 40) : job.skill,
      description: b.description !== undefined ? cleanText(b.description, 1000) : job.description,
      duration: b.duration !== undefined ? cleanText(b.duration, 30) : job.duration,
      startDate: b.startDate !== undefined ? cleanText(b.startDate, 30) : job.startDate,
      startTime: b.startTime !== undefined ? cleanText(b.startTime, 20) : job.startTime,
      wage: b.wage !== undefined ? Number(b.wage) : job.wage,
      workersNeeded: b.workersNeeded !== undefined ? Math.round(Number(b.workersNeeded)) : job.workersNeeded,
    };
    if (!next.title || !next.skill) return res.status(400).json({ success: false, message: 'Title and skill are required' });
    if (!Number.isFinite(next.wage) || next.wage <= 0) return res.status(400).json({ success: false, message: 'Enter a valid wage' });
    if (!Number.isFinite(next.workersNeeded) || next.workersNeeded < 1 || next.workersNeeded > 500) {
      return res.status(400).json({ success: false, message: 'Enter a valid number of workers' });
    }
    if (job.jobType !== 'urgent' && (b.startDate !== undefined || b.startTime !== undefined) && startIsPast(next.startDate, next.startTime)) {
      return res.status(400).json({ success: false, message: 'That start time has already passed. Please choose a later time.' });
    }

    Object.assign(job, next);   // location, job type and distance are not editable
    await job.save();
    res.status(200).json({ success: true, job });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A logged-in WORKER only sees jobs for their own skill(s) (main skill + extra skills), same rule the
// notification flow uses. Returns null (= no restriction) for posters, visitors, and for a worker who has
// not saved any skill yet (otherwise their list would be empty with no way to fix it).
const workerSkillFilter = async (user) => {
  if (!user || !user._id) return null;
  const u = await User.findById(user._id).select('role worker.skill worker.skills').lean();
  if (!u || u.role !== 'worker') return null;
  const names = [...new Set([u.worker && u.worker.skill, ...((u.worker && u.worker.skills) || [])]
    .filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))];
  return names.length ? names.map(s => new RegExp(`^${escapeRegex(s)}$`, 'i')) : null;
};


// ── Phone numbers ─────────────────────────────────────────────────────────
// A phone number only travels to someone who is allowed to call: the poster and an
// accepted worker, while the pair's chat/call is open (accepted and not yet paid).
// Everyone else — other workers, anonymous visitors, a pair whose job is closed —
// gets the profile with no phone.
const idOf = (x) => String((x && x._id) || x);
const contactOpen = (a) => !!(a && a.chatUnlocked && !a.contactClosed);

// Team members typed in by a team leader: plain capped text, phone optional (10-digit Indian mobile).
const cleanText = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001F\u007F<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanMembers = (raw, crewSize) => {
  if (raw === undefined || raw === null || raw === '') return { members: [] };
  if (!Array.isArray(raw)) return { error: 'Invalid team members.' };
  if (raw.length > Math.max(0, crewSize - 1)) return { error: `A team of ${crewSize} can list at most ${Math.max(0, crewSize - 1)} other members.` };
  const members = [];
  for (const m of raw) {
    const name = cleanText(m && m.name, 40);
    if (!name) return { error: 'Each team member needs a name.' };
    let phone = String((m && m.phone) || '').replace(/\D/g, '');
    if (phone.length === 12 && phone.startsWith('91')) phone = phone.slice(2);
    if (phone && !/^[6-9]\d{9}$/.test(phone)) return { error: `The phone number for ${name} is not valid.` };
    members.push({ name, phone, skill: cleanText(m && m.skill, 30) });
  }
  return { members };
};

const scrubJob = (o, viewerId) => {
  const me = viewerId ? String(viewerId) : null;
  const iAmPoster = !!me && me === idOf(o.postedBy);
  const myApp = me ? (o.applicants || []).find(a => idOf(a.worker) === me) : null;
  if (o.postedBy && o.postedBy.phone !== undefined && !(myApp && contactOpen(myApp))) {
    o.postedBy = { ...o.postedBy, phone: undefined };
  }
  o.applicants = (o.applicants || []).map(a => {
    const isMe = !!me && idOf(a.worker) === me;
    if (a.worker && a.worker.phone !== undefined) {
      if (!isMe && !(iAmPoster && contactOpen(a))) a.worker = { ...a.worker, phone: undefined };
    }
    // Team members: only the poster and the leader see them; their phones follow the same rule as the leader's.
    if (Array.isArray(a.members) && a.members.length) {
      if (!isMe && !iAmPoster) a.members = [];
      else if (!isMe && !contactOpen(a)) a.members = a.members.map(m => ({ name: m.name, skill: m.skill }));
    }
    return a;
  });
  return o;
};
const scrubMany = (docs, viewerId) => docs.map(d => scrubJob(d.toObject ? d.toObject() : d, viewerId));

// Jobs disappear from the workers' lists, and stop taking new applications, this many days after posting.
// Work already accepted is not affected (it stays in My Work). Override with JOB_LIFETIME_DAYS in env.
const JOB_LIFETIME_DAYS = Number(process.env.JOB_LIFETIME_DAYS) > 0 ? Number(process.env.JOB_LIFETIME_DAYS) : 4;
const expiryCutoff = () => new Date(Date.now() - JOB_LIFETIME_DAYS * 24 * 60 * 60 * 1000);

// Seats: an accepted applicant fills `crewSize` seats (a team leader brings several workers).
const crewOf = (a) => Math.max(1, Number(a && a.crewSize) || 1);
const seatsTaken = (job) => job.applicants.filter(a => a.status === 'accepted').reduce((n, a) => n + crewOf(a), 0);

const getJobs = async (req, res) => {
  try {
    const { skill, city, jobType, page = 1, limit = 20, lat, lng } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const baseMatch = { status: 'open', createdAt: { $gte: expiryCutoff() } };
    const conds = [];
    if (skill && skill.trim()) conds.push({ skill: { $regex: `^${escapeRegex(skill.trim())}$`, $options: 'i' } });
    const mySkills = await workerSkillFilter(req.user);
    if (mySkills) conds.push({ skill: { $in: mySkills } });
    if (conds.length) baseMatch.$and = conds;
    if (jobType) baseMatch.jobType = jobType;

    let earlyAccess = { enabled: false, delayMinutes: 0, isSubscribed: false };
    if (req.user) {
      earlyAccess = await getEarlyAccessContext(req.user._id);
    }
    if (earlyAccess.enabled && !earlyAccess.isSubscribed) {
      const cutoff = new Date(Date.now() - earlyAccess.delayMinutes * 60 * 1000);
      baseMatch.createdAt = { $gte: expiryCutoff(), $lte: cutoff };
    }

    const userLat = parseFloat(lat);
    const userLng = parseFloat(lng);
    const hasGeo = !isNaN(userLat) && !isNaN(userLng);

    if (hasGeo) {
      let matches = [];
      let usedRadiusKm = RADII_KM[RADII_KM.length - 1];

      for (const radiusKm of RADII_KM) {
        matches = await Job.aggregate([
          {
            $geoNear: {
              near: { type: 'Point', coordinates: [userLng, userLat] },
              distanceField: 'distanceMeters',
              maxDistance: radiusKm * 1000,
              spherical: true,
              query: baseMatch,
            },
          },
          { $sort: { distanceMeters: 1 } },
          { $project: { _id: 1, distanceMeters: 1, radiusKm: 1 } },
        ]);
        // A job only reaches as far as its poster chose (older jobs without a distance: 30 km, as before).
        matches = matches.filter(m => m.distanceMeters <= (m.radiusKm || 30) * 1000);
        if (matches.length > 0) { usedRadiusKm = radiusKm; break; }
      }

      const total = matches.length;
      const pageSlice = matches.slice(skip, skip + Number(limit));
      const idOrder = pageSlice.map(m => m._id);

      let jobs = await Job.find({ _id: { $in: idOrder } })
        .populate('postedBy', 'name phone')
        .populate('applicants.worker', 'name phone');

      const distanceById = new Map(pageSlice.map(m => [m._id.toString(), m.distanceMeters]));
      jobs = idOrder
        .map(id => jobs.find(j => j._id.toString() === id.toString()))
        .filter(Boolean)
        .map(job => {
          const obj = scrubJob(job.toObject(), req.user?._id);
          obj.distanceKm = Math.round((distanceById.get(job._id.toString()) / 1000) * 10) / 10;
          return obj;
        });

      return res.status(200).json({
        success: true, total, page: Number(page), pages: Math.ceil(total / limit),
        jobs, geoSearch: true, radiusKm: usedRadiusKm,
      });
    }

    const query = { ...baseMatch };
    if (city && city.trim()) {
      const cleanCity = escapeRegex(city.trim());
      query.$or = [{ 'location.city': { $regex: cleanCity, $options: 'i' } }, { 'location.area': { $regex: cleanCity, $options: 'i' } }];
    }

    const total = await Job.countDocuments(query);
    const jobs  = await Job.find(query)
      .populate('postedBy', 'name phone').populate('applicants.worker', 'name phone')
      .sort({ jobType: -1, createdAt: -1 }).skip(skip).limit(Number(limit));

    res.status(200).json({ success: true, total, page: Number(page), pages: Math.ceil(total / limit), jobs: scrubMany(jobs, req.user?._id), geoSearch: false });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getMyAppliedJobs = async (req, res) => {
  try {
    const jobs = await Job.find({ applicants: { $elemMatch: { worker: req.user._id, status: 'accepted' } } })
      .populate('postedBy', 'name phone').populate('applicants.worker', 'name phone').sort({ createdAt: -1 });
    res.status(200).json({ success: true, jobs: scrubMany(jobs, req.user._id) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getUrgentJobs = async (req, res) => {
  try {
    const { skill, city } = req.query;
    const query = { status: 'open', jobType: 'urgent', createdAt: { $gte: expiryCutoff() } };
    const conds = [];
    if (skill && skill.trim()) conds.push({ skill: { $regex: `^${escapeRegex(skill.trim())}$`, $options: 'i' } });
    const mySkills = await workerSkillFilter(req.user);
    if (mySkills) conds.push({ skill: { $in: mySkills } });
    if (conds.length) query.$and = conds;
    if (city  && city.trim())  query['location.city'] = { $regex: escapeRegex(city.trim()), $options: 'i' };

    if (req.user) {
      const earlyAccess = await getEarlyAccessContext(req.user._id);
      if (earlyAccess.enabled && !earlyAccess.isSubscribed) {
        const cutoff = new Date(Date.now() - earlyAccess.delayMinutes * 60 * 1000);
        query.createdAt = { $gte: expiryCutoff(), $lte: cutoff };
      }
    }

    const jobs = await Job.find(query)
      .populate('postedBy', 'name phone').populate('applicants.worker', 'name phone').sort({ createdAt: -1 });
    res.status(200).json({ success: true, jobs: scrubMany(jobs, req.user?._id) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Poster's view: how many jobs each applicant has finished on the platform (work marked completed).
const withCompletedCounts = async (jobs) => {
  try {
    const ids = new Set();
    jobs.forEach(j => (j.applicants || []).forEach(a => { const w = idOf(a.worker); if (w) ids.add(String(w)); }));
    if (!ids.size) return jobs;
    const oids = [...ids].map(id => new mongoose.Types.ObjectId(id));
    const rows = await Job.aggregate([
      { $match: { 'applicants.worker': { $in: oids }, 'applicants.workStatus': 'completed' } },
      { $unwind: '$applicants' },
      { $match: { 'applicants.worker': { $in: oids }, 'applicants.workStatus': 'completed' } },
      { $group: { _id: '$applicants.worker', n: { $sum: 1 } } },
    ]);
    const m = new Map(rows.map(r => [String(r._id), r.n]));
    jobs.forEach(j => (j.applicants || []).forEach(a => { a.completedCount = m.get(String(idOf(a.worker))) || 0; }));
  } catch {}
  return jobs;
};

const getJobById = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id).populate('postedBy', 'name phone').populate('applicants.worker', 'name phone');
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    const out = scrubJob(job.toObject(), req.user?._id);
    // Poster's view: when subscriptions are ON, paid applicants are listed first and marked isPaid.
    if (req.user && String(req.user._id) === idOf(out.postedBy) && (out.applicants || []).length) {
      try {
        const settings = await PlatformSettings.getSettings();
        if (settings.subscriptionsEnabled) {
          const subs = await UserSubscription.find({ user: { $in: out.applicants.map(a => idOf(a.worker)).filter(Boolean) }, $or: [{ status: 'active' }, { status: 'cancelled', currentPeriodEnd: { $gt: new Date() } }] }).select('user');
          const paid = new Set(subs.map(s => String(s.user)));
          out.applicants = out.applicants.map(a => ({ ...a, isPaid: paid.has(idOf(a.worker)) }));
          out.applicants = [...out.applicants.filter(a => a.isPaid), ...out.applicants.filter(a => !a.isPaid)];
        }
      } catch {}
    }
    if (req.user && String(req.user._id) === idOf(out.postedBy)) await withCompletedCounts([out]);
    res.status(200).json({ success: true, job: out });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getMyJobs = async (req, res) => {
  try {
    const found = await Job.find({ postedBy: req.user._id }).populate('applicants.worker', 'name phone profilePhoto').sort({ createdAt: -1 });
    const jobs = await withCompletedCounts(scrubMany(found, req.user._id));
    res.status(200).json({ success: true, jobs });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getMyWork = async (req, res) => {
  try {
    // $elemMatch: it must be MY entry that is accepted (not just "I applied" and "someone is accepted").
    const jobs = await Job.find({ applicants: { $elemMatch: { worker: req.user._id, status: 'accepted' } } })
      .populate('postedBy', 'name phone').sort({ updatedAt: -1 });
    const result = jobs.map(job => {
      const myApp = job.applicants.find(a => a.worker && a.worker.toString() === req.user._id.toString() && a.status === 'accepted');
      return {
        _id: job._id, title: job.title, skill: job.skill, location: job.location, wage: job.wage,
        duration: job.duration, startDate: job.startDate, startTime: job.startTime, status: job.status,
        postedBy: job.postedBy && contactOpen(myApp)
          ? job.postedBy
          : job.postedBy && { _id: job.postedBy._id, name: job.postedBy.name },   // no phone once contact is closed
        jobType: job.jobType,
        paymentStatus: myApp?.paymentStatus || 'none',
        contactClosed: !!myApp?.contactClosed,
        workStatus: myApp?.workStatus || 'not_started',
        workStartedAt: myApp?.workStartedAt || null, workCompletedAt: myApp?.workCompletedAt || null,
      };
    });
    res.status(200).json({ success: true, jobs: result });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getJobHistory = async (req, res) => {
  try {
    let history = [];
    if (req.user.role === 'worker') {
      const jobs = await Job.find({ applicants: { $elemMatch: { worker: req.user._id, status: 'accepted', workStatus: 'completed' } } })
        .populate('postedBy', 'name phone').sort({ updatedAt: -1 });
      history = jobs.map(job => {
        const myApp = job.applicants.find(a => a.worker && a.worker.toString() === req.user._id.toString() && a.status === 'accepted' && a.workStatus === 'completed');
        return {
          jobId: job._id, title: job.title, skill: job.skill, location: job.location, wage: job.wage,
          completedAt: myApp?.workCompletedAt || job.updatedAt, otherParty: contactOpen(myApp) ? job.postedBy : job.postedBy && { _id: job.postedBy._id, name: job.postedBy.name }, direction: 'earned',
        };
      });
    } else {
      const jobs = await Job.find({ postedBy: req.user._id, 'applicants.workStatus': 'completed' })
        .populate('applicants.worker', 'name phone').sort({ updatedAt: -1 });
      for (const job of jobs) {
        for (const a of job.applicants) {
          if (a.workStatus === 'completed') {
            history.push({
              jobId: job._id, title: job.title, skill: job.skill, location: job.location, wage: job.wage,
              completedAt: a.workCompletedAt || job.updatedAt, otherParty: contactOpen(a) ? a.worker : a.worker && { _id: a.worker._id, name: a.worker.name }, direction: 'paid',
            });
          }
        }
      }
      history.sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt));
    }
    res.status(200).json({ success: true, count: history.length, history });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const applyToJob = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id).populate('postedBy', 'name');
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    if (job.status !== 'open') return res.status(400).json({ success: false, message: 'Job is no longer open' });
    if (job.createdAt < expiryCutoff()) return res.status(400).json({ success: false, message: 'This job has expired' });

    const alreadyApplied = job.applicants.find(a => a.worker.toString() === req.user._id.toString());
    if (alreadyApplied) return res.status(400).json({ success: false, message: 'Already applied' });

    let crewSize = parseInt(req.body && req.body.crewSize, 10);
    if (!Number.isFinite(crewSize) || crewSize < 1) crewSize = 1;
    const taken = seatsTaken(job);
    if (taken >= job.workersNeeded) {
      return res.status(400).json({ success: false, message: 'This job is already fully staffed' });
    }
    const seatsLeft = job.workersNeeded - taken;
    if (crewSize > seatsLeft) {
      return res.status(400).json({ success: false, message: `Only ${seatsLeft} place${seatsLeft !== 1 ? 's' : ''} left — a team of ${crewSize} does not fit.` });
    }
    const teamText = crewSize > 1 ? ` (team of ${crewSize})` : '';

    // Other team members typed in by the leader (optional, so older app versions keep working).
    const cm = cleanMembers(req.body && req.body.members, crewSize);
    if (cm.error) return res.status(400).json({ success: false, message: cm.error });
    const members = cm.members;
    const membersConsent = members.length > 0;
    if (members.length && !(req.body.consent === true || req.body.consent === 'true')) {
      return res.status(400).json({ success: false, message: 'Please confirm you have their permission to share these details.' });
    }

    // Every application waits for the poster to accept it (no automatic acceptance, urgent jobs included).
    job.applicants.push({ worker: req.user._id, crewSize, members, membersConsent });
    await job.save();

    await createNotification({
      recipient: job.postedBy._id, type: 'job_applied', title: 'New applicant!',
      body: `${req.user.name}${teamText} applied to your job: ${job.title}`, link: `/jobs/${job._id}`,
      meta: { actorName: req.user.name, jobTitle: job.title },
    });

    res.status(200).json({ success: true, message: 'Applied successfully!' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const updateApplicantStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const job = await Job.findById(req.params.id).populate('applicants.worker', 'name');
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    if (job.postedBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    const applicant = job.applicants.find(a => a.worker._id.toString() === req.params.workerId);
    if (!applicant) return res.status(404).json({ success: false, message: 'Applicant not found' });

    // Finished / closed pairs can never be re-opened (would bring chat back).
    if (applicant.contactClosed || applicant.workStatus === 'completed') {
      return res.status(400).json({ success: false, message: 'This job is already finished.' });
    }

    if (status === 'accepted') {
      const taken = seatsTaken(job);
      if (taken >= job.workersNeeded) {
        return res.status(400).json({ success: false, message: 'This job is already fully staffed' });
      }
      if (taken + crewOf(applicant) > job.workersNeeded) {
        return res.status(400).json({ success: false, message: `Not enough places left for this team of ${crewOf(applicant)}.` });
      }
    }

    applicant.status       = status;
    applicant.chatUnlocked = status === 'accepted';
    if (status === 'accepted') {
      applicant.workStatus = 'not_started';
    }

    await job.save();

    if (status === 'accepted') {
      if (seatsTaken(job) >= job.workersNeeded) {
        // Every place is filled: the others still waiting are rejected automatically.
        const leftover = job.applicants.filter(a => a.status === 'pending' && String(a.worker._id) !== String(applicant.worker._id));
        for (const a of leftover) {
          a.status = 'rejected';
          a.chatUnlocked = false;
        }
        if (job.status === 'open') job.status = 'closed';
        await job.save();
        for (const a of leftover) {
          try {
            await createNotification({
              recipient: a.worker._id, type: 'applicant_rejected',
              title: 'Application not selected',
              body: `"${job.title}" is now filled, so your application was not selected.`,
              link: '/jobs', meta: { jobTitle: job.title },
            });
          } catch {}
        }
      }
    }

    await createNotification({
      recipient: applicant.worker._id,
      type:  status === 'accepted' ? 'applicant_accepted' : 'applicant_rejected',
      title: status === 'accepted' ? 'You got the job! 🎉' : 'Application not selected',
      body:  status === 'accepted'
        ? `Your application for "${job.title}" was accepted. You can now chat with the poster.`
        : `Your application for "${job.title}" was not selected this time.`,
      link:  status === 'accepted' ? `/chat/${job.postedBy}` : '/jobs',
      meta: { jobTitle: job.title },
    });

    res.status(200).json({
      success: true,
      message: `Applicant ${status}`,
      chatUnlocked: applicant.chatUnlocked,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const startWork = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id).populate('applicants.worker', 'name');
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    if (job.postedBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    const applicant = job.applicants.find(a => a.worker._id.toString() === req.params.workerId);
    if (!applicant) return res.status(404).json({ success: false, message: 'Worker not found' });
    if (applicant.status !== 'accepted') {
      return res.status(400).json({ success: false, message: 'Worker must be accepted first' });
    }
    if (applicant.workStatus === 'in_progress') {
      return res.status(400).json({ success: false, message: 'Work already started' });
    }
    if (applicant.workStatus === 'completed') {
      return res.status(400).json({ success: false, message: 'Work already completed' });
    }

    // Start code (START_CODE=on): the poster must type the code the worker shows in their app.
    const codeOn = startCodeRequired();
    if (codeOn) {
      const chk = await checkStartCode(job._id, req.params.workerId, req.body && req.body.otp);
      if (!chk.ok) return res.status(chk.status).json({ success: false, code: chk.code, message: chk.message });
    }

    applicant.workStatus    = 'in_progress';
    applicant.workStartedAt = new Date();
    await job.save();
    if (codeOn) await clearStartCode(job._id, req.params.workerId).catch(() => {});

    await createNotification({
      recipient: applicant.worker._id,
      type:  'work_started',
      title: 'Work has started! 🔨',
      body:  `${req.user.name} marked "${job.title}" as started. Time to begin work!`,
      link:  '/my-work',
      meta: { actorName: req.user.name, jobTitle: job.title },
    });

    res.status(200).json({ success: true, message: 'Work marked as started', workStatus: 'in_progress' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const completeWork = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id).populate('applicants.worker', 'name');
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    if (job.postedBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    const applicant = job.applicants.find(a => a.worker._id.toString() === req.params.workerId);
    if (!applicant) return res.status(404).json({ success: false, message: 'Worker not found' });
    if (applicant.workStatus !== 'in_progress') {
      return res.status(400).json({ success: false, message: 'Work must be started before completing' });
    }

    const pay = await startPaymentOnComplete();

    applicant.workStatus      = 'completed';
    applicant.workCompletedAt = new Date();
    if (pay.enabled) {
      applicant.paymentStatus = 'pending';
      applicant.paymentOtp    = pay.otp;
      applicant.paymentOtpAttempts = 0;
    }
    await job.save();

    // OTP on  -> wallet rows are written when the poster enters the code.
    // OTP off -> old behaviour, written right away.
    if (!pay.enabled) {
      await recordWalletEntries(job, applicant.worker._id, req.user._id);
    }

    try {
      await User.findByIdAndUpdate(applicant.worker._id, { $inc: { 'worker.totalJobsDone': 1 } });
    } catch (e) {}

    await createNotification({
      recipient: applicant.worker._id,
      type:  'work_completed',
      title: 'Work completed! ✅',
      body:  pay.enabled
        ? `${req.user.name} marked "${job.title}" as completed. After you receive ₹${job.wage}, open the job and give them your payment code.`
        : `${req.user.name} marked "${job.title}" as completed. ₹${job.wage} added to your wallet records. Don't forget to rate them!`,
      link:  pay.enabled ? '/my-work' : '/wallet',
      meta: { actorName: req.user.name, jobTitle: job.title, amount: job.wage },
    });

    res.status(200).json({
      success: true,
      message: pay.enabled ? 'Work completed. Enter the worker\'s payment code to finish.' : 'Work marked as completed',
      workStatus: 'completed',
      paymentPending: !!pay.enabled,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const closeJob = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
    if (job.postedBy.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }
    job.status = 'closed';
    await job.save();
    res.status(200).json({ success: true, message: 'Job closed' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const checkChatAccess = async (req, res) => {
  try {
    const { otherUserId } = req.params;
    const myId = req.user._id;
    const asPoser = await Job.findOne({
      postedBy: myId,
      applicants: { $elemMatch: { worker: otherUserId, status: 'accepted', chatUnlocked: true } },
    });
    const asWorker = await Job.findOne({
      postedBy: otherUserId,
      applicants: { $elemMatch: { worker: myId, status: 'accepted', chatUnlocked: true } },
    });
    res.status(200).json({ success: true, allowed: !!(asPoser || asWorker) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  createJob,
  updateJob,
  getJobs,
  getUrgentJobs,
  getJobById,
  getMyJobs,
  getMyWork,
  getMyAppliedJobs,
  getJobHistory,
  applyToJob,
  updateApplicantStatus,
  startWork,
  completeWork,
  closeJob,
  checkChatAccess,
};