const User = require('../models/User');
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

module.exports = { listCompanies, approveCompany: decide(true), rejectCompany: decide(false) };