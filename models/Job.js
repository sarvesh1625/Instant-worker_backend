const mongoose = require('mongoose');

// A person the team leader brings. Typed in by the leader; has no account.
const TeamMemberSchema = new mongoose.Schema({
  name:  { type: String, required: true, maxlength: 40 },
  phone: { type: String, default: '', maxlength: 10 },
  skill: { type: String, default: '', maxlength: 30 },
}, { _id: false });

const JobSchema = new mongoose.Schema({
  postedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  title:    { type: String, required: true },
  skill:    { type: String, required: true },
  description: String,

  location: {
    city: { type: String, required: true },
    area: String,
    lat:  { type: Number, default: null },
    lng:  { type: Number, default: null },

    // FIX: same bug as User.js's worker.location — `default: 'Point'` on
    // the nested `type` field caused EVERY job to get a half-formed point
    // (type set, coordinates missing) on save, which broke the 2dsphere
    // index and threw errors on every applyToJob / accept / start / complete
    // action, not just job creation. Default removed; see the pre-save
    // guard below for extra safety on any already-corrupted documents.
    point: {
      type: { type: String, enum: ['Point'] },
      coordinates: { type: [Number] },
    },
  },

  jobType: {
    type: String,
    enum: ['regular', 'urgent', 'part_time'],
    default: 'regular',
  },
  urgentWithinHours:     { type: Number, default: 2 },
  urgentNotifiedWorkers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

  // Progress of the nearby-worker notification flow (see services/jobNotifier.js).
  // Each number = how many of the 3 stages (6 km / 15 km / 25 km) have been
  // sent to that group. 'premium' = subscribed workers (or everyone while
  // subscriptions are off); 'standard' = everyone else, delayed.
  notifyProgress: {
    premium:  { type: Number, default: 0 },
    standard: { type: Number, default: 0 },
  },

  startDate: String,
  startTime: String,
  duration:  String,

  wage: { type: Number },
  workersNeeded: { type: Number, default: 1 },
  // First come, first served: workers who apply are accepted automatically until
  // workersNeeded are filled (used for crews, e.g. "I need 15 workers today").
  // How far (km) the poster wants workers to be told about this job. 5 to 100. 25 = the old fixed behaviour.
  radiusKm:     { type: Number, default: 25, min: 5, max: 100 },
  // How many alert stages that distance needs (see services/jobNotifier.js). Older jobs: 3.
  notifyStages: { type: Number, default: 3 },

  status: {
    type: String,
    enum: ['open', 'in_progress', 'completed', 'closed'],
    default: 'open',
  },

  applicants: [{
    worker:    { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    status:    { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
    appliedAt: { type: Date, default: Date.now },

    workStatus: {
      type: String,
      enum: ['not_started', 'in_progress', 'completed'],
      default: 'not_started',
    },
    workStartedAt:   { type: Date },
    workCompletedAt: { type: Date },

    // Team leader ("mestri"): how many workers this applicant brings, INCLUDING themselves.
    // 1 = an ordinary single worker. One team uses crewSize of the job's workersNeeded seats.
    crewSize: { type: Number, default: 1, min: 1 },
    // The other people in the team (crewSize - 1 at most), typed in by the leader.
    // Old applications have none. membersConsent = leader confirmed they may share these details.
    members:        { type: [TeamMemberSchema], default: [] },
    membersConsent: { type: Boolean, default: false },

    chatUnlocked: { type: Boolean, default: false },
    autoAccepted: { type: Boolean, default: false },

    // ── Payment confirmation (OTP) ─────────────────────────────────────
    // 'none'      = old flow / feature off / work not completed yet
    // 'pending'   = work completed, poster has not entered the worker's OTP
    // 'confirmed' = OTP entered (or admin resolved) -> contact is closed
    paymentStatus:   { type: String, enum: ['none', 'pending', 'confirmed'], default: 'none' },
    // select:false -> never returned by normal queries, so the poster (and the
    // public GET /jobs/:id) can never see it. Read only with '+applicants.paymentOtp'.
    paymentOtp:      { type: String, select: false },
    paymentOtpAttempts: { type: Number, default: 0 },
    paymentLockedUntil: { type: Date },
    paymentConfirmedAt: { type: Date },
    paymentResolvedByAdmin: { type: Boolean, default: false },
    contactClosed:   { type: Boolean, default: false },

    // ── Start code (worker shows 4 digits, poster types them to start the work) ──
    startOtp:         { type: String, select: false },
    startOtpAttempts: { type: Number, default: 0 },
    startLockedUntil: { type: Date },
  }],

}, { timestamps: true });

JobSchema.index({ 'location.point': '2dsphere' });

// Same safety net as User.js — strip a half-formed point rather than let
// the whole save fail.
JobSchema.pre('save', function (next) {
  const pt = this.location?.point;
  if (pt && (!Array.isArray(pt.coordinates) || pt.coordinates.length !== 2)) {
    this.location.point = undefined;
  }
  next();
});

module.exports = mongoose.model('Job', JobSchema);