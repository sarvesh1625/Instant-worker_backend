const express = require('express');
const router = express.Router();
const { shareWith, getWith, startSharing, stopSharing, getWorkerLocation } = require('../controllers/locationController');
const { protect, authorize } = require('../middleware/auth');

// New: live location between poster and worker, both directions, with a time limit
router.post('/share',           protect, shareWith);
router.get('/with/:peerId',     protect, getWith);

// Stop: with { peerId } stops sharing with that person; without it (older apps) stops everything
router.post('/stop',            protect, stopSharing);

// Older flow, kept for older app versions
router.post('/start',           protect, authorize('worker'), startSharing);
router.get('/worker/:workerId', protect, getWorkerLocation);

module.exports = router;