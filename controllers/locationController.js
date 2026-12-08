const Location = require('../models/Location');
const LocationShare = require('../models/LocationShare');
const Job = require('../models/Job');

// ─────────────────────────────────────────────────────────────────────────────
// Live location between a poster and a worker, in BOTH directions.
//
//  * Allowed from the moment the poster accepts the worker, until the work is completed,
//    the job is closed for that pair (payment confirmed / cancelled), or the time limit ends.
//  * Time limit: one sharing session lasts LOCATION_SHARE_HOURS (default 4) from the moment
//    the person taps Share. After that nobody can read the location; they must tap Share again.
//  * Only the person on the other side of an accepted job can ever read it.
// ─────────────────────────────────────────────────────────────────────────────

const SHARE_HOURS = Number(process.env.LOCATION_SHARE_HOURS) > 0 ? Number(process.env.LOCATION_SHARE_HOURS) : 4;
const okCoords = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
const live = (d) => !!(d && d.isSharing && d.expiresAt && new Date(d.expiresAt) > new Date());

// The accepted, still-open job that links these two people (either one may be the poster).
// Newest first, so if they share two jobs the latest one is used.
const openPair = async (meId, peerId) => {
  const open = { status: 'accepted', contactClosed: { $ne: true }, workStatus: { $ne: 'completed' } };
  return Job.findOne({
    $or: [
      { postedBy: meId,   applicants: { $elemMatch: { worker: peerId, ...open } } },
      { postedBy: peerId, applicants: { $elemMatch: { worker: meId,   ...open } } },
    ],
  }).sort({ updatedAt: -1 }).select('_id title');
};

// POST /api/location/share   { peerId, lat, lng, accuracy?, start? }
// start:true = the person just tapped "Share" (opens a new session with a new time limit).
// start:false/missing = a position update during a session; refused once the session is over.
const shareWith = async (req, res) => {
  try {
    const me = req.user._id;
    const peerId = req.body && req.body.peerId;
    const lat = Number(req.body && req.body.lat), lng = Number(req.body && req.body.lng);
    const accuracy = Number(req.body && req.body.accuracy);
    if (!peerId || !okCoords(lat, lng)) return res.status(400).json({ success: false, message: 'peerId, lat and lng are required' });
    if (String(peerId) === String(me)) return res.status(400).json({ success: false, message: 'Not allowed' });

    const job = await openPair(me, peerId);
    if (!job) {
      return res.status(403).json({ success: false, code: 'NO_OPEN_JOB', message: 'You can share your location only while a job with this person is accepted and not finished.' });
    }

    const now = new Date();
    const cur = await LocationShare.findOne({ user: me, peer: peerId });
    const sessionOn = live(cur);
    const start = req.body.start === true || req.body.start === 'true';
    if (!sessionOn && !start) {
      return res.status(409).json({ success: false, code: 'EXPIRED', message: 'The sharing time has ended.' });
    }

    const set = {
      job: job._id,
      coordinates: { lat, lng },
      accuracy: Number.isFinite(accuracy) ? Math.round(accuracy) : null,
      isSharing: true,
      lastUpdated: now,
    };
    if (!sessionOn) { set.startedAt = now; set.expiresAt = new Date(now.getTime() + SHARE_HOURS * 3600 * 1000); }

    const doc = await LocationShare.findOneAndUpdate(
      { user: me, peer: peerId }, { $set: set }, { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.status(200).json({ success: true, expiresAt: doc.expiresAt });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/location/with/:peerId
// What I am sharing with this person, and what they share with me.
const getWith = async (req, res) => {
  try {
    const me = req.user._id, peerId = req.params.peerId;
    const job = await openPair(me, peerId);
    if (!job) return res.status(200).json({ success: true, allowed: false, me: { sharing: false }, them: { sharing: false } });

    const [mine, theirs] = await Promise.all([
      LocationShare.findOne({ user: me, peer: peerId }).lean(),
      LocationShare.findOne({ user: peerId, peer: me }).lean(),
    ]);
    res.status(200).json({
      success: true,
      allowed: true,
      jobTitle: job.title,
      me: live(mine) ? { sharing: true, expiresAt: mine.expiresAt } : { sharing: false },
      them: live(theirs)
        ? { sharing: true, lat: theirs.coordinates.lat, lng: theirs.coordinates.lng, accuracy: theirs.accuracy, lastUpdated: theirs.lastUpdated, expiresAt: theirs.expiresAt }
        : { sharing: false },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/location/stop   { peerId? }
// With peerId: stop sharing with that person. Without it (older app versions): stop everything I share.
const stopSharing = async (req, res) => {
  try {
    const me = req.user._id;
    const peerId = req.body && req.body.peerId;
    await LocationShare.updateMany(peerId ? { user: me, peer: peerId } : { user: me }, { $set: { isSharing: false } });
    // older flow (worker only, socket based) — kept so older app versions keep working
    await Location.findOneAndUpdate({ worker: me }, { isSharing: false, job: null });
    res.status(200).json({ success: true, message: 'Location sharing stopped' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── Older flow, kept as it was so older app versions keep working ───────────────

const startSharing = async (req, res) => {
  try {
    const { jobId, lat, lng } = req.body;
    const location = await Location.findOneAndUpdate(
      { worker: req.user._id },
      {
        worker: req.user._id,
        job: jobId,
        coordinates: { lat, lng },
        isSharing: true,
        lastUpdated: Date.now(),
      },
      { new: true, upsert: true }
    );
    res.status(200).json({ success: true, location });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Restricted to: the requester posted a job that this worker is accepted on, AND that job is the
// one currently being shared for.
const getWorkerLocation = async (req, res) => {
  try {
    const location = await Location.findOne({
      worker: req.params.workerId,
      isSharing: true,
    }).populate('worker', 'name phone');

    if (!location) {
      return res.status(404).json({ success: false, message: 'Worker is not sharing location' });
    }

    const hasAccess = await Job.findOne({
      _id: location.job,
      postedBy: req.user._id,
      applicants: { $elemMatch: { worker: req.params.workerId, status: 'accepted' } },
    });

    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this location' });
    }

    res.status(200).json({ success: true, location });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = { shareWith, getWith, startSharing, stopSharing, getWorkerLocation };