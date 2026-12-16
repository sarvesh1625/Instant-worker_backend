const User = require('../models/User');
const Job = require('../models/Job');
const { createNotification } = require('./notificationController');

// Admin: check companies (GST / Udyam / PAN sent at sign-up or later). Due within 5 days of the company sending it.
//   GET   /api/admin/companies?status=pending|approved|rejected|all
//   PATCH /api/admin/companies/:userId/approve
//   PATCH /api/admin/companies/:userId/reject   { reason }

const listCompanies = async (req, res) => {
  try {
    const status = ['pending', 'approved', 'rejected', 'not_submitted'].includes(req.query.status) ? req.query.status : (req.query.status === 'all' ? null : 'pending');
    const q = { accountType: 'company' };
    if (status) q['company.verification.status'] = status;
    const rows = await User.find(q)
      .select('name phone email city area iwId createdAt accountStatus company')
      .sort({ 'company.verification.dueBy': 1, createdAt: -1 }).limit(200).lean();
    const now = Date.now();
    const companies = rows.map(u => ({
      ...u,
      overdue: u.company?.verification?.status === 'pending' && u.company.verification.dueBy && new Date(u.company.verification.dueBy).getTime() < now,
    }));
    res.status(200).json({ success: true, count: companies.length, companies });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const decide = (approve) => async (req, res) => {
  try {
    const u = await User.findOne({ _id: req.params.userId, accountType: 'company' });
    if (!u) return res.status(404).json({ success: false, message: 'Company not found' });
    const reason = String((req.body && req.body.reason) || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 300);
    if (!approve && !reason) return res.status(400).json({ success: false, message: 'Write a reason so the company knows what to fix' });

    u.company.verification.status = approve ? 'approved' : 'rejected';
    u.company.verification.reviewedAt = new Date();
    u.company.verification.reviewedBy = req.user._id;
    u.company.verification.rejectionReason = approve ? '' : reason;
    await u.save();

    try {
      await createNotification({
        recipient: u._id,
        type: approve ? 'company_approved' : 'company_rejected',
        title: approve ? 'Your company is verified' : 'Company not approved',
        body: approve ? 'Workers now see the Verified badge on your jobs.' : `Reason: ${reason}`,
        link: '/company', meta: {},
      });
    } catch { /* the notification type may not be allowed in your notification model; the decision is saved anyway */ }

    res.status(200).json({ success: true, verification: u.company.verification });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/admin/platform-stats  — the numbers for the Analytics page and the dashboard.
const IST = 5.5 * 3600 * 1000;
const DAY = 86400000;
const dayStart = (ms) => Math.floor((ms + IST) / DAY) * DAY - IST;          // 00:00 India time
const kindOf = (u) => (u.role === 'worker' ? 'worker' : u.role === 'admin' ? 'admin' : (u.accountType === 'company' ? 'company' : 'poster'));
const label = (ms, withYear) => new Date(ms + IST).toISOString().slice(withYear ? 0 : 5, withYear ? 7 : 10);

const platformStats = async (req, res) => {
  try {
    const now = Date.now();
    const today = dayStart(now);
    const [roles, statuses, cities, skills, jobs, comp, recent, wl] = await Promise.all([
      User.aggregate([{ $group: { _id: { role: '$role', acc: '$accountType' }, n: { $sum: 1 } } }]),
      User.aggregate([{ $group: { _id: '$accountStatus', n: { $sum: 1 } } }]),
      User.aggregate([{ $match: { city: { $nin: ['', null] } } }, { $group: { _id: '$city', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]),
      User.aggregate([{ $match: { role: 'worker' } }, { $project: { s: { $cond: [{ $gt: [{ $size: { $ifNull: ['$worker.skills', []] } }, 0] }, '$worker.skills', { $cond: [{ $ifNull: ['$worker.skill', false] }, ['$worker.skill'], []] }] } } }, { $unwind: '$s' }, { $group: { _id: '$s', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]),
      Job.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      User.aggregate([{ $match: { accountType: 'company' } }, { $group: { _id: '$company.verification.status', n: { $sum: 1 } } }]),
      User.find({ createdAt: { $gte: new Date(now - 370 * DAY) } }).select('createdAt role accountType').lean(),
      User.countDocuments({ accountType: 'company', 'company.verification.status': 'pending', 'company.verification.dueBy': { $lt: new Date() } }),
    ]);

    const users = { total: 0, workers: 0, posters: 0, companies: 0, admins: 0 };
    roles.forEach(r => {
      users.total += r.n;
      if (r._id.role === 'worker') users.workers += r.n;
      else if (r._id.role === 'admin') users.admins += r.n;
      else if (r._id.acc === 'company') users.companies += r.n;
      else users.posters += r.n;
    });
    const byStatus = {}; statuses.forEach(x => { byStatus[x._id || 'active'] = (byStatus[x._id || 'active'] || 0) + x.n; });
    const verification = { pending: 0, approved: 0, rejected: 0, not_submitted: 0, overdue: wl };
    comp.forEach(x => { verification[x._id || 'not_submitted'] = (verification[x._id || 'not_submitted'] || 0) + x.n; });
    const jobsBy = {}; let jobsTotal = 0; jobs.forEach(x => { jobsBy[x._id || 'unknown'] = x.n; jobsTotal += x.n; });

    // sign-ups per day (30), week (12, Monday start), month (12), split by kind
    const blank = () => ({ worker: 0, poster: 0, company: 0 });
    const daily = [], weekly = [], monthly = [];
    for (let i = 29; i >= 0; i--) daily.push({ start: today - i * DAY, end: today - (i - 1) * DAY, label: label(today - i * DAY), ...blank() });
    const dow = (new Date(today + IST).getUTCDay() + 6) % 7;                 // 0 = Monday
    const thisMon = today - dow * DAY;
    for (let i = 11; i >= 0; i--) weekly.push({ start: thisMon - i * 7 * DAY, end: thisMon - (i - 1) * 7 * DAY, label: label(thisMon - i * 7 * DAY), ...blank() });
    const nowD = new Date(now + IST);
    for (let i = 11; i >= 0; i--) {
      const a = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth() - i, 1) - IST;
      const b = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth() - i + 1, 1) - IST;
      monthly.push({ start: a, end: b, label: label(a, true), ...blank() });
    }
    const put = (arr, t, k) => { const b = arr.find(x => t >= x.start && t < x.end); if (b) b[k]++; };
    const periodCount = { today: 0, week: 0, month: 0 };
    recent.forEach(u => {
      const k = kindOf(u); if (k === 'admin') return;
      const t = new Date(u.createdAt).getTime();
      put(daily, t, k); put(weekly, t, k); put(monthly, t, k);
      if (t >= today) periodCount.today++;
      if (t >= now - 7 * DAY) periodCount.week++;
      if (t >= now - 30 * DAY) periodCount.month++;
    });
    const strip = (a) => a.map(({ label, worker, poster, company }) => ({ label, worker, poster, company }));

    res.status(200).json({
      success: true, users, byStatus, newUsers: periodCount, verification,
      jobs: { total: jobsTotal, byStatus: jobsBy },
      topCities: cities.map(x => ({ name: x._id, n: x.n })),
      topSkills: skills.map(x => ({ name: x._id, n: x.n })),
      signups: { daily: strip(daily), weekly: strip(weekly), monthly: strip(monthly) },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = { listCompanies, approveCompany: decide(true), rejectCompany: decide(false), platformStats };