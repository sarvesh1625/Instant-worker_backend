const mongoose = require('mongoose');

// One row per (sharer, viewer) pair: where `user` is right now, shared with `peer`.
// Poster <-> worker, both directions, for as long as their job is accepted and not finished.
// Own collection ("locationshares"), so the older Location model and its socket events are untouched.
const LocationShareSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },   // the person sharing
  peer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },   // the person allowed to see it
  job:  { type: mongoose.Schema.Types.ObjectId, ref: 'Job', default: null },
  coordinates: {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
  },
  accuracy:    { type: Number, default: null },
  isSharing:   { type: Boolean, default: false },
  startedAt:   { type: Date },
  expiresAt:   { type: Date },          // the time limit: sharing is over after this, nobody can read it
  lastUpdated: { type: Date, default: Date.now },
}, { timestamps: true });

LocationShareSchema.index({ user: 1, peer: 1 }, { unique: true });
LocationShareSchema.index({ expiresAt: 1 });

module.exports = mongoose.model('LocationShare', LocationShareSchema);